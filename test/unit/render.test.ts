import { describe, expect, it } from "vitest";
import { renderEvent, renderList, renderRun } from "../../src/cli/render.ts";
import type { CallRecord, RunRecord } from "../../src/kernel/store.ts";
import { safeText } from "../../src/kernel/text.ts";
import { record } from "./support/record.ts";

const UNSAFE = /(?![\t\n])\p{Cc}|\u202e/u;

/** Moves the cursor, retitles the window, plants a link and reverses the line. */
const HOSTILE =
	"a\x1b[2J\x1b[1;1Hb\x1b]0;title\x07c\x1b]8;;https://x\x1b\\d\x1bP1$r\x1b\\e\u202ef\r\x9b31mg\x1b";

describe("safeText", () => {
	it("leaves no escape, control or direction character", () => {
		expect(safeText(HOSTILE)).toBe("abcdef31mg");
		expect(safeText("x\x1b]52;c;aGk=\x07y")).toBe("xy");
		// Unterminated: only the introducer goes, so nothing after it is hidden.
		expect(safeText("x\x1b]0;hidden?")).toBe("x0;hidden?");
		expect(safeText("x\x1bPq rest\x1b_and")).toBe("xq restand");
		expect(safeText("tab\tand\nline")).toBe("tab\tand\nline");
	});
});

const ended: RunRecord = record({
	state: "ended",
	outcome: "needs_you",
	reason: "verify_red",
	task: `fix it${HOSTILE}\noutcome   delivered`,
	base: "0123456789abcdef0123",
	branch: "hull/20261208-101500-ab12",
	commit: "f".repeat(40),
	spent: 1_234_567,
	tokens: { input: 10, output: 20, cacheRead: 3000, cacheWrite: 400 },
	report: { status: "partial", summary: `did some${HOSTILE}`, assumptions: ["node 26\x1b[31m"] },
	changed: ["math.js", "a\x1b[2Jb.js"],
	changedMore: 3,
	failed: {
		step: "verify",
		command: "node --test",
		code: 1,
		timedOut: false,
		stdoutTail: Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n"),
		stderrTail: `boom${HOSTILE}`,
	},
});

describe("renderRun", () => {
	const text = renderRun(ended);

	it("shows the outcome, the spend with cache, the report, the paths and the failure", () => {
		expect(text).toContain("outcome   needs_you: verify_red\n");
		expect(text).toContain("repo      /r at HEAD (0123456789ab)\n");
		expect(text).toContain("branch    hull/20261208-101500-ab12 (unverified)\n");
		expect(text).toContain(
			"spend     $1.23 of $5.00 · tokens in 10, out 20, cache read 3000, cache write 400\n",
		);
		expect(text).toContain("report    partial\n    │ did someabcdef31mg\n");
		expect(text).toContain("assumes\n    │ node 26\n");
		expect(text).toContain("changed   2 paths and 3 more\n    math.js\n    ab.js\n");
		expect(text).toContain("verify    exited 1:\n    │ node --test\n");
		expect(text).toContain("    │ [10 lines before]\n    │ line 10\n");
		expect(text).toContain("    │ line 49\nstderr\n    │ boomabcdef31mg\n");
	});

	it("prints nothing a terminal would act on, and sets agent text apart", () => {
		expect(text).not.toMatch(UNSAFE);
		expect(text).toContain("    │ outcome   delivered\n");
		expect(text.match(/^outcome/gm)).toHaveLength(1);
	});

	it("shows the review's findings, blocking first, set apart", () => {
		const reviewed = renderRun({
			...ended,
			review: {
				commit: "0123456789abcdef",
				findings: [
					{
						severity: "blocking",
						title: `off by one${HOSTILE}`,
						detail: "loop",
						path: "a.ts",
						line: 3,
					},
					{ severity: "non_blocking", title: "naming", detail: "n" },
				],
			},
		});
		expect(reviewed).toContain("review    2 findings, 1 blocking, on 0123456789ab\n");
		expect(reviewed).toContain("  blocking a.ts:3\n    │ off by oneabcdef31mg\n    │ loop\n");
		expect(reviewed).toContain("  note\n    │ naming\n    │ n\n");
		expect(reviewed).not.toMatch(UNSAFE);
	});

	it("shows the pull request, or why it failed", () => {
		const at = "2026-12-08T11:00:00.000Z";
		const url = "https://github.com/o/r/pull/7";
		const opened = renderRun({ ...ended, delivery: { to: "github", at, url, draft: true } });
		expect(opened).toContain(`pr        ${url} (draft)\n`);
		const failed = renderRun({ ...ended, delivery: { to: "github", at, error: `no${HOSTILE}` } });
		expect(failed).toContain(
			"pr        failed; hull deliver 20261208-101500-ab12 tries again\n    │ noabcdef31mg\n",
		);
		expect(failed).not.toMatch(UNSAFE);
		const both = renderRun({ ...ended, delivery: { to: "github", at, url, error: "503" } });
		expect(both).toContain(`pr        ${url}\n          failed; hull deliver`);
	});

	it("shows a named pipeline and the context's size, not its text", () => {
		const text = renderRun({ ...ended, pipeline: `bugfix${HOSTILE}`, context: "é issue" });
		expect(text).toContain("context   8 bytes, quoted to the agent\n");
		expect(text).toContain("pipeline  bugfixabcdef31mg\n");
		expect(text).not.toContain("é issue");
		expect(text).not.toMatch(UNSAFE);
		expect(renderRun(ended)).not.toMatch(/^(pipeline|context) /m);
	});

	it("shows one line per call, and nothing for a record from before calls were kept", () => {
		const tokens = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
		const at = "2026-12-08T10:00:00.000Z";
		const calls: CallRecord[] = [
			{
				n: 1,
				kind: "agent",
				attempt: 1,
				model: "claude-sonnet-5-5",
				effort: "high",
				startedAt: at,
				endedAt: "2026-12-08T10:01:31.200Z",
				spent: 240_000,
				tokens,
				infraRetries: 2,
				turns: 31,
				ended: "commit",
			},
			{
				n: 2,
				kind: "review",
				attempt: 1,
				model: `m${HOSTILE}`,
				startedAt: at,
				endedAt: "2026-12-08T10:00:13.000Z",
				spent: 30_000,
				tokens,
				infraRetries: 0,
				ended: "findings",
				findings: 3,
				blocking: 1,
			},
		];
		const text = renderRun({ ...ended, calls });
		expect(text).toContain(
			"\ncalls\n   1  agent 1 · claude-sonnet-5-5 (high) · 1m 31s · $0.24 · 31 turns · commit · 2 infra retries\n",
		);
		expect(text).toContain("   2  review 1 · mabcdef31mg · 13s · $0.03 · 3 findings, 1 blocking\n");
		expect(text).not.toMatch(UNSAFE);
		expect(renderRun({ ...ended, auth: "subscription", calls })).toContain(
			"1m 31s · not metered ·",
		);
		expect(renderRun(ended)).not.toContain("\ncalls\n");
	});

	it("marks only a delivered branch as verified", () => {
		const { reason: _, ...rest } = ended;
		const delivered = renderRun({ ...rest, outcome: "delivered" });
		expect(delivered).toContain("branch    hull/20261208-101500-ab12\n");
	});
});

describe("renderList and renderEvent", () => {
	it("lists one cleaned line per run", () => {
		const text = renderList([ended, record({ task: "x".repeat(80) })]);
		const lines = text.trimEnd().split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/^20261208-101500-ab12 {2}needs_you: verify_red {3}\$1\.23 {2}fix it/);
		expect(lines[1]).toContain("running");
		expect(lines[1]).toContain(`${"x".repeat(59)}…`);
		expect(text).not.toMatch(UNSAFE);
		expect(renderList([])).toBe("no runs\n");
	});

	it("shows no dollar spend for a subscription run", () => {
		const sub = record({ state: "ended", outcome: "delivered", auth: "subscription", capUsd: 0 });
		expect(renderList([sub])).toMatch(/delivered {2}\s*— {2}add a test/);
		expect(renderRun(sub)).toContain("\nspend     subscription, not metered\n");
	});

	it("prints an event on one line", () => {
		const event = { at: "2026-12-08T10:16:01.000Z", step: "agent", text: `a\nb${HOSTILE}` };
		expect(renderEvent(event)).toBe("10:16:01  agent   a babcdef31mg\n");
	});
});
