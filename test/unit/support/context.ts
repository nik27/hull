import type {
	AgentCall,
	AgentResult,
	CheckResult,
	ReviewResult,
	RunContext,
} from "../../../src/kernel/pipeline.ts";
import type { Report } from "../../../src/kernel/report.ts";
import type { CommandFailed } from "../../../src/kernel/store.ts";

/** A pipeline's test plays the kernel with these: no Docker, git or model. */
export const failure = (stdoutTail: string): CommandFailed => ({
	step: "verify",
	command: "pnpm test",
	code: 1,
	timedOut: false,
	stdoutTail,
	stderrTail: "",
});
export const DONE: Report = { status: "done", summary: "", assumptions: [] };

export const CLEAN = (commit: string): ReviewResult => ({
	kind: "findings",
	commit,
	findings: [],
	blocking: [],
});

/**
 * Plays `results` to `agent()`, `checks` to `check()` and `reviews` to `review()` (a clean review
 * when none is given); records what each call got.
 */
export function fakeContext(
	results: AgentResult[],
	checks: CheckResult[],
	reviews?: ReviewResult[],
	part: Partial<Pick<RunContext, "task" | "context">> = {},
) {
	const calls: AgentCall[] = [];
	let checked = 0;
	let reviewed = 0;
	const ctx: RunContext = {
		task: "t",
		...part,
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

export const commit = (n: number, report: Report = DONE): AgentResult => ({
	kind: "commit",
	commit: `c${n}`,
	changed: ["a"],
	report,
});
export const red = (n: number, tail = `fail ${n}`): CheckResult => ({
	passed: false,
	commit: `c${n}`,
	failed: failure(tail),
});
