import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { connectTarget, createTunnel, type TunnelLine } from "../../src/kernel/proxy/tunnel.ts";

const ALLOW = "api.anthropic.com:443";

describe("connectTarget", () => {
	it.each<[string, boolean]>([
		["CONNECT api.anthropic.com:443 HTTP/1.1", true],
		["CONNECT api.anthropic.com:443 HTTP/1.0", true],
		["CONNECT api.anthropic.com:80 HTTP/1.1", false],
		["CONNECT evil.example:443 HTTP/1.1", false],
		["CONNECT api.anthropic.com.evil.example:443 HTTP/1.1", false],
		["CONNECT 160.79.104.10:443 HTTP/1.1", false],
		["CONNECT API.ANTHROPIC.COM:443 HTTP/1.1", false],
		["GET http://api.anthropic.com/v1/messages HTTP/1.1", false],
		["CONNECT  api.anthropic.com:443 HTTP/1.1", false],
		["CONNECT api.anthropic.com:443 HTTP/2", false],
		["CONNECT api.anthropic.com:443", false],
	])("%s → %s", (line, allowed) => {
		expect(connectTarget(`${line}\r\nHost: x`, ALLOW).allowed).toBe(allowed);
	});

	it("keeps no more than a short target", () => {
		expect(connectTarget(`CONNECT ${"a".repeat(5000)} HTTP/1.1`, ALLOW).target).toHaveLength(300);
	});
});

const closers: (() => void)[] = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

const listen = (server: net.Server) =>
	new Promise<number>((resolve) => {
		server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
		closers.push(() => server.close());
	});

/** An echo server stands in for the API; the tunnel's connect is pointed at it. */
async function tunnel() {
	const echo = net.createServer((socket) => socket.pipe(socket));
	const upstream = await listen(echo);
	const lines: TunnelLine[] = [];
	const dialed: string[] = [];
	const server = createTunnel({
		allow: ALLOW,
		emit: (line) => lines.push(line),
		connect: (port, host) => {
			dialed.push(`${host}:${port}`);
			return net.connect(upstream, "127.0.0.1");
		},
	});
	return { port: await listen(server), lines, dialed };
}

function exchange(port: number, head: string, then?: string): Promise<string> {
	return new Promise((resolve) => {
		const socket = net.connect(port, "127.0.0.1", () => socket.write(head));
		let text = "";
		socket.setEncoding("latin1");
		socket.on("data", (chunk: string) => {
			text += chunk;
			if (then !== undefined && text.endsWith("\r\n\r\n")) socket.write(then);
			if (then !== undefined && text.endsWith(then)) socket.end();
		});
		socket.on("close", () => resolve(text));
		socket.on("error", () => resolve(text));
	});
}

describe("createTunnel", () => {
	it("tunnels the allowed target both ways, and says so", async () => {
		const t = await tunnel();
		const text = await exchange(
			t.port,
			`CONNECT ${ALLOW} HTTP/1.1\r\nHost: ${ALLOW}\r\n\r\n`,
			"hello",
		);
		expect(text).toBe("HTTP/1.1 200 Connection Established\r\n\r\nhello");
		expect(t.dialed).toEqual([ALLOW]);
		expect(t.lines).toEqual([{ type: "connect", target: ALLOW, allowed: true }]);
	});

	it("passes on bytes sent with the request", async () => {
		const t = await tunnel();
		const text = await exchange(t.port, `CONNECT ${ALLOW} HTTP/1.1\r\n\r\nearly`, "late");
		expect(text).toContain("early");
	});

	it("refuses any other target or method, and dials nothing", async () => {
		const t = await tunnel();
		for (const head of [
			"CONNECT example.com:443 HTTP/1.1\r\n\r\n",
			"GET http://api.anthropic.com/ HTTP/1.1\r\n\r\n",
		]) {
			expect(await exchange(t.port, head)).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
		}
		expect(t.dialed).toEqual([]);
		expect(t.lines.map((line) => line.allowed)).toEqual([false, false]);
	});

	it("drops a request head that never ends", async () => {
		const t = await tunnel();
		expect(await exchange(t.port, "C".repeat(9000))).toBe("");
		expect(t.dialed).toEqual([]);
	});
});
