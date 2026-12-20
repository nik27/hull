import { describe, expect, it } from "vitest";
import type { AgentResult, CheckResult } from "../../src/kernel/pipeline.ts";
import { isTestFile } from "../../src/kernel/text.ts";
import {
	bugfixPipeline,
	FIX_INSTRUCTION,
	REPRODUCE_INSTRUCTION,
} from "../../src/modules/bugfix.ts";
import { pipelines } from "../../src/modules/index.ts";
import { commit, DONE, failure, fakeContext, red } from "./support/context.ts";

/** The red test: every later call must leave it alone. */
const LOCKED = ["test/unit/a.test.ts"];
const tests = (n: number): AgentResult => ({
	kind: "commit",
	commit: `c${n}`,
	changed: LOCKED,
	report: DONE,
});
const pass = (n: number): CheckResult => ({ passed: true, commit: `c${n}` });
const finding = { path: "a", line: 1, severity: "blocking", text: "x" } as never;
const RED = "the fix did not make verify pass";
const BLOCKED = "verify passed but the fix step did not report done";

describe("isTestFile", () => {
	it("accepts test directories and test names", () => {
		for (const p of [
			"test/a.ts",
			"tests/x/y.rs",
			"src/__tests__/a.js",
			"a/test/b.c",
			"src/a.test.ts",
			"src/a.spec.js",
			"pkg/test_a.py",
			"pkg/a_test.py",
			"pkg/a_test.go",
		]) {
			expect(isTestFile(p), p).toBe(true);
		}
	});
	it("refuses other paths", () => {
		for (const p of [
			"src/a.ts",
			"testing/a.ts",
			"src/contest.ts",
			"a_test.rs",
			"test",
			"latest/a.py",
			"",
		]) {
			expect(isTestFile(p), p).toBe(false);
		}
	});
});

describe("bugfix pipeline", () => {
	it("is registered", () => {
		expect(pipelines.bugfix).toBe(bugfixPipeline);
	});

	it("goes red, fixes with the red failure as feedback, reviews and delivers", async () => {
		const r = red(1, "red test");
		const f = fakeContext([tests(1), commit(2)], [r, pass(2)]);
		expect(await bugfixPipeline(f.ctx)).toEqual({ outcome: "delivered" });
		expect(f.calls).toEqual([
			{ instruction: REPRODUCE_INSTRUCTION },
			{ instruction: FIX_INSTRUCTION, locked: LOCKED, feedback: failure("red test") },
		]);
		expect(f.reviews()).toBe(1);
	});

	it("stops when the test step changed a non-test path, naming it", async () => {
		const wrote = { ...commit(1), changed: ["test/a.test.ts", "src/lib.ts"] };
		const f = fakeContext([wrote], []);
		const d = await bugfixPipeline(f.ctx);
		expect(d.outcome).toBe("needs_you");
		expect(d.detail).toContain("src/lib.ts");
		expect(f.checks()).toBe(0);
	});

	it("stops when the new test passes", async () => {
		const f = fakeContext([tests(1)], [pass(1)]);
		const d = await bugfixPipeline(f.ctx);
		expect(d).toMatchObject({ outcome: "needs_you" });
		expect(d.detail).toContain("not reproduced");
		expect(f.calls).toHaveLength(1);
	});

	it("stops with no_change when no test was written", async () => {
		const f = fakeContext([{ kind: "unchanged", report: DONE }], []);
		expect(await bugfixPipeline(f.ctx)).toEqual({
			outcome: "needs_you",
			reason: "no_change",
			detail: "the test step wrote no test",
		});
	});

	it("returns a kernel ending from any call", async () => {
		const ending = { outcome: "needs_you", reason: "token_leak" } as const;
		const ended: AgentResult = { kind: "ended", ending };
		expect(await bugfixPipeline(fakeContext([ended], []).ctx)).toEqual(ending);
		expect(await bugfixPipeline(fakeContext([tests(1), ended], [red(1)]).ctx)).toEqual(ending);
		const r = fakeContext([tests(1), commit(2)], [red(1), pass(2)], [{ kind: "ended", ending }]);
		expect(await bugfixPipeline(r.ctx)).toEqual(ending);
	});

	it("retries with the latest failure fed back", async () => {
		const f = fakeContext([tests(1), commit(2), commit(3)], [red(1), red(2), pass(3)]);
		expect(await bugfixPipeline(f.ctx)).toEqual({ outcome: "delivered" });
		expect(f.calls[2]).toMatchObject({
			instruction: FIX_INSTRUCTION,
			locked: LOCKED,
			feedback: failure("fail 2"),
		});
	});

	it("stops after three retries", async () => {
		const f = fakeContext(
			[tests(1), commit(2), commit(3), commit(4), commit(5)],
			[red(1), red(2), red(3), red(4), red(5)],
		);
		expect(await bugfixPipeline(f.ctx)).toEqual({
			outcome: "needs_you",
			reason: "verify_red",
			detail: RED,
		});
		expect(f.calls).toHaveLength(5);
	});

	it("stops early when two failures in a row are the same", async () => {
		const same = (n: number): CheckResult => ({
			passed: false,
			commit: `c${n}`,
			failed: failure("same"),
		});
		const f = fakeContext([tests(1), commit(2), commit(3)], [same(1), same(2)]);
		expect(await bugfixPipeline(f.ctx)).toEqual({
			outcome: "needs_you",
			reason: "verify_red",
			detail: RED,
		});
		expect(f.calls).toHaveLength(2);
	});

	it("stops when the fix changes nothing", async () => {
		const f = fakeContext([tests(1), { kind: "unchanged", report: DONE }], [red(1)]);
		expect(await bugfixPipeline(f.ctx)).toEqual({
			outcome: "needs_you",
			reason: "verify_red",
			detail: "the fix step changed nothing",
		});
	});

	it("stops on a blocked report with a passing check", async () => {
		const blocked = commit(2, { status: "blocked", summary: "", assumptions: [] });
		const f = fakeContext([tests(1), blocked], [red(1), pass(2)]);
		expect(await bugfixPipeline(f.ctx)).toEqual({
			outcome: "needs_you",
			reason: "report_blocked",
			detail: BLOCKED,
		});
	});

	it("gives blocking findings one fix round, then delivers", async () => {
		const review = {
			kind: "findings",
			commit: "c2",
			findings: [finding],
			blocking: [finding],
		} as const;
		const f = fakeContext([tests(1), commit(2), commit(3)], [red(1), pass(2), pass(3)], [review]);
		expect(await bugfixPipeline(f.ctx)).toEqual({ outcome: "delivered" });
		expect(f.calls[2]).toEqual({
			instruction: FIX_INSTRUCTION,
			locked: LOCKED,
			findings: [finding],
		});
	});

	it("names a blocked report after the review's fix round", async () => {
		const review = {
			kind: "findings",
			commit: "c2",
			findings: [finding],
			blocking: [finding],
		} as const;
		const blocked = commit(3, { status: "blocked", summary: "", assumptions: [] });
		const f = fakeContext([tests(1), commit(2), blocked], [red(1), pass(2), pass(3)], [review]);
		expect(await bugfixPipeline(f.ctx)).toEqual({
			outcome: "needs_you",
			reason: "report_blocked",
			detail: BLOCKED,
		});
	});

	it("needs you when the fix round fails, and when the review is missing", async () => {
		const review = {
			kind: "findings",
			commit: "c2",
			findings: [finding],
			blocking: [finding],
		} as const;
		const f = fakeContext([tests(1), commit(2), commit(3)], [red(1), pass(2), red(3)], [review]);
		expect(await bugfixPipeline(f.ctx)).toMatchObject({ reason: "review_blocking" });
		const none = fakeContext(
			[tests(1), commit(2)],
			[red(1), pass(2)],
			[{ kind: "none", commit: "c2", why: "w" }],
		);
		expect(await bugfixPipeline(none.ctx)).toMatchObject({ reason: "review_failed", detail: "w" });
	});
});
