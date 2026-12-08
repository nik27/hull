import { randomBytes } from "node:crypto";
import type { Container, Docker } from "./docker/docker.ts";
import { PEER_PORT, peerAttachments, type RunNetworks } from "./docker/peer.ts";
import type { RunId } from "./docker/spec.ts";
import type { ProxyConfig } from "./proxy/main.ts";
import type { ResponseLine, UsageLine } from "./proxy/server.ts";
import type { TunnelConfig, TunnelLine } from "./proxy/tunnel.ts";

/** Step containers get its address and a token worth nothing elsewhere. */
export interface RunProxy {
	readonly baseUrl: string;
	readonly token: string;
	/** Micro-dollars, as last reported. */
	spent(): number;
	usage(): readonly UsageLine[];
	/** Every upstream response status so far. */
	statuses(): readonly number[];
	stop(): Promise<readonly UsageLine[]>;
}

/** Subscription mode: steps reach the API through it, end to end. */
export interface RunTunnel {
	readonly proxyUrl: string;
	/** Every CONNECT so far. Targets are untrusted. */
	connects(): readonly TunnelLine[];
	stop(): Promise<void>;
}

/** The only target the tunnel allows. */
export const API_TARGET = "api.anthropic.com:443";

const UP_MS = 30_000;

interface PeerOptions {
	readonly run: RunId;
	readonly image: string;
	readonly networks: RunNetworks;
	/** At least as long as every step it serves. */
	readonly wallSeconds: number;
}

/** Config over stdin only, so it is in no argv, env file or `docker inspect`. */
async function startPeer(
	docker: Docker,
	options: PeerOptions & {
		readonly entry: string;
		readonly config: unknown;
		readonly onLine: (value: { type?: unknown }) => void;
	},
): Promise<Container> {
	const container = await docker.start({
		run: options.run,
		role: "peer",
		image: options.image,
		command: ["node", `/opt/hull/proxy/${options.entry}`],
		user: { uid: 65534, gid: 65534 },
		env: {},
		mounts: [],
		// Bodies up to 32 MiB are parsed and re-serialized.
		limits: { memoryMb: 1024, cpus: 1, pids: 64, wallSeconds: options.wallSeconds },
		networks: peerAttachments(options.networks),
	});
	container.stdin.end(`${JSON.stringify(options.config)}\n`);

	let pending = "";
	const up = Promise.withResolvers<void>();
	container.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		const split = (pending + chunk).split("\n");
		pending = split.pop() ?? "";
		for (const line of split) {
			try {
				const value = JSON.parse(line) as { type?: unknown };
				if (value.type === "up") up.resolve();
				else options.onLine(value);
			} catch {}
		}
	});
	container.stderr.resume();
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			up.promise,
			container.exit.then(({ code }) => {
				throw new Error(`the model proxy exited ${code} before it was up`);
			}),
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error("the model proxy did not come up")), UP_MS);
			}),
		]);
	} catch (error) {
		await container.kill();
		throw error;
	} finally {
		clearTimeout(timer);
	}
	return container;
}

/** The key goes over stdin only. */
export async function startProxy(
	docker: Docker,
	options: PeerOptions & {
		readonly key: string;
		/** In dollars. */
		readonly capUsd: number;
	},
): Promise<RunProxy> {
	const token = `hull-${randomBytes(32).toString("hex")}`;
	const host = options.networks.peerIp;
	const config: ProxyConfig = {
		key: options.key,
		token,
		cap: Math.round(options.capUsd * 1_000_000),
		host,
		port: PEER_PORT,
	};
	const lines: UsageLine[] = [];
	const statuses: number[] = [];
	const container = await startPeer(docker, {
		...options,
		entry: "main.ts",
		config,
		onLine(value) {
			if (value.type === "usage") lines.push(value as UsageLine);
			if (value.type === "response") statuses.push((value as ResponseLine).status);
		},
	});
	return {
		baseUrl: `http://${host}:${PEER_PORT}`,
		token,
		spent: () => lines.at(-1)?.spent ?? 0,
		usage: () => [...lines],
		statuses: () => [...statuses],
		async stop() {
			await container.kill();
			return [...lines];
		},
	};
}

/** Holds no credential: the subscription token goes only to the agent. */
export async function startTunnel(docker: Docker, options: PeerOptions): Promise<RunTunnel> {
	const host = options.networks.peerIp;
	const config: TunnelConfig = { allow: API_TARGET, host, port: PEER_PORT };
	const connects: TunnelLine[] = [];
	const container = await startPeer(docker, {
		...options,
		entry: "tunnel.ts",
		config,
		onLine(value) {
			if (value.type === "connect") connects.push(value as TunnelLine);
		},
	});
	return {
		proxyUrl: `http://${host}:${PEER_PORT}`,
		connects: () => [...connects],
		async stop() {
			await container.kill();
		},
	};
}
