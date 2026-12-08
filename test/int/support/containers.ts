import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { inject } from "vitest";
import { type CheckOptions, setup } from "../../../src/kernel/checks.ts";
import { dockerEnv } from "../../../src/kernel/docker/cli.ts";
import { type Docker, docker } from "../../../src/kernel/docker/docker.ts";
import { ownerOf } from "../../../src/kernel/docker/owner.ts";
import { createRunNetworks, type RunNetworks } from "../../../src/kernel/docker/peer.ts";
import type { ContainerSpec, Network, RunId } from "../../../src/kernel/docker/spec.ts";
import { gitRunner } from "../../../src/kernel/git.ts";
import { type RunProxy, startProxy } from "../../../src/kernel/model-proxy.ts";
import type { Snapshot } from "../../../src/kernel/snapshot.ts";
import { makeRepo, takeHead } from "../../unit/support/repo.ts";

export const ENV = dockerEnv(process.env);
export const host = docker({ env: ENV });
export const USER = { uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 };
export const OWNER = ownerOf(process.pid);
export const newRun = (): RunId => `t-${randomUUID()}`;
export const support = (name: string) => path.join(import.meta.dirname, name);

/** Keeps stderr out of the test's. */
export const out = (args: string[]): string =>
	execFileSync("docker", args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
	}).trim();

/** Removed with the run, or as a leftover. */
export const labels = (run: RunId, owner: string = OWNER) => [
	"--label",
	`hull.run=${run}`,
	"--label",
	`hull.owner=${owner}`,
];

export function agentSpec(run: RunId, part: Partial<ContainerSpec> = {}): ContainerSpec {
	return {
		run,
		role: "agent",
		image: inject("agentImageId"),
		command: ["cat"],
		user: USER,
		env: {},
		mounts: [],
		networks: [],
		limits: { memoryMb: 512, cpus: 1, pids: 64, wallSeconds: 60 },
		...part,
	};
}

/** Not a real key: the API refuses it, and nothing is charged. */
export const FAKE_KEY = `sk-ant-api03-hull-test-${randomUUID()}`;

/** With the model proxy at the peer's address. */
export async function startPeer(run: RunId): Promise<RunNetworks & { proxy: RunProxy }> {
	const networks = await createRunNetworks(host, run);
	const proxy = await startProxy(host, {
		run,
		image: inject("proxyImageId"),
		networks,
		key: FAKE_KEY,
		capUsd: 1,
		wallSeconds: 600,
	});
	return { ...networks, proxy };
}

/** Returns a function giving the text so far. */
export function collect(stream: Readable): () => string {
	let text = "";
	stream.setEncoding("utf8").on("data", (chunk: string) => {
		text += chunk;
	});
	return () => text;
}

export async function finish(spec: ContainerSpec, d: Docker = host) {
	const started = await d.start(spec);
	const [stdout, stderr] = [collect(started.stdout), collect(started.stderr)];
	started.stdin.end();
	// Awaited first: `{ stdout: stdout(), ...(await exit) }` would read stdout too early.
	const exit = await started.exit;
	return { stdout: stdout(), stderr: stderr(), ...exit };
}

/** In a sealed container; parses what it printed. */
export async function runScript(
	run: RunId,
	networks: Network[],
	script: string,
	args: string[],
): Promise<unknown> {
	const { code, stdout, stderr } = await finish(
		agentSpec(run, {
			command: ["node", "/s.mjs", ...args],
			mounts: [{ host: support(script), container: "/s.mjs", readOnly: true }],
			networks: networks.map(({ name }) => ({ network: name })),
		}),
	);
	if (code !== 0) throw new Error(`${script} exited ${code}: ${stderr}`);
	return JSON.parse(stdout);
}

/** A repository in `dir` and step options on its HEAD. */
export async function stepOptions(dir: string, run: RunId, files: Record<string, string>) {
	const source = makeRepo(path.join(dir, "src"), files);
	const root = path.join(dir, "run");
	mkdirSync(root);
	const options: CheckOptions = {
		docker: host,
		git: gitRunner(),
		run,
		image: inject("agentImageId"),
		input: await takeHead(dir, source),
		user: USER,
		commands: [],
		root,
	};
	return { source, options };
}

/** Setup must pass. */
export async function setUp(options: CheckOptions, commands: string[]): Promise<Snapshot> {
	const result = await setup({ ...options, commands });
	if (result.result !== "passed") throw new Error(`setup: ${JSON.stringify(result)}`);
	return result.snapshot;
}

export interface Target {
	readonly kind: "tcp" | "udp" | "connect" | "hello" | "lookup" | "tunnel";
	readonly host: string;
	readonly port?: number;
	readonly nonce?: string;
	/** `tunnel`: the request head sent. */
	readonly request?: string;
	/** `tunnel`: then a TLS handshake for this name. */
	readonly servername?: string;
}

export interface Probed {
	readonly reached: boolean;
	readonly error: string | null;
	readonly address?: string;
}

const script = (name: string) => ["--mount", `type=bind,src=${support(name)},dst=/s.mjs,readonly`];

/** Nothing isolates the container but the network it is given. */
export async function probeFrom(run: RunId, network: string, target: Target): Promise<Probed> {
	// Not synchronous: some targets are served by this very process.
	const { stdout } = await promisify(execFile)("docker", [
		"run",
		"--rm",
		...labels(run),
		"--network",
		network,
		"--add-host=host.docker.internal:host-gateway",
		...script("probe.mjs"),
		inject("agentImageId"),
		"node",
		"/s.mjs",
		JSON.stringify(target),
	]);
	return JSON.parse(stdout) as Probed;
}

export async function logged(id: string, check: (text: string) => boolean): Promise<string> {
	const end = performance.now() + 20_000;
	for (;;) {
		const text = out(["logs", id]);
		if (check(text)) return text;
		if (performance.now() > end) throw new Error(`the container never logged it: ${text}`);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

/** On the Docker host's own network, on ports no test chose. */
export async function plantOnHost(run: RunId) {
	const nonce = randomUUID();
	const id = out([
		"run",
		"-d",
		...labels(run),
		"--network=host",
		...script("plant.mjs"),
		inject("agentImageId"),
		"node",
		"/s.mjs",
		nonce,
	]);
	const ports = JSON.parse(await logged(id, (text) => text !== "")) as { tcp: number; udp: number };
	return { nonce, ...ports };
}

/** Not sealed by hull. Returns its name and gateway. */
export function plantNetwork(run: RunId, options: string[]) {
	const name = `hull-planted-${randomUUID()}`;
	out(["network", "create", ...labels(run), ...options, name]);
	const format = "{{(index .IPAM.Config 0).Gateway}}";
	return { name, gateway: out(["network", "inspect", "--format", format, name]) };
}

export const defaultGateway = () =>
	out(["network", "inspect", "--format", "{{(index .IPAM.Config 0).Gateway}}", "bridge"]);

/**
 * Like a local database's port. Docker Desktop forwards containers to loopback; elsewhere the
 * bridge's own address is the host.
 */
export async function plantInProcess() {
	const nonce = randomUUID();
	const server = createServer((socket) => {
		socket.on("error", () => {});
		socket.end(nonce);
	});
	const address = process.platform === "darwin" ? "127.0.0.1" : defaultGateway();
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, address, resolve);
	});
	const bound = server.address();
	if (bound === null || typeof bound === "string") throw new Error("not a port");
	return { nonce, port: bound.port, close: () => server.close() };
}
