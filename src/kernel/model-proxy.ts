import { randomBytes } from "node:crypto";
import type { Container, Docker } from "./docker/docker.ts";
import { PEER_PORT, peerAttachments, type RunNetworks } from "./docker/peer.ts";
import type { RunId } from "./docker/spec.ts";
import type { ProxyConfig } from "./proxy/main.ts";
import type { ReserveLine, ResponseLine, UsageLine } from "./proxy/server.ts";
import type { TunnelConfig, TunnelLine } from "./proxy/tunnel.ts";

/** Step containers get its address and a token worth nothing elsewhere. */
export interface RunProxy {
	readonly baseUrl: string;
	readonly token: string;
	/** Micro-dollars: what is settled, plus the request in flight at its worst. */
	spent(): number;
	/** It exited before `stop()`. */
	died(): boolean;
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
	/** It exited before `stop()`. */
	died(): boolean;
	stop(): Promise<void>;
}

/** The only target the tunnel allows. */
export const API_TARGET = "api.anthropic.com:443";

const UP_MS = 30_000;

/** Parses and re-serializes bodies up to 32 MiB. */
const PROXY_MEMORY_MB = 1024;
/** Only relays bytes, but a flood over 50 connections takes about 250 MiB. */
const TUNNEL_MEMORY_MB = 512;

/**
 * Settled spend plus a reserve no usage line settled yet: the request a proxy that died left open
 * counts at its worst, so the total is never stale.
 */
export function spentOf(lines: readonly (UsageLine | ReserveLine)[]): number {
	let spent = 0;
	let open = 0;
	for (const line of lines) {
		if (line.type === "reserve") open = line.cost;
		else {
			spent = line.spent;
			open = 0;
		}
	}
	return spent + open;
}

interface Peer {
	readonly container: Container;
	died(): boolean;
	stop(): Promise<void>;
}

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
		readonly memoryMb: number;
		readonly onLine: (value: { type?: unknown }) => void;
	},
): Promise<Peer> {
	const container = await docker.start({
		run: options.run,
		role: "peer",
		image: options.image,
		command: ["node", `/opt/hull/proxy/${options.entry}`],
		user: { uid: 65534, gid: 65534 },
		env: {},
		mounts: [],
		limits: {
			memoryMb: options.memoryMb,
			cpus: 1,
			pids: 64,
			wallSeconds: options.wallSeconds,
		},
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
	let stopping = false;
	let died = false;
	void container.exit.then(() => {
		if (!stopping) died = true;
	});
	return {
		container,
		died: () => died,
		async stop() {
			stopping = true;
			await container.kill();
		},
	};
}

/** What a proxy writes, kept as it arrives. A usage line is counted before `onUsage` hears of it. */
export function proxyLedger(onUsage?: (line: UsageLine) => void) {
	const lines: (UsageLine | ReserveLine)[] = [];
	const statuses: number[] = [];
	return {
		lines,
		statuses,
		onLine(value: { type?: unknown }): void {
			if (value.type === "usage" || value.type === "reserve") {
				lines.push(value as UsageLine | ReserveLine);
			}
			// After the push: the cap's ledger never depends on the listener.
			if (value.type === "usage" && onUsage !== undefined) {
				try {
					onUsage(value as UsageLine);
				} catch {}
			}
			if (value.type === "response") statuses.push((value as ResponseLine).status);
		},
	};
}

/** The key goes over stdin only. */
export async function startProxy(
	docker: Docker,
	options: PeerOptions & {
		readonly key: string;
		/** In dollars. */
		readonly capUsd: number;
		/** Each settled usage line, once this proxy has counted it. What it throws is dropped. */
		readonly onUsage?: (line: UsageLine) => void;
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
	const { lines, statuses, onLine } = proxyLedger(options.onUsage);
	const peer = await startPeer(docker, {
		...options,
		entry: "main.ts",
		config,
		memoryMb: PROXY_MEMORY_MB,
		onLine,
	});
	return {
		baseUrl: `http://${host}:${PEER_PORT}`,
		token,
		spent: () => spentOf(lines),
		died: peer.died,
		usage: () => lines.filter((line) => line.type === "usage"),
		statuses: () => [...statuses],
		async stop() {
			await peer.stop();
			return lines.filter((line) => line.type === "usage");
		},
	};
}

/** Holds no credential: the subscription token goes only to the agent. */
export async function startTunnel(docker: Docker, options: PeerOptions): Promise<RunTunnel> {
	const host = options.networks.peerIp;
	const config: TunnelConfig = { allow: API_TARGET, host, port: PEER_PORT };
	const connects: TunnelLine[] = [];
	const peer = await startPeer(docker, {
		...options,
		entry: "tunnel.ts",
		config,
		memoryMb: TUNNEL_MEMORY_MB,
		onLine(value) {
			if (value.type === "connect") connects.push(value as TunnelLine);
		},
	});
	return {
		proxyUrl: `http://${host}:${PEER_PORT}`,
		connects: () => [...connects],
		died: peer.died,
		stop: peer.stop,
	};
}
