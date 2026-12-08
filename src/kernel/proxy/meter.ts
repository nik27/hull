import { isObject, type Json } from "./guard.ts";
import type { Usage } from "./prices.ts";

export interface Reading {
	readonly model: string | undefined;
	readonly usage: Usage | undefined;
	readonly complete: boolean;
	/** An error before the start is not billed. */
	readonly started: boolean;
	readonly errored: boolean;
	/**
	 * Bytes of content deltas: an upper bound on the output tokens sent. `undefined` once a thinking
	 * block started, as thinking is billed in full and streamed summarized.
	 */
	readonly streamed: number | undefined;
}

/** A non-negative integer, or `undefined`. */
export const count = (v: unknown) =>
	Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined;

/** `undefined` when any count is missing or invalid. */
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

/** `push` takes response bytes as they pass, `finish` gives the verdict. */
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
	let streamed = 0;
	let thinking = false;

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
		else if (value.type === "content_block_delta") streamed += Buffer.byteLength(data);
		else if (value.type === "content_block_start" && isObject(value.content_block)) {
			const { type } = value.content_block;
			if (type === "thinking" || type === "redacted_thinking") thinking = true;
		} else if (value.type === "message_stop") complete = true;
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
			return {
				model,
				usage: read,
				complete: complete && !broken,
				started,
				errored,
				streamed: thinking || broken ? undefined : streamed,
			};
		},
	};
}
