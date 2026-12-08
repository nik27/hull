import { randomBytes } from "node:crypto";
import type { Docker } from "./docker/docker.ts";
import { PEER_PORT, peerAttachments, type RunNetworks } from "./docker/peer.ts";
import type { RunId } from "./docker/spec.ts";
import type { ProxyConfig } from "./proxy/main.ts";
import type { ResponseLine, UsageLine } from "./proxy/server.ts";

/** What a run's step containers are given: an address and a token that is worth nothing elsewhere. */
export interface RunProxy {
	readonly baseUrl: string;
	readonly token: string;
	/** In micro-dollars, as the proxy last told. */
	spent(): number;
	/** One line per metered request, so far. */
	usage(): readonly UsageLine[];
	/** The status of every response from upstream, so far. */
	statuses(): readonly number[];
	/** Ends the proxy and returns what it metered. */
	stop(): Promise<readonly UsageLine[]>;
}

const UP_MS = 30_000;

/**
 * Starts a run's model proxy at the peer's address. The key reaches it over stdin only, so it is in
 * no argv, env file or `docker inspect`.
 */
export async function startProxy(
	docker: Docker,
	options: {
		readonly run: RunId;
		readonly image: string;
		readonly networks: RunNetworks;
		readonly key: string;
		/** In dollars. */
		readonly capUsd: number;
		/** At least as long as every step the proxy serves. */
		readonly wallSeconds: number;
	},
): Promise<RunProxy> {
	const token = `hull-${randomBytes(32).toString("hex")}`;
	const host = options.networks.peerIp;
	const container = await docker.start({
		run: options.run,
		role: "peer",
		image: options.image,
		command: ["node", "/opt/hull/proxy/main.ts"],
		user: { uid: 65534, gid: 65534 },
		env: {},
		mounts: [],
		// Bodies of up to 32 MiB, parsed and written again.
		limits: { memoryMb: 1024, cpus: 1, pids: 64, wallSeconds: options.wallSeconds },
		networks: peerAttachments(options.networks),
	});
	const config: ProxyConfig = {
		key: options.key,
		token,
		cap: Math.round(options.capUsd * 1_000_000),
		host,
		port: PEER_PORT,
	};
	container.stdin.end(`${JSON.stringify(config)}\n`);

	const lines: UsageLine[] = [];
	const statuses: number[] = [];
	let text = "";
	let up: () => void = () => {};
	const isUp = new Promise<void>((resolve) => {
		up = resolve;
	});
	container.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		text += chunk;
		for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
			const line = text.slice(0, end);
			text = text.slice(end + 1);
			try {
				const value = JSON.parse(line) as { type?: unknown };
				if (value.type === "up") up();
				if (value.type === "usage") lines.push(value as UsageLine);
				if (value.type === "response") statuses.push((value as ResponseLine).status);
			} catch {}
		}
	});
	container.stderr.resume();
	let timer: NodeJS.Timeout | undefined;
	try {
		await Promise.race([
			isUp,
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
