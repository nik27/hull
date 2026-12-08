import { describe, expect, it } from "vitest";
import { decide, exitCode, type Facts, verifyCounts } from "../../src/kernel/outcome.ts";

const clean: Facts = { spendCapped: false, agent: "ok", report: "done" };

describe("decide", () => {
	it("delivers only when nothing is wrong", () => {
		expect(decide({ ...clean, verifyFailed: false })).toEqual({ outcome: "delivered" });
	});

	it.each<[string, Facts, object]>([
		[
			"the cap over the agent's error it caused",
			{ spendCapped: true, agent: "failed", refused: "CLAUDE.md" },
			{ outcome: "needs_you", reason: "spend_cap" },
		],
		[
			"the spend cap over the turn cap",
			{ spendCapped: true, agent: "turn_cap" },
			{ outcome: "needs_you", reason: "spend_cap" },
		],
		[
			"the turn cap over the result's checks",
			{ ...clean, agent: "turn_cap", refused: "CLAUDE.md", verifyFailed: true },
			{ outcome: "needs_you", reason: "turn_cap" },
		],
		[
			"an agent failure over the result's checks",
			{ ...clean, agent: "failed", refused: "CLAUDE.md" },
			{ outcome: "failed", reason: "agent_failed" },
		],
		[
			"an agent timeout",
			{ ...clean, agent: "timeout" },
			{ outcome: "failed", reason: "agent_timeout" },
		],
		[
			"a refused path over a dependency change",
			{ ...clean, refused: "CLAUDE.md", deps: "package-lock.json", verifyFailed: true },
			{ outcome: "needs_you", reason: "refused_path", detail: "CLAUDE.md" },
		],
		[
			"a dependency change over a red verify",
			{ ...clean, deps: "package-lock.json", verifyFailed: true, report: "blocked" },
			{ outcome: "needs_you", reason: "deps_changed", detail: "package-lock.json" },
		],
		[
			"no change over the report",
			{ ...clean, noChange: true, report: "blocked" },
			{ outcome: "needs_you", reason: "no_change" },
		],
		[
			"a red verify over the report",
			{ ...clean, verifyFailed: true, report: "partial" },
			{ outcome: "needs_you", reason: "verify_red" },
		],
		[
			"a partial report",
			{ ...clean, verifyFailed: false, report: "partial" },
			{ outcome: "needs_you", reason: "report_blocked" },
		],
		[
			"a blocked report",
			{ ...clean, report: "blocked" },
			{ outcome: "needs_you", reason: "report_blocked" },
		],
	])("puts %s", (_, facts, decision) => {
		expect(decide(facts)).toEqual(decision);
	});
});

describe("verifyCounts", () => {
	it("runs verify only when it could still change the outcome", () => {
		expect(verifyCounts(clean)).toBe(true);
		expect(verifyCounts({ ...clean, report: "blocked" })).toBe(true);
		expect(verifyCounts({ ...clean, refused: "x" })).toBe(false);
		expect(verifyCounts({ ...clean, deps: "x" })).toBe(false);
		expect(verifyCounts({ ...clean, spendCapped: true })).toBe(false);
	});
});

describe("exitCode", () => {
	it("is 0 delivered, 2 needs_you, 1 otherwise", () => {
		expect(exitCode("delivered")).toBe(0);
		expect(exitCode("needs_you")).toBe(2);
		expect(exitCode("failed")).toBe(1);
		expect(exitCode("stopped")).toBe(1);
		expect(exitCode(undefined)).toBe(1);
	});
});
