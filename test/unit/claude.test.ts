import { describe, expect, it } from "vitest";
import { AGENT_TOOLS, claudeInvocation, streamReader } from "../../src/kernel/claude.ts";

const base = {
	prompt: "Fix the test",
	model: "claude-sonnet-5-5",
	tools: AGENT_TOOLS,
	access: { kind: "proxy", baseUrl: "http://10.232.0.2:8787", token: "hull-run-token" },
} as const;

describe("claudeInvocation", () => {
	it("runs print mode with no permission prompts and nothing from the workspace", () => {
		const { command, stdin } = claudeInvocation({ ...base, effort: "high" });
		expect(command).toEqual([
			"claude",
			"-p",
			"--output-format",
			"stream-json",
			"--verbose",
			"--permission-mode",
			"bypassPermissions",
			"--setting-sources",
			"",
			"--strict-mcp-config",
			"--tools",
			"Bash,Edit,Read,Write",
			"--no-session-persistence",
			"--model",
			"claude-sonnet-5-5",
			"--max-turns",
			"200",
			"--effort",
			"high",
		]);
		expect(stdin).toBe("Fix the test");
	});

	it("gives the proxy's address and the run token, never a key", () => {
		const { env } = claudeInvocation(base);
		expect(env).toEqual({
			ANTHROPIC_BASE_URL: "http://10.232.0.2:8787",
			ANTHROPIC_AUTH_TOKEN: "hull-run-token",
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
		});
	});

	it("gives a subscription run the tunnel and the person's token, and no proxy address", () => {
		const access = {
			kind: "tunnel",
			proxyUrl: "http://10.232.0.2:8787",
			oauthToken: "sk-ant-oat-x",
		} as const;
		const { env } = claudeInvocation({ ...base, access });
		expect(env).toEqual({
			HTTPS_PROXY: "http://10.232.0.2:8787",
			CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-x",
			CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
		});
	});

	it.each([
		["a model that reads as a flag", { model: "--dangerously-skip-permissions" }],
		["an unknown effort", { effort: "huge" }],
		["a tool list that adds a flag", { tools: ["Bash --x"] }],
		["a blank prompt", { prompt: "  " }],
	])("refuses %s", (_, part) => {
		expect(() => claudeInvocation({ ...base, ...part } as typeof base)).toThrow();
	});
});

/** Lines as the pinned 2.1.331 writes them, cut down. */
const INIT = { type: "system", subtype: "init", tools: ["Bash"], model: "claude-sonnet-5-5" };
const ASSISTANT = { type: "assistant", message: { content: [{ type: "text", text: "ok" }] } };
const SUCCESS = {
	type: "result",
	subtype: "success",
	is_error: false,
	terminal_reason: "completed",
	num_turns: 1,
	result: "ok",
	total_cost_usd: 0.0000528,
	api_error_status: null,
};
const AUTH_ERROR = {
	...SUCCESS,
	is_error: true,
	terminal_reason: "api_error",
	result: "Not logged in · Please run /login",
	api_error_status: 401,
};

function read(...lines: unknown[]) {
	const reader = streamReader();
	const text = `${lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n")}\n`;
	const bytes = Buffer.from(text);
	for (let i = 0; i < bytes.length; i += 13) reader.push(bytes.subarray(i, i + 13));
	return reader.finish();
}

describe("streamReader", () => {
	it("reads a completed success", () => {
		expect(read(INIT, ASSISTANT, SUCCESS)).toEqual({
			result: "ok",
			text: "ok",
			turns: 1,
			costUsd: 0.0000528,
		});
	});

	it("drops a cost that is not a finite amount, which would leave the record unreadable", () => {
		const huge = `${JSON.stringify(SUCCESS).replace("0.0000528", "1e999")}`;
		expect(read(INIT, huge)).toEqual({ result: "ok", text: "ok", turns: 1 });
		expect(read(INIT, { ...SUCCESS, total_cost_usd: -1 })).not.toHaveProperty("costUsd");
	});

	it("reads an API error with its status", () => {
		expect(read(INIT, AUTH_ERROR)).toMatchObject({ result: "error", apiStatus: 401 });
	});

	it("keeps an error or a garbled line, whatever comes after", () => {
		expect(read(AUTH_ERROR, SUCCESS)).toMatchObject({
			result: "error",
			apiStatus: 401,
			text: AUTH_ERROR.result,
		});
		expect(read(INIT, "not json", SUCCESS).result).toBe("missing");
		expect(read(INIT, SUCCESS, "[1]").result).toBe("missing");
	});

	it("reads a stop at --max-turns as the turn cap, not a failure", () => {
		const capped = {
			...SUCCESS,
			subtype: "error_max_turns",
			is_error: true,
			terminal_reason: "max_turns",
			num_turns: 201,
			result: "Reached maximum number of turns (200)",
		};
		expect(read(INIT, ASSISTANT, capped)).toMatchObject({ result: "turn_cap", turns: 201 });
		// Only both fields together: another error that names max_turns stays an error.
		expect(read(INIT, { ...capped, subtype: "error_during_execution" }).result).toBe("error");
		expect(read(INIT, capped, "garbled").result).toBe("missing");
	});

	it("says missing when no result came", () => {
		expect(read(INIT, ASSISTANT).result).toBe("missing");
		const reader = streamReader();
		reader.push(Buffer.from(JSON.stringify(SUCCESS)));
		expect(reader.finish().result).toBe("missing");
	});
});
