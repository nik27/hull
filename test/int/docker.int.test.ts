import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { docker } from "../../src/kernel/docker/docker.ts";
import type { ContainerSpec } from "../../src/kernel/docker/spec.ts";
import { agentSpec, ENV, host, newRun, out, USER } from "./support/containers.ts";

let run = newRun();
afterEach(async () => {
	await host.removeRun(run);
	run = newRun();
});

const spec = (part: Partial<ContainerSpec> = {}) => agentSpec(run, part);
const limits = (wallSeconds: number) => ({ ...spec().limits, wallSeconds });

/** Runs a container to its end. */
async function finish(container: ContainerSpec) {
	const started = await host.start(container);
	let stdout = "";
	started.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	started.stdin.end();
	// Awaited first: `{ stdout, ...(await exit) }` would take stdout before any of it came.
	const exit = await started.exit;
	return { stdout, ...exit };
}

const exists = (name: string) =>
	out(["ps", "--all", "--quiet", "--filter", `name=^${name}$`]) !== "";

describe("a container", () => {
	it("runs as the given user with no capability, no new privileges and seccomp", async () => {
		const { stdout } = await finish(spec({ command: ["cat", "/proc/self/status"] }));
		const field = (name: string) => new RegExp(`^${name}:\\s+(.*)$`, "m").exec(stdout)?.[1];
		expect(field("Uid")?.split("\t")).toEqual(Array(4).fill(String(USER.uid)));
		for (const set of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
			expect(field(set)).toMatch(/^0+$/);
		}
		expect([field("NoNewPrivs"), field("Seccomp")]).toEqual(["1", "2"]);
	});

	it("has the limits of its spec in its cgroup", async () => {
		const files = ["memory.max", "memory.swap.max", "pids.max", "cpu.max"];
		const command = ["cat", ...files.map((file) => `/sys/fs/cgroup/${file}`)];
		const { stdout } = await finish(
			spec({ command, limits: { memoryMb: 128, cpus: 0.5, pids: 32, wallSeconds: 60 } }),
		);
		expect(stdout.split("\n")).toEqual([String(128 * 2 ** 20), "0", "32", "50000 100000", ""]);
	});

	it("has the wall limit as process 1, which it cannot trace, read or write", async () => {
		// 101 and 117 are ptrace on x86-64 and arm64; 16 is PTRACE_ATTACH.
		const script = `open(C, "<", "/proc/1/comm"); print scalar <C>;
			my $n = \`uname -m\` =~ /x86_64/ ? 101 : 117;
			print syscall($n, 16, 1, 0, 0) < 0 ? "no " : "attached ";
			print open(F, "+<", "/proc/1/mem") ? "mem " : "no ";
			print open(F, "<", "/proc/1/environ") ? "environ" : "no";`;
		const { stdout } = await finish(spec({ command: ["perl", "-e", script] }));
		expect(stdout).toBe("hull-wall\nno no no");
	});

	it("is killed at its wall limit when it fights it, and only then is timed out", async () => {
		const fight = `trap '' TERM; while :; do kill -STOP 1; kill -9 1; kill -STOP $PPID; sleep 0.2; done`;
		const fought = await finish(spec({ command: ["sh", "-c", fight], limits: limits(1) }));
		expect(fought).toMatchObject({ code: 137, timedOut: true });
		const merely = await finish(spec({ command: ["sh", "-c", "exit 124"] }));
		expect(merely).toMatchObject({ code: 124, timedOut: false });
	});

	it("ends at its wall limit when its host process is gone", async () => {
		const container = spec({ command: ["sh", "-c", "echo up; exec sleep 60"], limits: limits(4) });
		const file = path.join(import.meta.dirname, "support/start-and-wait.ts");
		const child = spawn(process.execPath, [file, JSON.stringify(container)], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const name = await new Promise<string>((resolve) => {
			child.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
		});
		await new Promise((resolve) => child.stderr.once("data", resolve));
		child.kill("SIGKILL");
		expect(exists(name)).toBe(true);
		await new Promise((resolve) => setTimeout(resolve, 14_000));
		expect(exists(name)).toBe(false);
	});

	it("is ended by kill, also when nobody reads its output", async () => {
		const container = await host.start(spec({ command: ["yes"] }));
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		await container.kill();
		expect(await container.exit).toEqual({ code: 137, timedOut: false });
		expect(exists(container.id)).toBe(false);
	});

	it("gets its env through the file, where no other process of the host sees it", async () => {
		const value = `canary-${newRun()}`;
		const container = await host.start(
			spec({ command: ["sh", "-c", "printenv CANARY; sleep 2"], env: { CANARY: value } }),
		);
		let stdout = "";
		container.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		const listing = execFileSync("ps", ["axeww", "-o", "pid,command"], {
			encoding: "utf8",
			maxBuffer: 64 * 2 ** 20,
		});
		const client = listing.split("\n").filter((line) => line.includes(container.id));
		expect(client.length).toBeGreaterThan(0);
		expect(client.join("\n")).not.toContain(value);
		await container.exit;
		expect(stdout).toBe(`${value}\n`);
	});

	it("gets no proxy of the docker CLI's config", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "hull-config-"));
		try {
			const proxy = "http://user:canary-71@corp.test:3128";
			const proxies = { default: { httpProxy: proxy, httpsProxy: proxy } };
			writeFileSync(path.join(dir, "config.json"), JSON.stringify({ proxies }));
			const format = "{{.Endpoints.docker.Host}}";
			const env = { ...ENV, DOCKER_HOST: out(["context", "inspect", "--format", format]) };
			const proxied = docker({ env: { ...env, DOCKER_CONFIG: dir } });
			const container = await proxied.start(spec({ command: ["env"] }));
			let stdout = "";
			container.stdout.on("data", (chunk) => {
				stdout += chunk;
			});
			expect((await container.exit).code).toBe(0);
			expect(stdout).not.toContain("canary-71");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
