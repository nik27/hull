import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_TAIL, setup, verify } from "../../src/kernel/checks.ts";
import type { Container, Docker } from "../../src/kernel/docker/docker.ts";
import type { ContainerSpec } from "../../src/kernel/docker/spec.ts";
import { gitRunner } from "../../src/kernel/git.ts";
import { removeTree } from "../../src/kernel/snapshot.ts";
import { type Input, takeInput } from "../../src/kernel/workspace.ts";

/** A Docker that runs nothing: each command's exit code and output come from `outcome`. */
function fakeDocker(outcome: (command: string) => { code: number; out?: string; err?: string }) {
	const specs: ContainerSpec[] = [];
	const networks: string[] = [];
	const docker = {
		async createNetwork(_run, kind) {
			networks.push(kind);
			return { name: `net-${kind}`, kind, subnet: "10.232.0.0/29" };
		},
		async start(spec) {
			specs.push(spec);
			const { code, out = "", err = "" } = outcome(spec.command.at(-1) ?? "");
			const stdout = new PassThrough();
			const stderr = new PassThrough();
			const exit = new Promise<{ code: number; timedOut: boolean }>((resolve) => {
				setImmediate(() => {
					stdout.end(out);
					stderr.end(err);
					setImmediate(() => resolve({ code, timedOut: code === 124 }));
				});
			});
			return {
				id: "c",
				stdin: new PassThrough(),
				stdout,
				stderr,
				exit,
				kill: async () => {},
			} as Container;
		},
	} as Docker;
	return { docker, specs, networks };
}

let dir: string;
let input: Input;
beforeEach(async () => {
	dir = mkdtempSync(path.join(tmpdir(), "hull-checks-"));
	const source = path.join(dir, "src");
	mkdirSync(source);
	writeFileSync(path.join(source, "a.txt"), "a");
	const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null" };
	const sh = (...args: string[]) => execFileSync("git", args, { cwd: source, env });
	sh("init", "--quiet");
	sh("add", "a.txt");
	sh("-c", "user.name=t", "-c", "user.email=t@e", "commit", "--quiet", "-m", "a");
	input = await takeInput(gitRunner(), { source, ref: "HEAD", hostGit: path.join(dir, "h.git") });
});
afterEach(() => removeTree(dir));

const options = (docker: Docker, commands: string[]) => ({
	docker,
	git: gitRunner(),
	run: "r1",
	image: "sha256:img",
	input,
	user: { uid: 1000, gid: 1000 },
	commands,
	root: dir,
});

describe("setup", () => {
	it("runs each command in order on an egress network, with HOME and nothing else", async () => {
		const fake = fakeDocker(() => ({ code: 0 }));
		const result = await setup(options(fake.docker, ["one", "two"]));
		expect(result.result).toBe("passed");
		expect(fake.networks).toEqual(["egress"]);
		expect(fake.specs.map((s) => s.command)).toEqual([
			["bash", "-eo", "pipefail", "-c", "one"],
			["bash", "-eo", "pipefail", "-c", "two"],
		]);
		for (const spec of fake.specs) {
			expect(spec.env).toEqual({ HOME: "/home/agent" });
			expect(spec.role).toBe("setup");
			expect(spec.workdir).toBe("/workspace");
			expect(spec.networks).toEqual([{ network: "net-egress" }]);
			expect(spec.mounts.map((m) => [m.container, m.readOnly])).toEqual([
				["/workspace", false],
				["/home/agent", false],
			]);
			expect(spec.limits.wallSeconds).toBe(900);
		}
	});

	it("stops at the first failure with its index, code and tails", async () => {
		const fake = fakeDocker((c) =>
			c === "two" ? { code: 3, out: `${"x".repeat(MAX_TAIL)}END`, err: "bad" } : { code: 0 },
		);
		const result = await setup(options(fake.docker, ["one", "two", "three"]));
		expect(result).toMatchObject({
			result: "failed",
			index: 1,
			code: 3,
			timedOut: false,
			stderrTail: "bad",
		});
		if (result.result !== "failed") throw new Error();
		expect(result.stdoutTail.length).toBe(MAX_TAIL);
		expect(result.stdoutTail.endsWith("END")).toBe(true);
		expect(fake.specs).toHaveLength(2);
	});

	it("passes with no commands, starting nothing", async () => {
		const fake = fakeDocker(() => ({ code: 0 }));
		const result = await setup(options(fake.docker, []));
		expect(result).toMatchObject({ result: "passed", snapshot: { paths: [] } });
		expect(fake.specs).toEqual([]);
		expect(fake.networks).toEqual([]);
	});
});

describe("verify", () => {
	it("runs with no network, as checks, and deletes its copy", async () => {
		const fake = fakeDocker((c) => ({ code: c === "fail" ? 1 : 0 }));
		const passed = await setup(options(fake.docker, []));
		if (passed.result !== "passed") throw new Error();
		const ran = await verify({
			...options(fake.docker, ["ok", "fail", "never"]),
			snapshot: passed.snapshot,
		});
		expect(ran).toMatchObject({ result: "failed", index: 1, code: 1 });
		const checks = fake.specs.filter((s) => s.role === "check");
		expect(checks).toHaveLength(2);
		for (const spec of checks) {
			expect(spec.networks).toEqual([]);
			expect(spec.env).toEqual({ HOME: "/home/agent" });
		}
		const work = checks[0]?.mounts[0]?.host ?? "";
		expect(work.startsWith(path.join(dir, "verify-"))).toBe(true);
		expect(existsSync(work)).toBe(false);
	});
});
