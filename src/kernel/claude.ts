import type { Json } from "./proxy/guard.ts";
import { count } from "./proxy/meter.ts";

/** No subagents, skills or web access. */
export const AGENT_TOOLS = ["Bash", "Edit", "Read", "Write"] as const;
/** The reviewer may run commands, but nothing it changes is kept. */
export const REVIEW_TOOLS = ["Bash", "Read"] as const;
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

/** Turns per agent call. The flag is hidden from 2.1.331's help, not gone. */
export const MAX_TURNS = 200;

/**
 * The metering proxy with a run token, or (subscription mode) a CONNECT tunnel with the person's
 * own token.
 */
export type ModelAccess =
	| { readonly kind: "proxy"; readonly baseUrl: string; readonly token: string }
	| { readonly kind: "tunnel"; readonly proxyUrl: string; readonly oauthToken: string };

export interface Invocation {
	readonly command: readonly string[];
	readonly env: Readonly<Record<string, string>>;
	readonly stdin: string;
}

/**
 * No settings, hooks, MCP servers or memory files load from the workspace. It asks no permission:
 * the container is the boundary.
 */
export function claudeInvocation(options: {
	readonly prompt: string;
	readonly model: string;
	readonly effort?: Effort;
	readonly tools: readonly string[];
	readonly access: ModelAccess;
}): Invocation {
	const { prompt, model, effort, tools } = options;
	if (prompt.trim() === "") throw new Error("the prompt is blank");
	// Nothing in the argv may read as another flag.
	if (!/^claude-[a-z0-9-]+$/.test(model)) throw new Error("the model must be a Claude model id");
	if (effort !== undefined && !EFFORTS.includes(effort)) throw new Error("the effort is unknown");
	if (tools.some((tool) => !/^[A-Z][A-Za-z]+$/.test(tool))) throw new Error("a tool name is bad");
	const command = ["claude", "-p", "--output-format", "stream-json", "--verbose"];
	command.push("--permission-mode", "bypassPermissions");
	command.push("--setting-sources", "", "--strict-mcp-config");
	command.push("--tools", tools.join(","), "--no-session-persistence", "--model", model);
	command.push("--max-turns", String(MAX_TURNS));
	if (effort !== undefined) command.push("--effort", effort);
	const { access } = options;
	const auth =
		access.kind === "proxy"
			? { ANTHROPIC_BASE_URL: access.baseUrl, ANTHROPIC_AUTH_TOKEN: access.token }
			: { HTTPS_PROXY: access.proxyUrl, CLAUDE_CODE_OAUTH_TOKEN: access.oauthToken };
	return {
		command,
		env: {
			...auth,
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			// A background command would keep the process open after its result.
			CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
		},
		stdin: prompt,
	};
}

export interface StreamReport {
	/** `ok` only for a clean success; `missing` when no result came; `turn_cap` at `--max-turns`. */
	readonly result: "ok" | "turn_cap" | "error" | "missing";
	readonly text: string;
	readonly turns?: number;
	/** Claude Code's estimate, in dollars. The proxy's meter is what counts. */
	readonly costUsd?: number;
	readonly apiStatus?: number;
}

/** Longer lines are dropped as garbled. */
export const MAX_LINE = 16 * 1024 * 1024;
const MAX_TEXT = 16 * 1024;

/**
 * Sticky verdict: nothing later overrules an error result or a garbled line. `subtype` says
 * `success` for failures too.
 */
export function streamReader() {
	const decoder = new TextDecoder();
	let pending = "";
	let succeeded = false;
	let turnCap = false;
	let failed = false;
	let garbled = false;
	let report: Omit<StreamReport, "result"> = { text: "" };

	function read(line: string): void {
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			garbled = true;
			return;
		}
		const e = event as Json;
		if (typeof e !== "object" || e === null || typeof e.type !== "string") {
			garbled = true;
			return;
		}
		// The first error's details stay.
		if (e.type !== "result" || failed) return;
		if (e.is_error === false && e.terminal_reason === "completed") succeeded = true;
		else if (e.subtype === "error_max_turns" && e.terminal_reason === "max_turns") turnCap = true;
		else failed = true;
		const turns = count(e.num_turns);
		const status = count(e.api_error_status);
		const cost =
			typeof e.total_cost_usd === "number" &&
			Number.isFinite(e.total_cost_usd) &&
			e.total_cost_usd >= 0
				? e.total_cost_usd
				: undefined;
		report = {
			text: typeof e.result === "string" ? e.result.slice(0, MAX_TEXT) : "",
			...(turns !== undefined && { turns }),
			...(cost !== undefined && { costUsd: cost }),
			...(status !== undefined && { apiStatus: status }),
		};
	}

	return {
		push(chunk: Uint8Array): void {
			const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) if (line.trim() !== "") read(line);
			if (pending.length > MAX_LINE) {
				garbled = true;
				pending = "";
			}
		},
		finish(): StreamReport {
			if ((pending + decoder.decode()).trim() !== "") garbled = true;
			const result = failed
				? "error"
				: garbled
					? "missing"
					: turnCap
						? "turn_cap"
						: succeeded
							? "ok"
							: "missing";
			return { result, ...report };
		},
	};
}
