import type { Decision } from "../kernel/outcome.ts";
import type { AgentCall, Pipeline, RunContext } from "../kernel/pipeline.ts";
import type { CommandFailed } from "../kernel/store.ts";

/** Verify retries after the first attempt. */
export const MAX_VERIFY_RETRIES = 3;

export const VERIFY_RED: Decision = { outcome: "needs_you", reason: "verify_red" };
export const DELIVERED: Decision = { outcome: "delivered" };
export const REPORT_BLOCKED: Decision = { outcome: "needs_you", reason: "report_blocked" };

/** Same command, same exit, same output: another try would see the same thing. */
export function sameFailure(a: CommandFailed, b: CommandFailed): boolean {
	return (
		a.command === b.command &&
		a.code === b.code &&
		a.timedOut === b.timedOut &&
		a.stdoutTail === b.stdoutTail &&
		a.stderrTail === b.stderrTail
	);
}

/** A pipeline's own words for why `attempts` or `reviewRound` stopped; none leaves `detail` unset. */
export interface Details {
	/** The agent changed nothing. */
	readonly unchanged?: string;
	/** Retries ran out, or two failures in a row were the same. */
	readonly red?: string;
	/** The head passed with a report that is not `done`. */
	readonly blocked?: string;
}

/** What each agent call of `attempts` or `reviewRound` is given. */
type EveryCall = Pick<AgentCall, "instruction" | "locked">;

const said = (decision: Decision, detail: string | undefined): Decision =>
	detail === undefined ? decision : { ...decision, detail };

/**
 * Agent, verify, and up to three retries with the failure fed back. Stops early when two failures in
 * a row are identical, or when the agent reports it did not finish. `undefined`: the head passed with
 * a `done` report.
 */
export async function attempts(
	ctx: RunContext,
	call: EveryCall = {},
	first?: CommandFailed,
	details: Details = {},
): Promise<Decision | undefined> {
	let feedback: CommandFailed | undefined = first;
	for (let retry = 0; ; retry++) {
		const made = await ctx.agent({
			...call,
			...(feedback !== undefined && { feedback }),
		});
		if (made.kind === "ended") return made.ending;
		if (made.kind === "unchanged") {
			const ending: Decision =
				feedback === undefined ? { outcome: "needs_you", reason: "no_change" } : VERIFY_RED;
			return said(ending, details.unchanged);
		}
		const checked = await ctx.check();
		if (checked.passed) {
			return made.report.status === "done" ? undefined : said(REPORT_BLOCKED, details.blocked);
		}
		if (made.report.status !== "done" || retry >= MAX_VERIFY_RETRIES) {
			return said(VERIFY_RED, details.red);
		}
		if (feedback !== undefined && sameFailure(feedback, checked.failed)) {
			return said(VERIFY_RED, details.red);
		}
		feedback = checked.failed;
	}
}

/**
 * Attempts until verify passes, then a review. Its blocking findings get exactly one fix round and
 * verify again; when that is red, the kernel puts the branch back on the reviewed commit.
 */
export const defaultPipeline: Pipeline = async (ctx) => {
	const stopped = await attempts(ctx);
	if (stopped !== undefined) return stopped;
	return reviewRound(ctx);
};

/** A review of a head that passed, and one fix round on its blocking findings. */
export async function reviewRound(
	ctx: RunContext,
	call: EveryCall = {},
	details: Details = {},
): Promise<Decision> {
	const reviewed = await ctx.review();
	if (reviewed.kind === "ended") return reviewed.ending;
	if (reviewed.kind === "none") {
		return { outcome: "needs_you", reason: "review_failed", detail: reviewed.why };
	}
	const { blocking } = reviewed;
	if (blocking.length === 0) return DELIVERED;
	const unsettled = (detail: string): Decision => ({
		outcome: "needs_you",
		reason: "review_blocking",
		detail: `${detail}; ${blocking.length} blocking findings`,
	});
	const fixed = await ctx.agent({
		...call,
		findings: blocking,
	});
	if (fixed.kind === "ended") return fixed.ending;
	if (fixed.kind === "unchanged") return unsettled("the fix round changed nothing");
	const checked = await ctx.check();
	if (!checked.passed) return unsettled("verify failed after the fix round");
	return fixed.report.status === "done" ? DELIVERED : said(REPORT_BLOCKED, details.blocked);
}
