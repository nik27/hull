import { describe, expect, it } from "vitest";
import type { StreamReport } from "../../src/kernel/claude.ts";
import { callKind, callWallSeconds, retryInfra } from "../../src/kernel/context.ts";
import type { Decision } from "../../src/kernel/outcome.ts";
import {
	type AgentCall,
	type AgentResult,
	type CheckResult,
	type Delivery,
	type KernelState,
	type ReviewResult,
	type RunContext,
	RunEnded,
	runPipeline,
	settle,
} from "../../src/kernel/pipeline.ts";
import type { Report } from "../../src/kernel/report.ts";
import type { Finding } from "../../src/kernel/review.ts";
import type { CommandFailed } from "../../src/kernel/store.ts";
import { defaultPipeline, sameFailure } from "../../src/modules/default.ts";

const DELIVERED: Decision = { outcome: "delivered" };
const VERIFIED: KernelState = { head: "c2", branch: "hull/x", passed: "c2", report: "done" };

describe("settle", () => {
	it("keeps delivered for a head that passed the last check with a done report", () => {
		expect(settle(DELIVERED, VERIFIED)).toEqual(DELIVERED);
	});

	it("makes delivered with no check, or none on the head, unverified", () => {
		const unverified = { outcome: "needs_you", reason: "unverified" };
		expect(settle(DELIVERED, {})).toEqual(unverified);
		expect(settle(DELIVERED, { head: "c2", report: "done" })).toEqual(unverified);
		expect(settle(DELIVERED, { ...VERIFIED, passed: "c1" })).toEqual(unverified);
	});

	it("takes a blocked or partial report over a passed check", () => {
		const blocked = { outcome: "needs_you", reason: "report_blocked" };
		expect(settle(DELIVERED, { ...VERIFIED, report: "partial" })).toEqual(blocked);
		expect(settle(DELIVERED, { ...VERIFIED, report: "blocked" })).toEqual(blocked);
	});

	it("keeps a kernel ending whatever the pipeline returns", () => {
		const ended: Decision = { outcome: "needs_you", reason: "refused_path", detail: ".claude/x" };
		expect(settle(DELIVERED, { ...VERIFIED, ended })).toEqual(ended);
		expect(settle({ outcome: "failed", reason: "error" }, { ended })).toEqual(ended);
	});

	it("passes a pipeline's own non-delivered outcome through", () => {
		const red: Decision = { outcome: "needs_you", reason: "verify_red" };
		expect(settle(red, VERIFIED)).toEqual(red);
	});
});

describe("runPipeline", () => {
	const ctx = (aborted = false) =>
		({ signal: aborted ? AbortSignal.abort() : new AbortController().signal }) as RunContext;
	const ended: Decision = { outcome: "needs_you", reason: "token_leak" };

	it("returns the kernel's ending when the pipeline throws after it", async () => {
		const pipeline = async () => {
			throw new RunEnded();
		};
		await expect(runPipeline(ctx(), pipeline, () => ({ ended }))).resolves.toEqual(ended);
	});

	it("rethrows an abort, and an error the kernel did not end", async () => {
		const boom = async () => {
			throw new Error("boom");
		};
		await expect(runPipeline(ctx(), boom, () => ({}))).rejects.toThrow("boom");
		await expect(runPipeline(ctx(true), boom, () => ({ ended }))).rejects.toThrow("boom");
	});

	it("hands only a settled delivered result to the delivery", async () => {
		const given: unknown[] = [];
		const delivery: Delivery = {
			name: "spy",
			deliver: async (_, result) => {
				given.push(result);
				return { branch: result.branch };
			},
		};
		const pipeline = async () => DELIVERED;
		await runPipeline(ctx(), pipeline, () => ({ ...VERIFIED, passed: "c1" }), delivery);
		expect(given).toEqual([]);
		await expect(runPipeline(ctx(), pipeline, () => VERIFIED, delivery)).resolves.toEqual(
			DELIVERED,
		);
		expect(given).toEqual([{ commit: "c2", branch: "hull/x" }]);
	});
});

const failure = (stdoutTail: string): CommandFailed => ({
	step: "verify",
	command: "pnpm test",
	code: 1,
	timedOut: false,
	stdoutTail,
	stderrTail: "",
});
const DONE: Report = { status: "done", summary: "", assumptions: [] };

const CLEAN = (commit: string): ReviewResult => ({
	kind: "findings",
	commit,
	findings: [],
	blocking: [],
});

/**
 * Plays `results` to `agent()`, `checks` to `check()` and `reviews` to `review()` (a clean review
 * when none is given); records what each call got.
 */
function fakeContext(results: AgentResult[], checks: CheckResult[], reviews?: ReviewResult[]) {
	const calls: AgentCall[] = [];
	let checked = 0;
	let reviewed = 0;
	const ctx: RunContext = {
		task: "t",
		signal: new AbortController().signal,
		spend: () => 0,
		event: () => {},
		async agent(call = {}) {
			calls.push(call);
			const next = results[calls.length - 1];
			if (next === undefined) throw new Error("no more agent results");
			return next;
		},
		async check() {
			const next = checks[checked++];
			if (next === undefined) throw new Error("no more checks");
			return next;
		},
		async review() {
			const next = reviews === undefined ? CLEAN("c") : reviews[reviewed];
			reviewed++;
			if (next === undefined) throw new Error("no more reviews");
			return next;
		},
	};
	return { ctx, calls, checks: () => checked, reviews: () => reviewed };
}

const commit = (n: number, report: Report = DONE): AgentResult => ({
	kind: "commit",
	commit: `c${n}`,
	changed: ["a"],
	report,
});
const red = (n: number, tail = `fail ${n}`): CheckResult => ({
	passed: false,
	commit: `c${n}`,
	failed: failure(tail),
});

describe("defaultPipeline", () => {
	it("delivers a first attempt that verifies", async () => {
		const fake = fakeContext([commit(1)], [{ passed: true, commit: "c1" }]);
		await expect(defaultPipeline(fake.ctx)).resolves.toEqual({ outcome: "delivered" });
		expect(fake.calls).toEqual([{}]);
	});

	it("retries a red verify with the failure fed back, and delivers the fix", async () => {
		const fake = fakeContext([commit(1), commit(2)], [red(1), { passed: true, commit: "c2" }]);
		await expect(defaultPipeline(fake.ctx)).resolves.toEqual({ outcome: "delivered" });
		expect(fake.calls).toEqual([{}, { feedback: failure("fail 1") }]);
	});

	it("stops after three retries, four calls in all", async () => {
		const fake = fakeContext(
			[1, 2, 3, 4, 5].map((n) => commit(n)),
			[1, 2, 3, 4, 5].map((n) => red(n)),
		);
		await expect(defaultPipeline(fake.ctx)).resolves.toEqual({
			outcome: "needs_you",
			reason: "verify_red",
		});
		expect(fake.calls).toHaveLength(4);
		expect(fake.calls[3]).toEqual({ feedback: failure("fail 3") });
	});

	it("stops when two failures in a row are identical", async () => {
		const fake = fakeContext(
			[1, 2, 3].map((n) => commit(n)),
			[red(1, "same"), red(2, "same"), red(3)],
		);
		await expect(defaultPipeline(fake.ctx)).resolves.toMatchObject({ reason: "verify_red" });
		expect(fake.calls).toHaveLength(2);
	});

	it("ends verify_red when a retry changes nothing, no_change when the first does", async () => {
		const retry = fakeContext([commit(1), { kind: "unchanged", report: DONE }], [red(1)]);
		await expect(defaultPipeline(retry.ctx)).resolves.toMatchObject({ reason: "verify_red" });
		const first = fakeContext([{ kind: "unchanged", report: DONE }], []);
		await expect(defaultPipeline(first.ctx)).resolves.toMatchObject({ reason: "no_change" });
	});

	it("returns a kernel ending at once, and checks nothing", async () => {
		const ending: Decision = { outcome: "needs_you", reason: "refused_path", detail: "x" };
		const fake = fakeContext([{ kind: "ended", ending }], []);
		await expect(defaultPipeline(fake.ctx)).resolves.toEqual(ending);
		expect(fake.checks()).toBe(0);
	});

	it("does not retry an attempt whose report says it did not finish", async () => {
		const partial: Report = { ...DONE, status: "partial" };
		const fake = fakeContext([commit(1, partial), commit(2)], [red(1)]);
		await expect(defaultPipeline(fake.ctx)).resolves.toMatchObject({ reason: "verify_red" });
		expect(fake.calls).toHaveLength(1);
		const green = fakeContext([commit(1, partial)], [{ passed: true, commit: "c1" }]);
		await expect(defaultPipeline(green.ctx)).resolves.toMatchObject({ reason: "report_blocked" });
	});
});

const finding = (severity: Finding["severity"], path = "a"): Finding => ({
	severity,
	title: `${severity} on ${path}`,
	detail: "d",
	path,
});
const reviewOf = (...findings: Finding[]): ReviewResult => ({
	kind: "findings",
	commit: "c1",
	findings,
	blocking: findings.filter((one) => one.severity === "blocking"),
});
const GREEN = (n: number): CheckResult => ({ passed: true, commit: `c${n}` });

describe("defaultPipeline's review", () => {
	it("reviews a verified head once, and delivers when nothing blocks", async () => {
		const fake = fakeContext([commit(1)], [GREEN(1)], [reviewOf(finding("non_blocking"))]);
		await expect(defaultPipeline(fake.ctx)).resolves.toEqual({ outcome: "delivered" });
		expect(fake.reviews()).toBe(1);
		expect(fake.calls).toHaveLength(1);
	});

	it("reviews nothing that did not verify, or whose report did not finish", async () => {
		const red4 = fakeContext(
			[1, 2, 3, 4].map((n) => commit(n)),
			[1, 2, 3, 4].map((n) => red(n)),
		);
		await defaultPipeline(red4.ctx);
		const partial = fakeContext([commit(1, { ...DONE, status: "partial" })], [GREEN(1)]);
		await defaultPipeline(partial.ctx);
		expect(red4.reviews() + partial.reviews()).toBe(0);
	});

	it("gives blocking findings exactly one fix round, then verifies and delivers", async () => {
		const blocking = finding("blocking");
		const fake = fakeContext(
			[commit(1), commit(2)],
			[GREEN(1), GREEN(2)],
			[reviewOf(blocking, finding("non_blocking"))],
		);
		await expect(defaultPipeline(fake.ctx)).resolves.toEqual({ outcome: "delivered" });
		expect(fake.calls).toEqual([{}, { findings: [blocking] }]);
		expect(fake.checks()).toBe(2);
		expect(fake.reviews()).toBe(1);
	});

	it("ends review_blocking when the fix round is red or changes nothing", async () => {
		const red2 = fakeContext(
			[commit(1), commit(2)],
			[GREEN(1), red(2)],
			[reviewOf(finding("blocking"))],
		);
		await expect(defaultPipeline(red2.ctx)).resolves.toEqual({
			outcome: "needs_you",
			reason: "review_blocking",
			detail: "verify failed after the fix round; 1 blocking findings",
		});
		expect(red2.calls).toHaveLength(2);
		const same = fakeContext(
			[commit(1), { kind: "unchanged", report: DONE }],
			[GREEN(1)],
			[reviewOf(finding("blocking"))],
		);
		await expect(defaultPipeline(same.ctx)).resolves.toMatchObject({ reason: "review_blocking" });
		expect(same.checks()).toBe(1);
	});

	it("takes a blocked report after the fix round over its green verify", async () => {
		const fake = fakeContext(
			[commit(1), commit(2, { ...DONE, status: "blocked" })],
			[GREEN(1), GREEN(2)],
			[reviewOf(finding("blocking"))],
		);
		await expect(defaultPipeline(fake.ctx)).resolves.toMatchObject({ reason: "report_blocked" });
	});

	it("ends review_failed with no valid review, and returns a kernel ending", async () => {
		const none = fakeContext(
			[commit(1)],
			[GREEN(1)],
			[{ kind: "none", commit: "c1", why: "the reviewer wrote no review" }],
		);
		await expect(defaultPipeline(none.ctx)).resolves.toEqual({
			outcome: "needs_you",
			reason: "review_failed",
			detail: "the reviewer wrote no review",
		});
		const ending: Decision = { outcome: "needs_you", reason: "spend_cap" };
		const ended = fakeContext([commit(1)], [GREEN(1)], [{ kind: "ended", ending }]);
		await expect(defaultPipeline(ended.ctx)).resolves.toEqual(ending);
		expect(ended.calls).toHaveLength(1);
	});

	it("makes at most six agent calls: four attempts, the review and one fix", async () => {
		const fake = fakeContext(
			[1, 2, 3, 4, 5].map((n) => commit(n)),
			[red(1), red(2), red(3), GREEN(4), red(5)],
			[reviewOf(finding("blocking"))],
		);
		await expect(defaultPipeline(fake.ctx)).resolves.toMatchObject({ reason: "review_blocking" });
		expect(fake.calls.length + fake.reviews()).toBe(6);
	});
});

describe("sameFailure", () => {
	it("compares command, exit and both tails", () => {
		expect(sameFailure(failure("x"), failure("x"))).toBe(true);
		expect(sameFailure(failure("x"), failure("y"))).toBe(false);
		expect(sameFailure(failure("x"), { ...failure("x"), code: 2 })).toBe(false);
		expect(sameFailure(failure("x"), { ...failure("x"), stderrTail: "e" })).toBe(false);
	});
});

describe("callWallSeconds", () => {
	const HOUR = 60 * 60_000;

	it("leaves a verify reserve of ten minutes, and caps the call", () => {
		expect(callWallSeconds(HOUR, HOUR, 40 * 60)).toBe(40 * 60);
		expect(callWallSeconds(30 * 60_000, HOUR, 40 * 60)).toBe(20 * 60);
	});

	it("reserves a sixth of a short run wall", () => {
		expect(callWallSeconds(120_000, 120_000, 40 * 60)).toBe(100);
	});

	it("starts no call with under a minute left", () => {
		expect(callWallSeconds(10 * 60_000 + 59_999, HOUR, 40 * 60)).toBeUndefined();
		expect(callWallSeconds(11 * 60_000, HOUR, 40 * 60)).toBe(60);
		expect(callWallSeconds(-5, HOUR, 40 * 60)).toBeUndefined();
	});
});

describe("callKind", () => {
	const ran = (result: StreamReport["result"], apiStatus?: number, extra = {}) => ({
		peerDied: false,
		timedOut: false,
		stream: { result, ...(apiStatus !== undefined && { apiStatus }) },
		...extra,
	});

	it("retries API 429, 5xx and 529 in api-key mode", () => {
		for (const status of [429, 500, 502, 503, 529]) {
			expect(callKind(ran("error", status), "api-key")).toBe("infra");
		}
	});

	it("takes a subscription 429 as the usage limit, a 5xx as infra", () => {
		expect(callKind(ran("error", 429), "subscription")).toBe("usage_limit");
		expect(callKind(ran("error", 529), "subscription")).toBe("infra");
	});

	it("retries a call whose peer died, in either mode", () => {
		expect(callKind(ran("ok", undefined, { peerDied: true }), "api-key")).toBe("infra");
		expect(callKind(ran("missing", undefined, { peerDied: true }), "subscription")).toBe("infra");
	});

	it("leaves work errors, the spend cap's 402, a timeout and success alone", () => {
		expect(callKind(ran("error"), "api-key")).toBe("work");
		expect(callKind(ran("error", 402), "api-key")).toBe("work");
		expect(callKind(ran("error", 400), "api-key")).toBe("work");
		expect(callKind(ran("error", 529, { timedOut: true }), "api-key")).toBe("work");
		expect(callKind(ran("ok"), "api-key")).toBe("work");
	});
});

describe("retryInfra", () => {
	const script = (...steps: Array<string | "ok">) => {
		let n = 0;
		return async () => {
			const step = steps[n++];
			return step === "ok" ? ("ok" as const) : { kind: "infra" as const, status: step ?? "?" };
		};
	};

	it("tries again after a pause, and returns the first result that is not infra", async () => {
		const paused: string[] = [];
		const budget = { left: 3 };
		const got = await retryInfra(script("529", "ok"), budget, async (s) => {
			paused.push(s);
		});
		expect(got).toBe("ok");
		expect(paused).toEqual(["529"]);
		expect(budget.left).toBe(2);
	});

	it("gives up after two retries of one call", async () => {
		const budget = { left: 3 };
		const got = await retryInfra(script("529", "500", "502", "ok"), budget, async () => {});
		expect(got).toEqual({ kind: "exhausted", statuses: ["529", "500", "502"] });
		expect(budget.left).toBe(1);
	});

	it("gives up when the run's retries are spent", async () => {
		const budget = { left: 1 };
		const got = await retryInfra(script("529", "529", "ok"), budget, async () => {});
		expect(got).toEqual({ kind: "exhausted", statuses: ["529", "529"] });
		expect(budget.left).toBe(0);
	});
});
