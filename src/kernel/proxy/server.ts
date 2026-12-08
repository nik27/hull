import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import {
	betasAllowed,
	checkBody,
	checkTarget,
	forwardedHeaders,
	hasToken,
	invalid,
	type Refusal,
	relayedHeaders,
	UNAUTHORIZED,
} from "./guard.ts";
import { meter } from "./meter.ts";
import { costOf, PRICES, type Usage, worstCost } from "./prices.ts";
import { secretScanner } from "./scan.ts";

/** The API's own limit on a request body. */
export const MAX_BODY_BYTES = 32 * 1024 * 1024;

/** One line per metered request, on the proxy's stdout. Costs in micro-dollars. */
export interface UsageLine {
	readonly type: "usage";
	readonly model: string;
	readonly usage: Usage | null;
	readonly cost: number;
	/** An upper bound, as the response did not say all it cost. */
	readonly estimated: boolean;
	readonly spent: number;
}

/** One line per response from upstream, metered or not. */
export interface ResponseLine {
	readonly type: "response";
	readonly path: string;
	readonly status: number;
}

export type ProxyLine = UsageLine | ResponseLine;

export interface ProxyOptions {
	/** The API key, sent upstream only. */
	readonly key: string;
	/** What the run sends instead of the key. */
	readonly token: string;
	/** In micro-dollars. No request starts once this much is spent. */
	readonly cap: number;
	/** An origin. The path never comes from the request. */
	readonly upstream: URL;
	readonly emit: (line: ProxyLine) => void;
	readonly timeouts?: Partial<typeof TIMEOUTS>;
}

const TIMEOUTS = {
	/** To receive a request body. */
	bodyMs: 120_000,
	/** Until upstream is connected, TLS included. */
	connectMs: 30_000,
	/** Until the response headers: just under the client's own 10 minutes. */
	headersMs: 570_000,
	/** Between two pieces of a response, either way. The API pings more often. */
	idleMs: 330_000,
};

const NO_RETRY = { "x-should-retry": "false" };
const SPENT: Refusal = { status: 402, type: "billing_error", message: "the run's budget is spent" };
const TOO_LARGE: Refusal = {
	status: 413,
	type: "request_too_large",
	message: "the body is over 32 MB",
};
const UPSTREAM: Refusal = {
	status: 502,
	type: "api_error",
	message: "the model provider could not be used",
};

function answer(res: ServerResponse, { status, type, message }: Refusal): void {
	if (res.headersSent) {
		res.destroy();
		return;
	}
	const text = JSON.stringify({ type: "error", error: { type, message } });
	const retry = status < 500 && status !== 408 ? NO_RETRY : {};
	res.writeHead(status, { "content-type": "application/json", connection: "close", ...retry });
	res.end(text);
}

function readBody(req: IncomingMessage, timeoutMs: number): Promise<Buffer | Refusal> {
	return new Promise((resolve) => {
		if (req.destroyed) {
			resolve(invalid("the client went away"));
			return;
		}
		const chunks: Buffer[] = [];
		let size = 0;
		const timer = setTimeout(() => done(invalid("the body took too long")), timeoutMs);
		function done(result: Buffer | Refusal) {
			clearTimeout(timer);
			req.removeAllListeners("data");
			resolve(result);
		}
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) done(TOO_LARGE);
			else chunks.push(chunk);
		});
		req.on("end", () => done(Buffer.concat(chunks)));
		req.on("error", () => done(invalid("the body was cut off")));
		req.on("close", () => done(invalid("the client went away")));
	});
}

/** A response, or why there is none, and whether the request may have reached upstream. */
type Sent = { response: IncomingMessage } | { error: true; sent: boolean };

function send(
	options: ProxyOptions,
	timeouts: typeof TIMEOUTS,
	path: string,
	headers: Record<string, string>,
	body: Buffer,
): Promise<Sent> {
	const { upstream, key } = options;
	return new Promise((resolve) => {
		const request = upstream.protocol === "https:" ? https.request : http.request;
		const req = request({
			protocol: upstream.protocol,
			hostname: upstream.hostname,
			port: upstream.port,
			method: "POST",
			path,
			// One connection per request: a reset of a reused one would look like a sent request.
			agent: false,
			headers: {
				...headers,
				"x-api-key": key,
				"accept-encoding": "identity",
				"content-length": body.length,
			},
		});
		let connected = false;
		let finished = false;
		const connect = setTimeout(() => req.destroy(), timeouts.connectMs);
		const first = setTimeout(() => req.destroy(), timeouts.headersMs);
		req.on("socket", (socket) => {
			socket.once(upstream.protocol === "https:" ? "secureConnect" : "connect", () => {
				connected = true;
				clearTimeout(connect);
			});
		});
		req.on("finish", () => {
			finished = true;
		});
		req.on("response", (response) => {
			clearTimeout(connect);
			clearTimeout(first);
			resolve({ response });
		});
		req.on("close", () => {
			clearTimeout(connect);
			clearTimeout(first);
			resolve({ error: true, sent: connected && finished });
		});
		req.on("error", () => {});
		req.end(body);
	});
}

/**
 * A run's model proxy. It serves one request at a time, so a run spends at most one request past
 * its cap, and meters each response to its end, whether or not the run still reads it.
 */
export function createProxy(options: ProxyOptions): http.Server {
	const timeouts = { ...TIMEOUTS, ...options.timeouts };
	let spent = 0;
	let queue: Promise<void> = Promise.resolve();

	function settle(model: string, usage: Usage | null, cost: number, estimated: boolean): void {
		spent += cost;
		options.emit({ type: "usage", model, usage, cost, estimated, spent });
	}

	async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
		const target = checkTarget(req.method, req.url);
		if ("status" in target) return answer(res, target);
		if (target.kind === "hello") {
			res.writeHead(200).end();
			return;
		}
		if (!hasToken(req.headers, options.token)) return answer(res, UNAUTHORIZED);
		if ((req.headers["content-encoding"] ?? "identity") !== "identity") {
			return answer(res, invalid("the body must not be encoded"));
		}
		if (!betasAllowed(req.headers))
			return answer(res, invalid("a beta of the request is not allowed here"));
		if (Number(req.headers["content-length"] ?? 0) > MAX_BODY_BYTES) return answer(res, TOO_LARGE);
		if (spent >= options.cap) return answer(res, SPENT);

		const raw = await readBody(req, timeouts.bodyMs);
		if (!Buffer.isBuffer(raw)) return answer(res, raw);
		const checked = checkBody(target.path, raw);
		if ("status" in checked) return answer(res, checked);

		const metered = target.path === "/v1/messages";
		const worst = () => worstCost(checked.price, checked.body.length, checked.maxTokens);
		const path = target.path + (target.beta ? "?beta=true" : "");
		const sent = await send(options, timeouts, path, forwardedHeaders(req.headers), checked.body);
		if ("error" in sent) {
			if (metered && sent.sent) settle(checked.model, null, worst(), true);
			return answer(res, UPSTREAM);
		}
		const { response } = sent;
		const status = response.statusCode ?? 502;
		options.emit({ type: "response", path: target.path, status });
		const ok = status >= 200 && status < 300;
		const encoded = (response.headers["content-encoding"] ?? "identity") !== "identity";
		const leaked = JSON.stringify(response.headers).includes(options.key);
		if ((status >= 300 && status < 400) || encoded || leaked) {
			// None of these can be metered or scanned.
			response.destroy();
			if (metered) settle(checked.model, null, worst(), true);
			return answer(res, UPSTREAM);
		}

		const reading = meter(response.headers["content-type"]);
		const scanner = secretScanner(options.key);
		let passing = true;
		res.writeHead(status, {
			...relayedHeaders(response.headers),
			...(status === 401 ? NO_RETRY : {}),
		});
		let idle: NodeJS.Timeout | undefined;
		const awaitUpstream = () => {
			clearTimeout(idle);
			idle = setTimeout(() => response.destroy(), timeouts.idleMs);
		};
		awaitUpstream();
		try {
			for await (const chunk of response as AsyncIterable<Buffer>) {
				clearTimeout(idle);
				if (metered && ok) reading.push(chunk);
				if (passing && !res.destroyed) {
					const { out, hit } = scanner.push(chunk);
					if (hit) {
						passing = false;
						res.destroy();
					} else if (out.length > 0 && !res.write(out)) {
						// A run that stops reading is cut off; the response is still read and metered.
						const stalled = setTimeout(() => res.destroy(), timeouts.idleMs);
						await new Promise((resolve) => {
							res.once("drain", resolve);
							res.once("close", resolve);
						});
						clearTimeout(stalled);
					}
				}
				awaitUpstream();
			}
		} catch {
			// Cut off: what was read of it decides the charge.
		} finally {
			clearTimeout(idle);
		}
		// A response cut off upstream must not reach the run as one that ended.
		if (!response.complete) res.destroy();
		else if (passing && !res.destroyed) res.end(scanner.flush());
		if (!metered || !ok) return;
		const read = reading.finish();
		const price = PRICES.get(read.model ?? checked.model);
		if (read.errored && !read.started) settle(checked.model, null, 0, true);
		else if (read.usage && price) {
			const output = read.complete
				? read.usage.output
				: Math.max(read.usage.output, checked.maxTokens);
			const usage = { ...read.usage, output };
			settle(read.model ?? checked.model, usage, costOf(price, usage), !read.complete);
		} else settle(checked.model, read.usage ?? null, worst(), true);
	}

	return http.createServer({ requestTimeout: 0, headersTimeout: 30_000 }, (req, res) => {
		res.on("error", () => {});
		const turn = queue.then(() =>
			serve(req, res).catch(() =>
				answer(res, { status: 500, type: "api_error", message: "the proxy failed" }),
			),
		);
		queue = turn;
	});
}
