import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import { type CheckOptions, setup, verify } from "../../src/kernel/checks.ts";
import { gitRunner } from "../../src/kernel/git.ts";
import { removeTree, type Snapshot } from "../../src/kernel/snapshot.ts";
import { takeInput } from "../../src/kernel/workspace.ts";
import { host, newRun, out, USER } from "./support/containers.ts";

let run = newRun();
let dir: string;
let source: string;
let base: CheckOptions;

const sh = (...args: string[]) =>
	execFileSync("git", args, {
		cwd: source,
		encoding: "utf8",
		env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null" },
	}).trim();
const commit = (message: string) =>
	sh("-c", "user.name=t", "-c", "user.email=t@e", "commit", "--quiet", "-m", message);

beforeEach(async () => {
	dir = mkdtempSync(path.join(tmpdir(), "hull-checks-"));
	source = path.join(dir, "src");
	mkdirSync(source);
	writeFileSync(path.join(source, "a.txt"), "a\n");
	writeFileSync(path.join(source, ".gitignore"), "node_modules/\n");
	sh("init", "--quiet");
	sh("add", "--all");
	commit("base");
	const input = await takeInput(gitRunner(), {
		source,
		ref: "HEAD",
		hostGit: path.join(dir, "host.git"),
	});
	const root = path.join(dir, "run");
	mkdirSync(root);
	base = {
		docker: host,
		git: gitRunner(),
		run,
		image: inject("agentImageId"),
		input,
		user: USER,
		commands: [],
		root,
	};
});
afterEach(async () => {
	await host.removeRun(run);
	run = newRun();
	removeTree(dir);
});

/** Runs setup, which must pass, and returns its snapshot. */
async function setUp(commands: string[]): Promise<Snapshot> {
	const result = await setup({ ...base, run, commands });
	if (result.result !== "passed") throw new Error(`setup: ${JSON.stringify(result)}`);
	return result.snapshot;
}

/** What the container's environment held, from the output of a command made to fail. */
const ENV_DUMP = "env; exit 7";
function envOf(tail: string): Record<string, string> {
	const lines = tail.split("\n").filter((line) => line.includes("="));
	return Object.fromEntries(
		lines.map((line) => [line.split("=")[0], line.slice(line.indexOf("=") + 1)]),
	);
}
/** What any process of the image has: its own variables, and what the shell and Docker add. */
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
		await setUp(["getent hosts registry.npmjs.org", "exec 3<>/dev/tcp/registry.npmjs.org/443"]);
	});

	it("has HOME and the image's environment, nothing else", async () => {
		process.env.HULL_TEST_SECRET = "host-only";
		const result = await setup({ ...base, run, commands: [ENV_DUMP] });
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
			run,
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
		const result = await setup({ ...base, run, commands: ["sleep 60"], wallSeconds: 2 });
		expect(result).toMatchObject({ result: "failed", index: 0, timedOut: true });
	});

	it("refuses changes to tracked files, but not an executable bit", async () => {
		await setUp(["chmod +x a.txt"]);
		const changed = await setup({
			...base,
			run,
			root: mkdtempSync(path.join(dir, "again-")),
			commands: ["echo b > a.txt; rm .gitignore; mkdir -p node_modules; touch new"],
		});
		expect(changed).toEqual({ result: "changed", paths: [".gitignore", "a.txt"], more: 0 });
	});

	it("records what it left, and HOME", async () => {
		const snapshot = await setUp([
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
		const snapshot = await setUp([
			"mkdir -p node_modules/.bin .venv/real ~/.local/bin",
			// Absolute paths, as a virtualenv and an editable install hold them.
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
		sh("add", "--all");
		commit("cli");
		const input = await takeInput(gitRunner(), {
			source,
			ref: "HEAD",
			hostGit: path.join(dir, "cli.git"),
		});
		// As npm's bin-links does, through the workspace package's link in node_modules.
		const result = await setup({
			...base,
			input,
			run,
			commands: [
				"mkdir -p node_modules/.bin && ln -s ../packages/cli node_modules/cli",
				"ln -s ../cli/bin.sh node_modules/.bin/cli && chmod +x node_modules/cli/bin.sh",
			],
		});
		if (result.result !== "passed") throw new Error(JSON.stringify(result));
		expect(result.snapshot.executable).toEqual(["packages/cli/bin.sh"]);
		const ran = await verify({
			...base,
			input,
			snapshot: result.snapshot,
			commands: ['test "$(node_modules/.bin/cli)" = cli'],
		});
		expect(ran).toEqual({ result: "passed" });
	});

	it("runs a given commit", async () => {
		writeFileSync(path.join(source, "b.txt"), "b\n");
		sh("add", "b.txt");
		commit("second");
		const later = await takeInput(gitRunner(), {
			source,
			ref: "HEAD",
			hostGit: path.join(dir, "later.git"),
		});
		const snapshot = await setup({ ...base, input: later, run });
		if (snapshot.result !== "passed") throw new Error();
		const result = await verify({
			...base,
			input: later,
			snapshot: snapshot.snapshot,
			commit: later.commit,
			commands: ["test -f b.txt"],
		});
		expect(result).toEqual({ result: "passed" });
	});

	it("has no network", async () => {
		const snapshot = await setUp([]);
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
		const snapshot = await setUp([]);
		const result = await verify({ ...base, snapshot, commands: [ENV_DUMP] });
		if (result.result !== "failed") throw new Error();
		const allowed = allowedNames();
		expect(Object.keys(envOf(result.stdoutTail)).filter((name) => !allowed.has(name))).toEqual([]);
	});

	it("gets a fresh copy each time, and deletes it", async () => {
		const snapshot = await setUp([
			"mkdir -p node_modules ~/.cache && echo original > node_modules/m && echo original > ~/.cache/m",
			// A read-only directory, as a Go module cache has.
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
		const snapshot = await setUp(["mkdir node_modules && echo original > node_modules/m"]);
		writeFileSync(path.join(snapshot.work, "node_modules/x"), "");
		const result = await verify({
			...base,
			snapshot,
			commands: ['test "$(cat node_modules/m)" = original', "! mount | grep -q /setup/"],
		});
		expect(result).toEqual({ result: "passed" });
	});
});
