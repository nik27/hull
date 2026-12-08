// The proxy container's program. Its one line of stdin holds all it knows, the key included; its
// stdout carries `up` and then one usage line per metered request.
import { createInterface } from "node:readline";
import { createProxy } from "./server.ts";

export interface ProxyConfig {
	readonly key: string;
	readonly token: string;
	/** In micro-dollars. */
	readonly cap: number;
	readonly host: string;
	readonly port: number;
}

// The default would print the error, and what an error holds is not known.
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
