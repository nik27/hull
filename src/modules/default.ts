import type { Decision } from "../kernel/outcome.ts";
import type { Pipeline, RunContext } from "../kernel/pipeline.ts";
import type { CommandFailed } from "../kernel/store.ts";

/** Verify retries after the first attempt. */
export const MAX_VERIFY_RETRIES = 3;

const VERIFY_RED: Decision = { outcome: "needs_you", reason: "verify_red" };
const DELIVERED: Decision = { outcome: "delivered" };
const REPORT_BLOCKED: Decision = { outcome: "needs_you", reason: "report_blocked" };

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

/**
 * Agent, verify, and up to three retries with the failure fed back. Stops early when two failures in
 * a row are identical, or when the agent reports it did not finish. `undefined`: the head passed with
 * a `done` report.
 */
async function attempts(ctx: RunContext): Promise<Decision | undefined> {
	let feedback: CommandFailed | undefined;
	for (let retry = 0; ; retry++) {
		const made = await ctx.agent(feedback === undefined ? {} : { feedback });
		if (made.kind === "ended") return made.ending;
		if (made.kind === "unchanged") {
			return feedback === undefined ? { outcome: "needs_you", reason: "no_change" } : VERIFY_RED;
		}
		const checked = await ctx.check();
		if (checked.passed) return made.report.status === "done" ? undefined : REPORT_BLOCKED;
		if (made.report.status !== "done" || retry >= MAX_VERIFY_RETRIES) return VERIFY_RED;
		if (feedback !== undefined && sameFailure(feedback, checked.failed)) return VERIFY_RED;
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
	const fixed = await ctx.agent({ findings: blocking });
	if (fixed.kind === "ended") return fixed.ending;
	if (fixed.kind === "unchanged") return unsettled("the fix round changed nothing");
	const checked = await ctx.check();
	if (!checked.passed) return unsettled("verify failed after the fix round");
	return fixed.report.status === "done" ? DELIVERED : REPORT_BLOCKED;
};
