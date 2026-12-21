import type { Decision } from "../kernel/outcome.ts";
import type { Pipeline } from "../kernel/pipeline.ts";
import { isTestFile } from "../kernel/text.ts";
import { attempts, type Details, reviewRound } from "./default.ts";

export const REPRODUCE_INSTRUCTION =
	"Write a test that reproduces the bug described in the task and fails on the current code. Change nothing but tests: do not fix the bug.";
export const FIX_INSTRUCTION =
	"Fix the code so the failing test passes. Do not change the tests added for this bug: a run that does ends for a person to decide.";

const FIX_DETAILS: Details = {
	unchanged: "the fix step changed nothing",
	red: "the fix did not make verify pass",
	blocked: "verify passed but the fix step did not report done",
};

/** Red test first, then the fix, verify with retries, and one review round. */
export const bugfixPipeline: Pipeline = async (ctx) => {
	const wrote = await ctx.agent({ instruction: REPRODUCE_INSTRUCTION });
	if (wrote.kind === "ended") return wrote.ending;
	if (wrote.kind === "unchanged") {
		return { outcome: "needs_you", reason: "no_change", detail: "the test step wrote no test" };
	}
	const stray = wrote.changed.find((path) => !isTestFile(path));
	if (stray !== undefined) {
		return {
			outcome: "needs_you",
			reason: "refused_path",
			detail: `the test step changed a file that is not a test: ${stray}`,
		};
	}
	const red = await ctx.check();
	if (red.passed) {
		const notReproduced: Decision = {
			outcome: "needs_you",
			reason: "unverified",
			detail: "the new test passes on the current code: the bug was not reproduced",
		};
		return notReproduced;
	}
	// The red test is what proves the fix, so no later call may touch it.
	const fix = { instruction: FIX_INSTRUCTION, locked: wrote.changed };
	const stopped = await attempts(ctx, fix, red.failed, FIX_DETAILS);
	if (stopped !== undefined) return stopped;
	return reviewRound(ctx, fix, FIX_DETAILS);
};
