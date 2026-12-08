import { timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { type ModelPrice, PRICES } from "./prices.ts";

export interface Refusal {
	readonly status: number;
	readonly type: string;
	readonly message: string;
}

const refusal = (status: number, type: string, message: string): Refusal => ({
	status,
	type,
	message,
});
export const invalid = (message: string) => refusal(400, "invalid_request_error", message);
export const UNAUTHORIZED = refusal(401, "authentication_error", "the run token is not valid");
export const NOT_FOUND = refusal(404, "not_found_error", "not found");

export type Target =
	| { readonly kind: "hello" }
	| { readonly kind: "model"; readonly path: ModelPath; readonly beta: boolean };

const MODEL_PATHS = ["/v1/messages", "/v1/messages/count_tokens"] as const;
export type ModelPath = (typeof MODEL_PATHS)[number];

/** What the request may do, from its method and target alone. */
export function checkTarget(method: string | undefined, url: string | undefined): Target | Refusal {
	const match = /^(\/[^?#]*)(?:\?(.*))?$/.exec(url ?? "");
	// An absolute or scheme-relative target names another host.
	if (!match || match[1]?.startsWith("//")) return invalid("bad request target");
	const [, path, query] = match;
	if (method === "HEAD" && path === "/api/hello" && query === undefined) return { kind: "hello" };
	const known = MODEL_PATHS.find((p) => p === path);
	if (method !== "POST" || !known) return NOT_FOUND;
	if (query !== undefined && query !== "beta=true") return invalid("bad query");
	return { kind: "model", path: known, beta: query !== undefined };
}

/** True when the request carries `token`, as a bearer or an API key, and no other. */
export function hasToken(headers: IncomingHttpHeaders, token: string): boolean {
	const bearer = /^Bearer +(\S+) *$/i.exec(headers.authorization ?? "")?.[1];
	const key = headers["x-api-key"];
	const given = [bearer, Array.isArray(key) ? key.join(",") : key].filter((v) => v !== undefined);
	const want = Buffer.from(token);
	const same = (v: string) => {
		const got = Buffer.from(v);
		return got.length === want.length && timingSafeEqual(got, want);
	};
	return given.length > 0 && given.every(same);
}

/**
 * The betas the pinned Claude Code sends. Others could add tools that run at the provider, or bill
 * in ways the meter does not know.
 */
export const BETAS: ReadonlySet<string> = new Set([
	"claude-code-20250219",
	"interleaved-thinking-2025-05-14",
	"context-management-2025-06-27",
	"per-turn-control-2026-07-01",
	"mid-conversation-tool-changes-2026-07-01",
	"thinking-token-count-2026-05-13",
	"effort-2025-11-24",
	"thinking-display-updates-2026-08-18",
	"token-counting-2024-11-01",
]);

export function betasAllowed(headers: IncomingHttpHeaders): boolean {
	const all = [headers["anthropic-beta"] ?? []].flat().flatMap((v) => v.split(","));
	return all.map((b) => b.trim().toLowerCase()).every((b) => b === "" || BETAS.has(b));
}

const FORWARDED = new Set(["content-type", "accept", "user-agent"]);

/** The request headers that go upstream: never a credential or a cookie. */
export function forwardedHeaders(headers: IncomingHttpHeaders): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (value === undefined || !(name.startsWith("anthropic-") || FORWARDED.has(name))) continue;
		out[name] = Array.isArray(value) ? value.join(", ") : value;
	}
	return out;
}

const HOP_BY_HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"set-cookie",
]);

/** The response headers that go back to the run. */
export function relayedHeaders(headers: IncomingHttpHeaders): Record<string, string | string[]> {
	const named = [headers.connection ?? []].flat().flatMap((v) => v.split(","));
	const dropped = new Set(named.map((n) => n.trim().toLowerCase()));
	const out: Record<string, string | string[]> = {};
	for (const [name, value] of Object.entries(headers)) {
		if (value !== undefined && !HOP_BY_HOP.has(name) && !dropped.has(name)) out[name] = value;
	}
	return out;
}

/** Top-level fields the pinned Claude Code sends, and a few as harmless. Any other could reach past the model. */
const FIELDS = new Set([
	"model",
	"messages",
	"system",
	"tools",
	"metadata",
	"max_tokens",
	"thinking",
	"context_management",
	"output_config",
	"stream",
	"tool_choice",
	"temperature",
	"stop_sequences",
	"speed",
]);

/** Tools that run in the client. Every other typed tool runs at the provider and can reach out. */
const CLIENT_TOOL = /^(bash|text_editor|memory)_\d{8}$|^tool_search_tool_(regex|bm25)(_\d{8})?$/;
/** Sources whose content is in the request itself. */
const INLINE = new Set(["base64", "text", "content"]);
/** Blocks whose `input` is the model's own data. */
const CALLS = new Set(["tool_use", "server_tool_use", "mcp_tool_use"]);

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const isSet = (v: unknown) => v !== undefined && v !== null;

class Refused extends Error {}

function checkTool(tool: unknown): void {
	if (!isObject(tool)) throw new Refused("every tool must be an object");
	if (!isSet(tool.type) || tool.type === "custom") return;
	if (typeof tool.type === "string" && CLIENT_TOOL.test(tool.type)) return;
	throw new Refused("only tools that run in the client are allowed here");
}

/** Every block under `value`, but the inputs of tool calls. */
function checkBlocks(value: unknown): void {
	if (Array.isArray(value)) {
		for (const item of value) checkBlocks(item);
		return;
	}
	if (!isObject(value)) return;
	if (value.type === "tool_addition") {
		const tool = isObject(value.tool) ? value.tool : {};
		if (tool.type === "tool_definition") checkTool(tool.definition);
		else if (tool.type !== "tool_reference") throw new Refused("this tool_addition is not allowed");
	}
	if (isObject(value.source) && !INLINE.has(String(value.source.type))) {
		throw new Refused("content must be inline: url and file sources are not allowed here");
	}
	for (const [key, child] of Object.entries(value)) {
		if (!(key === "input" && CALLS.has(String(value.type)))) checkBlocks(child);
	}
}

export interface Checked {
	/** What goes upstream: the parsed body, written again, so the API reads what was checked. */
	readonly body: Buffer;
	readonly model: string;
	readonly price: ModelPrice;
	readonly maxTokens: number;
}

/** Decides from the body alone whether a request may be sent. */
export function checkBody(path: ModelPath, raw: Buffer): Checked | Refusal {
	try {
		let request: unknown;
		try {
			request = JSON.parse(raw.toString("utf8"));
		} catch {
			throw new Refused("the body is not JSON");
		}
		if (!isObject(request)) throw new Refused("the body must be a JSON object");
		for (const [field, value] of Object.entries(request)) {
			if (isSet(value) && !FIELDS.has(field))
				throw new Refused(`the field ${field} is not allowed here`);
		}
		if (isSet(request.speed) && request.speed !== "standard")
			throw new Refused("speed is not allowed here");
		const edits = isObject(request.context_management) ? request.context_management.edits : [];
		for (const edit of Array.isArray(edits) ? edits : []) {
			if (isObject(edit) && String(edit.type).startsWith("compact")) {
				throw new Refused("server-side compaction is not allowed here");
			}
		}
		if (isSet(request.tools)) {
			if (!Array.isArray(request.tools)) throw new Refused("tools must be an array");
			for (const tool of request.tools) checkTool(tool);
		}
		checkBlocks(request.system);
		checkBlocks(request.messages);
		if (typeof request.model !== "string") throw new Refused("model must be a string");
		const price = PRICES.get(request.model);
		if (!price)
			return refusal(404, "not_found_error", "this model has no price here, so it cannot be used");
		let maxTokens = 0;
		if (path === "/v1/messages") {
			const m = request.max_tokens;
			if (!Number.isSafeInteger(m) || (m as number) < 0)
				throw new Refused("max_tokens must be a count");
			if ((m as number) > price.maxOutput)
				throw new Refused("max_tokens is above the model's limit");
			maxTokens = m as number;
		}
		return { body: Buffer.from(JSON.stringify(request)), model: request.model, price, maxTokens };
	} catch (error) {
		if (error instanceof Refused) return invalid(error.message);
		throw error;
	}
}
