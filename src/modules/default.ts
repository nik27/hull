import type { Decision } from "../kernel/outcome.ts";
import type { Pipeline } from "../kernel/pipeline.ts";
import type { CommandFailed } from "../kernel/store.ts";

/** Verify retries after the first attempt. */
export const MAX_VERIFY_RETRIES = 3;

const VERIFY_RED: Decision = { outcome: "needs_you", reason: "verify_red" };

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
 * a row are identical, or when the agent reports it did not finish.
 */
export const defaultPipeline: Pipeline = async (ctx) => {
	let feedback: CommandFailed | undefined;
	for (let retry = 0; ; retry++) {
		const made = await ctx.agent(feedback === undefined ? {} : { feedback });
		if (made.kind === "ended") return made.ending;
		if (made.kind === "unchanged") {
			return feedback === undefined ? { outcome: "needs_you", reason: "no_change" } : VERIFY_RED;
		}
		const checked = await ctx.check();
		if (checked.passed) {
			return made.report.status === "done"
				? { outcome: "delivered" }
				: { outcome: "needs_you", reason: "report_blocked" };
		}
		if (made.report.status !== "done" || retry >= MAX_VERIFY_RETRIES) return VERIFY_RED;
		if (feedback !== undefined && sameFailure(feedback, checked.failed)) return VERIFY_RED;
		feedback = checked.failed;
	}
};
