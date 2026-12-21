import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { proxyLedger, spentOf } from "../../src/kernel/model-proxy.ts";
import {
	betasAllowed,
	checkBody,
	checkTarget,
	forwardedHeaders,
	hasToken,
	relayedHeaders,
} from "../../src/kernel/proxy/guard.ts";
import { meter } from "../../src/kernel/proxy/meter.ts";
import { costOf, PRICES } from "../../src/kernel/proxy/prices.ts";
import { secretScanner } from "../../src/kernel/proxy/scan.ts";
import { createProxy, type ProxyLine, type UsageLine } from "../../src/kernel/proxy/server.ts";

const KEY = "sk-ant-api03-the-real-key";
const TOKEN = "run-token-0123456789";
function price(model: string) {
	const found = PRICES.get(model);
	if (!found) throw new Error(`no price for ${model}`);
	return found;
}

/** The pinned Claude Code's body shape, cut down. */
const BODY = {
	model: "claude-sonnet-5-5",
	messages: [{ role: "user", content: [{ type: "text", text: "Say ok" }] }],
	system: [{ type: "text", text: "You are Claude Code." }],
	tools: [{ name: "Bash", input_schema: { type: "object" } }],
	metadata: { user_id: "x" },
	max_tokens: 128000,
	thinking: { type: "adaptive", display: "updates" },
	context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
	output_config: { effort: "medium" },
	stream: true,
};
const body = (part: Record<string, unknown> = {}) =>
	Buffer.from(JSON.stringify({ ...BODY, ...part }));

const sse = (events: unknown[]) =>
	events.map((e) => `event: x\ndata: ${JSON.stringify(e)}\n\n`).join("");
const START = {
	type: "message_start",
	message: {
		model: "claude-sonnet-5-5",
		usage: {
			input_tokens: 10,
			cache_creation_input_tokens: 5,
			cache_read_input_tokens: 3,
			cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 0 },
			output_tokens: 1,
		},
	},
};
const DELTA = {
	type: "message_delta",
	delta: { stop_reason: "end_turn" },
	usage: { output_tokens: 2 },
};
const STOP = { type: "message_stop" };

describe("checkTarget", () => {
	it("serves the model paths and the hello only", () => {
		expect(checkTarget("POST", "/v1/messages?beta=true")).toEqual({
			kind: "model",
			path: "/v1/messages",
			beta: true,
		});
		expect(checkTarget("POST", "/v1/messages/count_tokens")).toMatchObject({ beta: false });
		expect(checkTarget("HEAD", "/api/hello")).toEqual({ kind: "hello" });
	});

	it.each([
		["GET", "/v1/messages", 404],
		["POST", "/v1/models", 404],
		["POST", "/v1/messages?beta=true&x=1", 400],
		["POST", "http://evil.test/v1/messages", 400],
		["POST", "//evil.test/v1/messages", 400],
		["HEAD", "/api/hello?x=1", 404],
	])("refuses %s %s", (method, url, status) => {
		expect(checkTarget(method, url)).toMatchObject({ status });
	});
});

describe("hasToken", () => {
	it("takes the run token as a bearer or an API key", () => {
		expect(hasToken({ authorization: `Bearer ${TOKEN}` }, TOKEN)).toBe(true);
		expect(hasToken({ "x-api-key": TOKEN }, TOKEN)).toBe(true);
	});

	it("refuses none, another, or two that differ", () => {
		expect(hasToken({}, TOKEN)).toBe(false);
		expect(hasToken({ "x-api-key": "other" }, TOKEN)).toBe(false);
		expect(hasToken({ authorization: `Bearer ${TOKEN}`, "x-api-key": "other" }, TOKEN)).toBe(false);
	});
});

describe("headers", () => {
	it("allows the betas the pinned CLI sends, and no other", () => {
		const sent =
			"claude-code-20250219,interleaved-thinking-2025-05-14,context-management-2025-06-27,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,thinking-token-count-2026-05-13,effort-2025-11-24,thinking-display-updates-2026-08-18";
		expect(betasAllowed({ "anthropic-beta": sent })).toBe(true);
		expect(betasAllowed({ "anthropic-beta": `${sent},mcp-client-2025-04-04` })).toBe(false);
	});

	it("forwards no credential or cookie, and relays no hop-by-hop header", () => {
		const out = forwardedHeaders({
			authorization: "Bearer t",
			"x-api-key": "t",
			cookie: "c",
			"content-type": "application/json",
			"anthropic-version": "2023-06-01",
			"anthropic-beta": "claude-code-20250219",
			"anthropic-dangerous-direct-browser-access": "true",
			"anthropic-x": "1",
			"x-stainless-os": "Linux",
		});
		expect(out).toEqual({
			"content-type": "application/json",
			"anthropic-version": "2023-06-01",
			"anthropic-beta": "claude-code-20250219",
		});
		const back = relayedHeaders({
			connection: "x-drop",
			"x-drop": "1",
			"set-cookie": ["a"],
			"transfer-encoding": "chunked",
			"request-id": "r",
		});
		expect(back).toEqual({ "request-id": "r" });
	});
});

describe("checkBody", () => {
	it("passes what Claude Code sends, written again", () => {
		const checked = checkBody(
			"/v1/messages",
			Buffer.from(`{"model":"x","model":"claude-sonnet-5-5","max_tokens":1}`),
		);
		expect(checked).toMatchObject({ model: "claude-sonnet-5-5", maxTokens: 1 });
		expect(String((checked as { body: Buffer }).body)).toBe(
			`{"model":"claude-sonnet-5-5","max_tokens":1}`,
		);
		expect(checkBody("/v1/messages", body())).toMatchObject({ maxTokens: 128000 });
	});

	it.each([
		["a field that reaches out", { mcp_servers: [{ url: "https://evil.test" }] }],
		["a tool that runs at the provider", { tools: [{ type: "web_fetch_20250910", name: "f" }] }],
		[
			"a fetched source",
			{
				messages: [
					{ role: "user", content: [{ type: "image", source: { type: "url", url: "u" } }] },
				],
			},
		],
		["server-side compaction", { context_management: { edits: [{ type: "compact_20260112" }] } }],
		["another speed", { speed: "fast" }],
		["max_tokens above the model's", { max_tokens: 128001 }],
	])("refuses %s", (_, part) => {
		expect(checkBody("/v1/messages", body(part))).toMatchObject({ status: 400 });
	});

	it("skips the input of a tool call, which is the model's own data", () => {
		const call = { type: "tool_use", id: "t", name: "Bash", input: { source: { type: "url" } } };
		expect(
			checkBody("/v1/messages", body({ messages: [{ role: "assistant", content: [call] }] })),
		).not.toHaveProperty("status");
	});

	it("refuses a model with no price, and a body that is not JSON", () => {
		expect(checkBody("/v1/messages", body({ model: "claude-unknown" }))).toMatchObject({
			status: 404,
		});
		expect(checkBody("/v1/messages", Buffer.from("{"))).toMatchObject({ status: 400 });
	});
});

describe("meter", () => {
	const read = (text: string, type = "text/event-stream") => {
		const m = meter(type);
		const bytes = Buffer.from(text);
		// In pieces that split lines.
		for (let i = 0; i < bytes.length; i += 7) m.push(bytes.subarray(i, i + 7));
		return m.finish();
	};

	it("reads a stream's usage, priced as Claude Code prices it", () => {
		const reading = read(sse([START, DELTA, STOP]));
		expect(reading).toMatchObject({ model: "claude-sonnet-5-5", complete: true, started: true });
		expect(reading.usage).toEqual({
			input: 10,
			cacheWrite5m: 5,
			cacheWrite1h: 0,
			cacheRead: 3,
			output: 2,
		});
		// Claude Code's own total_cost_usd for these counts.
		expect(
			costOf(price("claude-sonnet-5-5"), reading.usage ?? expect.fail("no usage")) / 1e6,
		).toBeCloseTo(0.0000528, 10);
	});

	it("charges writes without a split at the 1-hour rate", () => {
		const usage = { input_tokens: 1, cache_creation_input_tokens: 9, output_tokens: 1 };
		const reading = read(sse([{ ...START, message: { ...START.message, usage } }, STOP]));
		expect(reading.usage).toMatchObject({ cacheWrite5m: 0, cacheWrite1h: 9 });
	});

	it("tells an unfinished stream, and an error before the message", () => {
		expect(read(sse([START, DELTA]))).toMatchObject({ complete: false });
		expect(read(sse([{ type: "error", error: { type: "overloaded_error" } }]))).toMatchObject({
			started: false,
			errored: true,
			usage: undefined,
		});
	});

	it("counts streamed delta bytes, unless a thinking block started", () => {
		const delta = { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } };
		expect(read(sse([START, delta])).streamed).toBe(Buffer.byteLength(JSON.stringify(delta)));
		const thinking = { type: "content_block_start", content_block: { type: "thinking" } };
		expect(read(sse([START, thinking, delta])).streamed).toBeUndefined();
	});

	it("reads a JSON message", () => {
		const message = {
			type: "message",
			model: "claude-sonnet-5-5",
			usage: { input_tokens: 4, output_tokens: 2 },
		};
		expect(read(JSON.stringify(message), "application/json").usage).toMatchObject({
			input: 4,
			output: 2,
		});
	});

	it("prices a long Haiku prompt at its long rates", () => {
		const haiku = price("claude-haiku-5-5");
		const usage = { input: 100_001, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 };
		expect(costOf(haiku, usage)).toBeCloseTo(100_001 * 0.5);
	});
});

it("finds a secret split across chunks, and passes everything else on", () => {
	const scanner = secretScanner("SECRET");
	const a = scanner.push(Buffer.from("abc SEC"));
	expect(a).toMatchObject({ hit: false });
	expect(scanner.push(Buffer.from("RET")).hit).toBe(true);
	const clean = secretScanner("SECRET");
	const out = [
		clean.push(Buffer.from("hello SE")).out,
		clean.push(Buffer.from("CRE")).out,
		clean.flush(),
	];
	expect(Buffer.concat(out).toString()).toBe("hello SECRE");
});

describe("the proxy", () => {
	const servers: http.Server[] = [];
	afterEach(() => {
		for (const s of servers.splice(0)) s.close();
	});

	async function listen(server: http.Server): Promise<string> {
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	}

	async function upstream(reply: (res: http.ServerResponse, req: http.IncomingMessage) => void) {
		const seen: Array<{ url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
		let inFlight = 0;
		let most = 0;
		const url = await listen(
			http.createServer((req, res) => {
				inFlight++;
				most = Math.max(most, inFlight);
				let text = "";
				req.on("data", (c) => {
					text += c;
				});
				req.on("end", () => {
					seen.push({ url: req.url ?? "", headers: req.headers, body: text });
					setTimeout(() => {
						inFlight--;
						reply(res, req);
					}, 20);
				});
			}),
		);
		return { url, seen, most: () => most };
	}

	const stream = (res: http.ServerResponse) => {
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(sse([START, DELTA, STOP]));
	};

	async function proxy(up: string, cap = 1_000_000) {
		const lines: UsageLine[] = [];
		const statuses: number[] = [];
		const all: ProxyLine[] = [];
		const emit = (l: ProxyLine) => {
			all.push(l);
			if (l.type === "usage") lines.push(l);
			if (l.type === "response") statuses.push(l.status);
		};
		const server = createProxy({ key: KEY, token: TOKEN, cap, upstream: new URL(up), emit });
		return { url: await listen(server), lines, statuses, all };
	}

	const call = (url: string, token = TOKEN, part: Record<string, unknown> = {}) =>
		fetch(`${url}/v1/messages?beta=true`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
				"anthropic-version": "2023-06-01",
			},
			body: body(part),
		});

	it("sends the key in place of the run token, and meters the answer", async () => {
		const up = await upstream(stream);
		const { url, lines, statuses } = await proxy(up.url);
		const res = await call(url);
		expect(res.status).toBe(200);
		expect(statuses).toEqual([200]);
		expect(await res.text()).toContain("message_stop");
		const [seen] = up.seen;
		expect(seen?.url).toBe("/v1/messages?beta=true");
		expect(seen?.headers["x-api-key"]).toBe(KEY);
		expect(seen?.headers.authorization).toBeUndefined();
		expect(seen?.headers["accept-encoding"]).toBe("identity");
		expect(lines).toEqual([
			expect.objectContaining({
				model: "claude-sonnet-5-5",
				estimated: false,
				cost: expect.closeTo(52.8, 6),
			}),
		]);
	});

	it("refuses a wrong token without going upstream", async () => {
		const up = await upstream(stream);
		const { url } = await proxy(up.url);
		const res = await call(url, "wrong");
		expect(res.status).toBe(401);
		expect(res.headers.get("x-should-retry")).toBe("false");
		expect(up.seen).toEqual([]);
	});

	it("sends one request at a time, and none once the cap is spent", async () => {
		const up = await upstream(stream);
		const { url, lines } = await proxy(up.url, 100);
		const [a, b] = await Promise.all([call(url), call(url)]);
		expect([a.status, b.status]).toEqual([200, 200]);
		expect(up.most()).toBe(1);
		expect(lines.at(-1)?.spent).toBeCloseTo(105.6, 6);
		const c = await call(url);
		expect(c.status).toBe(402);
		expect(up.seen).toHaveLength(2);
	});

	it("cuts off a response that holds the key, and still meters it", async () => {
		const up = await upstream((res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(sse([START, { type: "content_block_delta", delta: { text: KEY } }, DELTA, STOP]));
		});
		const { url, lines } = await proxy(up.url);
		const text = await call(url)
			.then((r) => r.text())
			.catch(() => "cut");
		expect(text).not.toContain(KEY);
		await vi.waitFor(() => expect(lines).toHaveLength(1));
	});

	it("charges the worst case when the response says nothing it cost", async () => {
		const up = await upstream((res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end("data: garbage\n\n");
		});
		const { url, lines } = await proxy(up.url);
		await (await call(url, TOKEN, { max_tokens: 1000 })).text();
		const worst = body({ max_tokens: 1000 }).length * 4 + 1000 * 10;
		expect(lines).toEqual([expect.objectContaining({ estimated: true, cost: worst })]);
	});

	it("charges nothing for an error the API sends before the message", async () => {
		const up = await upstream((res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(sse([{ type: "error", error: { type: "overloaded_error" } }]));
		});
		const { url, lines } = await proxy(up.url);
		await (await call(url)).text();
		expect(lines).toEqual([expect.objectContaining({ cost: 0 })]);
	});

	/** For requests fetch will not send. Resolves with the status, or "reset". */
	function raw(
		url: string,
		headers: Record<string, string>,
		write: (req: http.ClientRequest) => void,
	) {
		return new Promise<number | "reset">((resolve) => {
			const req = http.request(`${url}/v1/messages`, {
				method: "POST",
				headers: { authorization: `Bearer ${TOKEN}`, ...headers },
			});
			req.on("response", (res) => {
				res.resume();
				resolve(res.statusCode ?? 0);
			});
			req.on("error", () => resolve("reset"));
			write(req);
		});
	}

	const worstOf = (maxTokens: number) =>
		body({ max_tokens: maxTokens }).length * 4 + maxTokens * 10;

	it("cuts a stream cut upstream for the run too, and charges all of max_tokens as output", async () => {
		const up = await upstream((res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(sse([START]));
			setTimeout(() => res.socket?.destroy(), 20);
		});
		const { url, lines } = await proxy(up.url);
		const text = await call(url, TOKEN, { max_tokens: 1000 })
			.then((r) => r.text())
			.then(
				() => "ended",
				() => "cut",
			);
		expect(text).toBe("cut");
		await vi.waitFor(() => expect(lines).toHaveLength(1));
		expect(lines[0]).toMatchObject({ estimated: true, usage: { output: 1000, input: 10 } });
	});

	const TEXT = { type: "content_block_start", index: 0, content_block: { type: "text" } };
	const textDelta = (text: string) => ({
		type: "content_block_delta",
		index: 0,
		delta: { type: "text_delta", text },
	});
	const OVERLOADED = { type: "error", error: { type: "overloaded_error" } };

	it("charges a stream the API ends with an error for what it streamed, not max_tokens", async () => {
		const delta = textDelta("partial answer");
		const up = await upstream((res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(sse([START, TEXT, delta, OVERLOADED]));
		});
		const { url, lines } = await proxy(up.url);
		await call(url, TOKEN, { max_tokens: 100_000 })
			.then((r) => r.text())
			.catch(() => "cut");
		await vi.waitFor(() => expect(lines).toHaveLength(1));
		const streamed = Buffer.byteLength(JSON.stringify(delta));
		expect(lines[0]).toMatchObject({ estimated: true, usage: { output: streamed } });
	});

	it("charges max_tokens for an error-ended stream that was thinking", async () => {
		const thinking = { ...TEXT, content_block: { type: "thinking" } };
		const up = await upstream((res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.end(sse([START, thinking, textDelta("x"), OVERLOADED]));
		});
		const { url, lines } = await proxy(up.url);
		await call(url, TOKEN, { max_tokens: 1000 })
			.then((r) => r.text())
			.catch(() => "cut");
		await vi.waitFor(() => expect(lines).toHaveLength(1));
		expect(lines[0]).toMatchObject({ usage: { output: 1000 } });
	});

	it("reserves each metered request's worst cost before it goes upstream, then settles it once", async () => {
		let n = 0;
		const up = await upstream((res) => {
			n++;
			if (n === 1) return stream(res);
			res.writeHead(529, { "content-type": "application/json" });
			res.end('{"type":"error","error":{"type":"overloaded_error"}}');
		});
		const { url, all } = await proxy(up.url);
		await (await call(url, TOKEN, { max_tokens: 1000 })).text();
		await (await call(url, TOKEN, { max_tokens: 1000 })).text();
		const kinds = all.filter((l) => l.type !== "response").map((l) => l.type);
		expect(kinds).toEqual(["reserve", "usage", "reserve", "usage"]);
		expect(all[0]).toEqual({ type: "reserve", cost: worstOf(1000) });
		// An error status is not billed.
		expect(all.at(-1)).toMatchObject({ type: "usage", cost: 0, estimated: false });
	});

	it("charges the worst case for a request sent upstream with no answer", async () => {
		const up = await upstream((_, req) => req.socket.destroy());
		const { url, lines } = await proxy(up.url);
		const res = await call(url, TOKEN, { max_tokens: 1000 });
		expect(res.status).toBe(502);
		expect(lines).toEqual([expect.objectContaining({ estimated: true, cost: worstOf(1000) })]);
	});

	it.each([
		["a redirect", { location: "https://elsewhere.test/" }, 302],
		["an encoded body", { "content-encoding": "gzip" }, 200],
		["the key in a header", { "x-echo": KEY }, 200],
	])("answers %s with 502, charged at its worst", async (_, headers, status) => {
		const up = await upstream((res) => {
			res.writeHead(status, { "content-type": "text/event-stream", ...headers });
			res.end(sse([START, DELTA, STOP]));
		});
		const { url, lines } = await proxy(up.url);
		const res = await call(url, TOKEN, { max_tokens: 1000 });
		expect(res.status).toBe(502);
		expect(await res.text()).not.toContain(KEY);
		expect(lines).toEqual([expect.objectContaining({ estimated: true, cost: worstOf(1000) })]);
	});

	it("refuses an encoded or oversized body without going upstream", async () => {
		const up = await upstream(stream);
		const { url } = await proxy(up.url);
		const gzip = await raw(url, { "content-encoding": "gzip" }, (req) => req.end(body()));
		expect(gzip).toBe(400);
		const claimed = await raw(url, { "content-length": String(40 * 2 ** 20) }, (req) =>
			req.write("{"),
		);
		expect(claimed).toBe(413);
		const streamed = await raw(url, {}, (req) => {
			const mb = Buffer.alloc(2 ** 20, 32);
			for (let i = 0; i < 33; i++) req.write(mb);
			req.end();
		});
		expect([413, "reset"]).toContain(streamed);
		expect(up.seen).toEqual([]);
	});

	it("meters a response to its end when the run has gone", async () => {
		const up = await upstream((res) => {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(sse([START]));
			setTimeout(() => res.end(sse([DELTA, STOP])), 100);
		});
		const { url, lines } = await proxy(up.url);
		const gone = new AbortController();
		const res = await fetch(`${url}/v1/messages`, {
			method: "POST",
			headers: { authorization: `Bearer ${TOKEN}` },
			body: body(),
			signal: gone.signal,
		});
		expect(res.status).toBe(200);
		gone.abort();
		await vi.waitFor(() => expect(lines).toHaveLength(1));
		expect(lines[0]).toMatchObject({ estimated: false, usage: { output: 2 } });
	});
});

describe("spentOf", () => {
	const usage = (spent: number) =>
		({ type: "usage", model: "m", usage: null, cost: 0, estimated: false, spent }) as const;
	const reserve = (cost: number) => ({ type: "reserve", cost }) as const;

	it("is the last settled total while nothing is in flight", () => {
		expect(spentOf([])).toBe(0);
		expect(spentOf([reserve(50), usage(10), reserve(70), usage(25)])).toBe(25);
	});

	it("counts a request no usage line settled at its worst, as a dead proxy leaves it", () => {
		expect(spentOf([reserve(50), usage(10), reserve(70)])).toBe(80);
	});
});

describe("proxyLedger", () => {
	const usage = (spent: number) =>
		({ type: "usage", model: "m", usage: null, cost: 0, estimated: false, spent }) as const;
	const reserve = (cost: number) => ({ type: "reserve", cost }) as const;
	const response = (status: number) => ({ type: "response", status }) as const;

	it("counts a usage line before the listener hears of it, and keeps counting if it throws", () => {
		const seen: number[] = [];
		const ledger = proxyLedger((line) => {
			seen.push(spentOf(ledger.lines));
			expect(ledger.lines).toContain(line);
			throw new Error("listener broke");
		});
		ledger.onLine(reserve(500));
		ledger.onLine(usage(100));
		ledger.onLine(response(200));
		ledger.onLine(reserve(500));
		ledger.onLine(usage(250));
		expect(seen).toEqual([100, 250]);
		expect(spentOf(ledger.lines)).toBe(250);
		expect(ledger.statuses).toEqual([200]);
	});
});
