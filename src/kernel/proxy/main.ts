// Proxy container entry. One stdin line holds all its config, the key included. Stdout carries
// `up`, then a usage line per metered request.
import { createInterface } from "node:readline";
import { createProxy } from "./server.ts";

export interface ProxyConfig {
	readonly key: string;
	readonly token: string;
	/** Micro-dollars. */
	readonly cap: number;
	readonly host: string;
	readonly port: number;
}

// The default prints the error, which could hold anything.
process.on("uncaughtException", () => {
	console.error("the proxy failed");
	process.exit(1);
});

const lines = createInterface({ input: process.stdin });
const line = await new Promise<string>((resolve) => {
	lines.once("line", resolve);
	lines.once("close", () => resolve(""));
});
lines.close();
let config: ProxyConfig;
try {
	config = JSON.parse(line) as ProxyConfig;
} catch {
	// The error would quote the line, and the line holds the key.
	console.error("the proxy's config is not JSON");
	process.exit(1);
}
const server = createProxy({
	key: config.key,
	token: config.token,
	cap: config.cap,
	upstream: new URL("https://api.anthropic.com"),
	emit: (usage) => console.log(JSON.stringify(usage)),
});
server.listen(config.port, config.host, () => console.log(JSON.stringify({ type: "up" })));
