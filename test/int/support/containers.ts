import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { inject } from "vitest";
import { dockerEnv } from "../../../src/kernel/docker/cli.ts";
import { type Container, docker } from "../../../src/kernel/docker/docker.ts";
import { ownerOf } from "../../../src/kernel/docker/owner.ts";
import {
	createRunNetworks,
	PEER_PORT,
	peerAttachments,
	type RunNetworks,
} from "../../../src/kernel/docker/peer.ts";
import type { ContainerSpec, Network, RunId } from "../../../src/kernel/docker/spec.ts";

export const ENV = dockerEnv(process.env);
export const host = docker({ env: ENV });
export const USER = { uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 };
export const OWNER = ownerOf(process.pid);
export const newRun = (): RunId => `t-${randomUUID()}`;
export const support = (name: string) => path.join(import.meta.dirname, name);

/** Runs docker and returns its output; stderr is kept out of the test's. */
export const out = (args: string[]): string =>
	execFileSync("docker", args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
	}).trim();

/** The labels that make something the test's own: removed with the run, or as a leftover. */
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

/** Resolves once the container has printed `up`. */
function whenUp(container: Container): Promise<void> {
	return new Promise((resolve, reject) => {
		let text = "";
		const timer = setTimeout(() => reject(new Error(`never up: ${text}`)), 20_000);
		container.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			text += chunk;
			if (text.includes("up")) {
				clearTimeout(timer);
				resolve();
			}
		});
		container.exit.then(({ code }) => reject(new Error(`exited ${code}: ${text}`)));
	});
}

/** A run's networks, with a stand-in for the proxy at the peer's address. */
export async function startStubPeer(run: RunId): Promise<RunNetworks> {
	const networks = await createRunNetworks(host, run);
	const peer = await host.start(
		agentSpec(run, {
			role: "peer",
			command: ["node", "/s.mjs", networks.peerIp, String(PEER_PORT)],
			mounts: [{ host: support("stub-peer.mjs"), container: "/s.mjs", readOnly: true }],
			networks: peerAttachments(networks),
		}),
	);
	await whenUp(peer);
	return networks;
}

/** Runs a support script in a sealed container to its end and parses what it printed. */
export async function runScript(
	run: RunId,
	networks: Network[],
	script: string,
	args: string[],
): Promise<unknown> {
	const container = await host.start(
		agentSpec(run, {
			command: ["node", "/s.mjs", ...args],
			mounts: [{ host: support(script), container: "/s.mjs", readOnly: true }],
			networks: networks.map(({ name }) => ({ network: name })),
		}),
	);
	let stdout = "";
	let stderr = "";
	container.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	container.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	container.stdin.end();
	const { code } = await container.exit;
	if (code !== 0) throw new Error(`${script} exited ${code}: ${stderr}`);
	return JSON.parse(stdout);
}

export interface Target {
	readonly kind: "tcp" | "udp" | "connect" | "hello" | "lookup";
	readonly host: string;
	readonly port?: number;
	readonly nonce?: string;
}

export interface Probed {
	readonly reached: boolean;
	readonly error: string | null;
	readonly address?: string;
}

const script = (name: string) => ["--mount", `type=bind,src=${support(name)},dst=/s.mjs,readonly`];

/** Probes from a container that nothing isolates but the network it is given. */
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

/** Waits until a container's log passes `check`, and returns the log. */
export async function logged(id: string, check: (text: string) => boolean): Promise<string> {
	const end = performance.now() + 20_000;
	for (;;) {
		const text = out(["logs", id]);
		if (check(text)) return text;
		if (performance.now() > end) throw new Error(`the container never logged it: ${text}`);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
}

/** Listens, on the Docker host's own network, on ports no test chose. */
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

/** A network of the run that hull did not seal. Returns its name and its gateway. */
export function plantNetwork(run: RunId, options: string[]) {
	const name = `hull-planted-${randomUUID()}`;
	out(["network", "create", ...labels(run), ...options, name]);
	const format = "{{(index .IPAM.Config 0).Gateway}}";
	return { name, gateway: out(["network", "inspect", "--format", format, name]) };
}

export const defaultGateway = () =>
	out(["network", "inspect", "--format", "{{(index .IPAM.Config 0).Gateway}}", "bridge"]);

/**
 * A port of this machine, as a database's would be. Docker Desktop passes containers on to loopback;
 * elsewhere the bridge's own address is the host.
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
