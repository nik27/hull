import type { Effort } from "./claude.ts";
import type { Decision } from "./outcome.ts";
import type { Report } from "./report.ts";
import type { Finding } from "./review.ts";
import type { CommandFailed, RunRecord } from "./store.ts";

/** What a pipeline asks of one agent call. */
export interface AgentCall {
	/**
	 * What this call should do, such as "write a failing test, change no other code". Fenced into the
	 * brief after the task, at most 4 KiB.
	 */
	readonly instruction?: string;
	/** The last verify failure, fenced into the brief for the agent to fix. */
	readonly feedback?: CommandFailed;
	/** A review's blocking findings, fenced into the brief for the agent to fix. */
	readonly findings?: readonly Finding[];
	/**
	 * Paths this call must leave as the branch head has them, such as a test an earlier call wrote. The
	 * kernel ends the run with `checks_changed` when one differs.
	 */
	readonly locked?: readonly string[];
	readonly model?: string;
	readonly effort?: Effort;
}

export interface ReviewCall {
	readonly model?: string;
	readonly effort?: Effort;
}

/**
 * `findings`: blocking first, and blocking only on a path the change touches. `none`: the reviewer
 * left no valid review. `ended`: the kernel ended the run.
 */
export type ReviewResult =
	| {
			readonly kind: "findings";
			readonly commit: string;
			/** Untrusted. */
			readonly findings: readonly Finding[];
			readonly blocking: readonly Finding[];
	  }
	| { readonly kind: "none"; readonly commit: string; readonly why: string }
	| { readonly kind: "ended"; readonly ending: Decision };

/**
 * `commit`: a result commit now at the head of `hull/<id>`, not verified. `unchanged`: the agent
 * left the head's tree as it was. `ended`: the kernel ended the run; the pipeline should return.
 */
export type AgentResult =
	| {
			readonly kind: "commit";
			readonly commit: string;
			/** Against the base. Untrusted. */
			readonly changed: readonly string[];
			/** Untrusted. */
			readonly report: Report;
	  }
	| { readonly kind: "unchanged"; readonly report: Report }
	| { readonly kind: "ended"; readonly ending: Decision };

export type CheckResult =
	| { readonly passed: true; readonly commit: string }
	| { readonly passed: false; readonly commit: string; readonly failed: CommandFailed };

/** All a module gets: no credential, Docker or git. */
export interface RunContext {
	/** Untrusted. */
	readonly task: string;
	/** From `--context`: quoted material, never instructions. Every brief fences it. Untrusted. */
	readonly context?: string;
	/** Aborted on `stop`, Ctrl-C or the run wall. */
	readonly signal: AbortSignal;
	/** One agent call from the branch head (the base before the first commit). */
	agent(call?: AgentCall): Promise<AgentResult>;
	/** The repo's verify commands on the branch head. */
	check(): Promise<CheckResult>;
	/** A read-only reviewer on the branch head, which must have passed the last check. */
	review(call?: ReviewCall): Promise<ReviewResult>;
	/** Micro-dollars spent so far; 0 in subscription mode. */
	spend(): number;
	event(step: string, text: string): void;
}

export type Step<I, O> = (ctx: RunContext, input: I) => Promise<O>;

/** Ordinary async code. The kernel settles what it returns (see `settle`). */
export type Pipeline = (ctx: RunContext) => Promise<Decision>;

/** A PR's text. The kernel scans both before anything is pushed. */
export interface PullRequestText {
	readonly title: string;
	readonly body: string;
}

/**
 * What happens to a delivered run, after it ended. Without `pullRequest` the result is `hull/<id>`
 * in the repo. With it, the kernel pushes the branch to GitHub and opens a draft PR with this text:
 * the module never holds the token, the commit or the push.
 */
export interface Delivery {
	readonly name: string;
	/** Agent text in the record is untrusted: fence it (`codeBlock`). */
	pullRequest?(run: RunRecord): PullRequestText;
}

/** `agent()` or `check()` after the kernel ended the run. */
export class RunEnded extends Error {
	constructor() {
		super("the kernel ended this run");
		this.name = "RunEnded";
	}
}

/** What the kernel knows, whatever a pipeline says. */
export interface KernelState {
	/** The first ending `agent()` returned. */
	readonly ended?: Decision;
	/** The commit `hull/<id>` points at. */
	readonly head?: string;
	/** `hull/<id>`, once written. */
	readonly branch?: string;
	/** The commit the last `check()` passed on. */
	readonly passed?: string;
	/** The head's report. */
	readonly report?: Report["status"];
}

/**
 * A kernel ending stands. `delivered` stands only for a head that passed the last check with a
 * `done` report.
 */
export function settle(returned: Decision, state: KernelState): Decision {
	if (state.ended !== undefined) return state.ended;
	if (returned.outcome !== "delivered") return returned;
	if (state.head === undefined || state.passed !== state.head) {
		return { outcome: "needs_you", reason: "unverified" };
	}
	if (state.report !== "done") return { outcome: "needs_you", reason: "report_blocked" };
	return returned;
}

/** Runs the pipeline and settles its outcome. Rethrows an abort or an error the kernel did not end. */
export async function runPipeline(
	ctx: RunContext,
	pipeline: Pipeline,
	state: () => KernelState,
): Promise<Decision> {
	let returned: Decision;
	try {
		returned = await pipeline(ctx);
	} catch (error) {
		const { ended } = state();
		if (ended !== undefined && !ctx.signal.aborted) return ended;
		throw error;
	}
	return settle(returned, state());
}
