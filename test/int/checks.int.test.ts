import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import { type CheckOptions, setup, verify } from "../../src/kernel/checks.ts";
import { sh, takeHead, tempDir } from "../unit/support/repo.ts";
import { host, newRun, out, setUp, stepOptions } from "./support/containers.ts";

const dir = tempDir("hull-checks-");
let run = newRun();
let source: string;
let base: CheckOptions;

beforeEach(async () => {
	({ source, options: base } = await stepOptions(dir(), run, {
		"a.txt": "a\n",
		".gitignore": "node_modules/\n",
	}));
});
afterEach(async () => {
	await host.removeRun(run);
	run = newRun();
});

const commit = (message: string) => sh(source, "commit", "--quiet", "-m", message);

/** Fails, so its output (the environment) is kept. */
const ENV_DUMP = "env; exit 7";
function envOf(tail: string): Record<string, string> {
	const lines = tail.split("\n").filter((line) => line.includes("="));
	return Object.fromEntries(
		lines.map((line) => [line.split("=")[0], line.slice(line.indexOf("=") + 1)]),
	);
}
/** The image's own variables, plus what the shell and Docker add. */
function allowedNames(): Set<string> {
	const env = JSON.parse(
		out(["image", "inspect", "--format", "{{json .Config.Env}}", inject("agentImageId")]),
	) as string[];
	return new Set([
		...env.map((line) => line.slice(0, line.indexOf("="))),
		"HOME",
		"HOSTNAME",
		"PWD",
		"SHLVL",
		"_",
	]);
}

describe("setup", () => {
	it("reaches the internet", async () => {
		await setUp(base, [
			"getent hosts registry.npmjs.org",
			"exec 3<>/dev/tcp/registry.npmjs.org/443",
		]);
	});

	it("has HOME and the image's environment, nothing else", async () => {
		process.env.HULL_TEST_SECRET = "host-only";
		const result = await setup({ ...base, commands: [ENV_DUMP] });
		delete process.env.HULL_TEST_SECRET;
		expect(result).toMatchObject({ result: "failed", index: 0, code: 7, timedOut: false });
		if (result.result !== "failed") throw new Error();
		const env = envOf(result.stdoutTail);
		expect(env.HOME).toBe("/home/agent");
		const allowed = allowedNames();
		expect(Object.keys(env).filter((name) => !allowed.has(name))).toEqual([]);
		expect(JSON.stringify(env)).not.toMatch(/ANTHROPIC|host-only/);
	});

	it("stops at a command that fails, with its tails", async () => {
		const result = await setup({
			...base,
			commands: ["true", "echo out; echo err >&2; false", "touch /workspace/never"],
		});
		expect(result).toMatchObject({
			result: "failed",
			index: 1,
			code: 1,
			timedOut: false,
			stdoutTail: "out\n",
			stderrTail: "err\n",
		});
	});

	it("ends a command at its wall limit", async () => {
		const result = await setup({ ...base, commands: ["sleep 60"], wallSeconds: 2 });
		expect(result).toMatchObject({ result: "failed", index: 0, timedOut: true });
	});

	it("refuses changes to tracked files, but not an executable bit", async () => {
		await setUp(base, ["chmod +x a.txt"]);
		const changed = await setup({
			...base,
			root: mkdtempSync(path.join(dir(), "again-")),
			commands: ["echo b > a.txt; rm .gitignore; mkdir -p node_modules; touch new"],
		});
		expect(changed).toEqual({ result: "changed", paths: [".gitignore", "a.txt"], more: 0 });
	});

	it("records what it left, and HOME", async () => {
		const snapshot = await setUp(base, [
			"mkdir -p node_modules/.bin ~/.cache && echo cached > ~/.cache/x",
			"printf '#!/bin/sh\\necho tool\\n' > node_modules/.bin/tool && chmod +x node_modules/.bin/tool",
			"touch build.log",
		]);
		expect([...snapshot.paths].sort()).toEqual(["build.log", "node_modules"]);
		expect(readdirSync(path.join(snapshot.home, ".cache"))).toEqual(["x"]);
	});
});

describe("verify", () => {
	it("runs on the commit, with the snapshot at the paths setup wrote", async () => {
		const snapshot = await setUp(base, [
			"mkdir -p node_modules/.bin .venv/real ~/.local/bin",
			// Absolute paths, as virtualenvs and editable installs hold.
			"printf '#!/bin/sh\\necho from-venv\\n' > .venv/real/py && chmod +x .venv/real/py",
			"ln -s /workspace/.venv/real/py node_modules/.bin/py",
			"printf '#!/bin/sh\\n/workspace/node_modules/.bin/py\\n' > ~/.local/bin/t && chmod +x ~/.local/bin/t",
		]);
		const result = await verify({
			...base,
			snapshot,
			commands: [
				`test "$(git rev-parse HEAD)" = ${base.input.commit}`,
				'test "$(git status --porcelain --untracked-files=no)" = ""',
				'test "$("$HOME/.local/bin/t")" = from-venv',
				'test "$(pwd)" = /workspace && test "$HOME" = /home/agent',
			],
		});
		expect(result).toEqual({ result: "passed" });
	});

	it("keeps the executable bit setup put on a tracked file", async () => {
		mkdirSync(path.join(source, "packages/cli"), { recursive: true });
		writeFileSync(path.join(source, "packages/cli/bin.sh"), "#!/bin/sh\necho cli\n");
		sh(source, "add", "--all");
		commit("cli");
		const input = await takeHead(dir(), source, "cli.git");
		// As npm's bin-links does, via the workspace package's node_modules link.
		const snapshot = await setUp({ ...base, input }, [
			"mkdir -p node_modules/.bin && ln -s ../packages/cli node_modules/cli",
			"ln -s ../cli/bin.sh node_modules/.bin/cli && chmod +x node_modules/cli/bin.sh",
		]);
		expect(snapshot.executable).toEqual(["packages/cli/bin.sh"]);
		const ran = await verify({
			...base,
			input,
			snapshot,
			commands: ['test "$(node_modules/.bin/cli)" = cli'],
		});
		expect(ran).toEqual({ result: "passed" });
	});

	it("runs a given commit", async () => {
		writeFileSync(path.join(source, "b.txt"), "b\n");
		sh(source, "add", "b.txt");
		commit("second");
		const later = await takeHead(dir(), source, "later.git");
		const snapshot = await setUp({ ...base, input: later }, []);
		const result = await verify({
			...base,
			input: later,
			snapshot,
			commit: later.commit,
			commands: ["test -f b.txt"],
		});
		expect(result).toEqual({ result: "passed" });
	});

	it("has no network", async () => {
		const snapshot = await setUp(base, []);
		const result = await verify({
			...base,
			snapshot,
			commands: [
				"! getent hosts registry.npmjs.org",
				"! (exec 3<>/dev/tcp/1.1.1.1/443) 2>/dev/null",
			],
		});
		expect(result).toEqual({ result: "passed" });
	});

	it("has HOME and the image's environment, nothing else", async () => {
		const snapshot = await setUp(base, []);
		const result = await verify({ ...base, snapshot, commands: [ENV_DUMP] });
		if (result.result !== "failed") throw new Error();
		const allowed = allowedNames();
		expect(Object.keys(envOf(result.stdoutTail)).filter((name) => !allowed.has(name))).toEqual([]);
	});

	it("gets a fresh copy each time, and deletes it", async () => {
		const snapshot = await setUp(base, [
			"mkdir -p node_modules ~/.cache && echo original > node_modules/m && echo original > ~/.cache/m",
			// Read-only, like a Go module cache.
			"mkdir -p ~/go/mod && touch ~/go/mod/f && chmod 0555 ~/go/mod",
		]);
		const planted = await verify({
			...base,
			snapshot,
			commands: ["echo planted > node_modules/m; echo planted > ~/.cache/m; exit 1"],
		});
		expect(planted).toMatchObject({ result: "failed", index: 0 });
		const clean = await verify({
			...base,
			snapshot,
			commands: ['test "$(cat node_modules/m ~/.cache/m)" = "original\noriginal"'],
		});
		expect(clean).toEqual({ result: "passed" });
		expect(readdirSync(base.root)).toEqual(["setup"]);
	});

	it("never runs where setup ran", async () => {
		const snapshot = await setUp(base, ["mkdir node_modules && echo original > node_modules/m"]);
		writeFileSync(path.join(snapshot.work, "node_modules/x"), "");
		const result = await verify({
			...base,
			snapshot,
			commands: ['test "$(cat node_modules/m)" = original', "! mount | grep -q /setup/"],
		});
		expect(result).toEqual({ result: "passed" });
	});
});
