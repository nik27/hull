// Subscription mode's peer: a CONNECT-only tunnel to one host:port. TLS runs end to end, so it
// never sees the token or what is asked for, only where to. One stdin line holds its config.
// Stdout carries `up`, then a line per request.
import net from "node:net";
import { createInterface } from "node:readline";

export interface TunnelConfig {
	/** `host:port`, the only target. */
	readonly allow: string;
	readonly host: string;
	readonly port: number;
}

export interface TunnelLine {
	readonly type: "connect";
	/** Untrusted, cut short. */
	readonly target: string;
	readonly allowed: boolean;
}

const MAX_HEAD = 8 * 1024;
const HEAD_MS = 10_000;
const UPSTREAM_MS = 10_000;
const FORBIDDEN = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

/** Only `CONNECT <allow> HTTP/1.x`, by name: an address literal for the same host is refused. */
export function connectTarget(head: string, allow: string): { target: string; allowed: boolean } {
	const line = head.split("\r\n", 1)[0] ?? "";
	const parts = line.split(" ");
	const target = (parts[1] ?? "").slice(0, 300);
	const allowed =
		parts.length === 3 &&
		parts[0] === "CONNECT" &&
		target === allow &&
		/^HTTP\/1\.[01]$/.test(parts[2] ?? "");
	return { target, allowed };
}

export function createTunnel(options: {
	readonly allow: string;
	readonly emit: (line: TunnelLine) => void;
	/** Tests point it elsewhere. */
	readonly connect?: (port: number, host: string) => net.Socket;
}): net.Server {
	const [allowHost = "", allowPort = ""] = options.allow.split(":");
	const connect = options.connect ?? ((port, host) => net.connect(port, host));
	return net.createServer((client) => {
		client.on("error", () => {});
		client.setTimeout(HEAD_MS, () => client.destroy());
		let head = Buffer.alloc(0);
		const onData = (chunk: Buffer) => {
			head = Buffer.concat([head, chunk]);
			const end = head.indexOf("\r\n\r\n");
			if (end < 0) {
				if (head.length > MAX_HEAD) client.destroy();
				return;
			}
			client.off("data", onData);
			client.pause();
			const { target, allowed } = connectTarget(
				head.subarray(0, end).toString("latin1"),
				options.allow,
			);
			options.emit({ type: "connect", target, allowed });
			if (!allowed) {
				client.end(FORBIDDEN);
				return;
			}
			const upstream = connect(Number(allowPort), allowHost);
			upstream.setTimeout(UPSTREAM_MS, () => upstream.destroy());
			upstream.on("error", () => client.destroy());
			upstream.on("close", () => client.destroy());
			client.on("close", () => upstream.destroy());
			upstream.once("connect", () => {
				upstream.setTimeout(0);
				client.setTimeout(0);
				client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				const rest = head.subarray(end + 4);
				if (rest.length > 0) upstream.write(rest);
				client.pipe(upstream).pipe(client);
				client.resume();
			});
		};
		client.on("data", onData);
	});
}

if (import.meta.main) {
	// The default prints the error, which could hold anything.
	process.on("uncaughtException", () => {
		console.error("the tunnel failed");
		process.exit(1);
	});
	const lines = createInterface({ input: process.stdin });
	const line = await new Promise<string>((resolve) => {
		lines.once("line", resolve);
		lines.once("close", () => resolve(""));
	});
	lines.close();
	const config = JSON.parse(line) as TunnelConfig;
	createTunnel({ allow: config.allow, emit: (entry) => console.log(JSON.stringify(entry)) }).listen(
		config.port,
		config.host,
		() => console.log(JSON.stringify({ type: "up" })),
	);
}
