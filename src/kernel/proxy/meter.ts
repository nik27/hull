import type { Usage } from "./prices.ts";

/** What a response said about itself. */
export interface Reading {
	readonly model: string | undefined;
	readonly usage: Usage | undefined;
	/** The message reached its end. */
	readonly complete: boolean;
	/** The message started: an error before that is not billed. */
	readonly started: boolean;
	/** The stream reported an error. */
	readonly errored: boolean;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown) =>
	Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined;

/** The usage object of the API, or undefined when a count is missing or not a count. */
function usageOf(u: Json): Usage | undefined {
	const input = count(u.input_tokens);
	const output = count(u.output_tokens);
	const read = count(u.cache_read_input_tokens ?? 0);
	const written = count(u.cache_creation_input_tokens ?? 0);
	if (input === undefined || output === undefined || read === undefined || written === undefined) {
		return undefined;
	}
	const split = isObject(u.cache_creation) ? u.cache_creation : {};
	const w5m = count(split.ephemeral_5m_input_tokens ?? 0);
	const w1h = count(split.ephemeral_1h_input_tokens ?? 0);
	// Without a readable split, every write is charged at the dearer 1-hour rate.
	const known = w5m !== undefined && w1h !== undefined && w5m + w1h === written;
	return {
		input,
		cacheWrite5m: known ? w5m : 0,
		cacheWrite1h: known ? w1h : written,
		cacheRead: read,
		output,
	};
}

/** Later usage fields replace earlier ones, as `message_delta` carries running totals. */
function merge(into: Json, from: unknown): void {
	if (!isObject(from)) return;
	for (const [k, v] of Object.entries(from)) if (v !== null && v !== undefined) into[k] = v;
}

/** Reads the usage of a response as it passes. `push` takes its bytes, `finish` the verdict. */
export function meter(contentType: string | undefined) {
	const sse = /^text\/event-stream\b/i.test(contentType ?? "");
	const decoder = new TextDecoder();
	const usage: Json = {};
	let text = "";
	let size = 0;
	let model: string | undefined;
	let started = false;
	let complete = false;
	let broken = false;
	let errored = false;

	function event(data: string): void {
		let value: unknown;
		try {
			value = JSON.parse(data);
		} catch {
			broken = true;
			return;
		}
		if (!isObject(value)) return;
		if (value.type === "message_start" && isObject(value.message)) {
			started = true;
			if (typeof value.message.model === "string") model = value.message.model;
			merge(usage, value.message.usage);
		} else if (value.type === "message_delta") merge(usage, value.usage);
		else if (value.type === "message_stop") complete = true;
		else if (value.type === "error") errored = true;
	}

	return {
		push(chunk: Uint8Array): void {
			size += chunk.length;
			// A JSON body this large is not read; its usage counts as missing.
			if (!sse && size > 4 * 1024 * 1024) {
				broken = true;
				return;
			}
			text += decoder.decode(chunk, { stream: true });
			if (!sse) return;
			for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
				const line = text.slice(0, end).replace(/\r$/, "");
				text = text.slice(end + 1);
				if (line.startsWith("data:")) event(line.slice(5).trim());
			}
		},
		finish(): Reading {
			if (!sse && !broken) {
				try {
					const body: unknown = JSON.parse(text + decoder.decode());
					if (isObject(body) && body.type === "message") {
						started = complete = true;
						if (typeof body.model === "string") model = body.model;
						merge(usage, body.usage);
					}
				} catch {
					broken = true;
				}
			}
			const read = started && !broken ? usageOf(usage) : undefined;
			return { model, usage: read, complete: complete && !broken, started, errored };
		},
	};
}
