import type { Report } from "./report.ts";
import type { Failure, NeedsYou, Outcome } from "./store.ts";

/** An unset fact was not checked. */
export interface Facts {
	/** Refused at the cap, or the meter reached it. */
	readonly spendCapped?: boolean;
	/** `turn_cap`: it stopped at `--max-turns`; its work is kept, unverified. */
	readonly agent?: "ok" | "turn_cap" | "failed" | "timeout";
	/** The first refused path. */
	readonly refused?: string | undefined;
	/** The first path that changes dependencies. */
	readonly deps?: string | undefined;
	readonly noChange?: boolean;
	readonly verifyFailed?: boolean;
	readonly report?: Report["status"];
}

export interface Decision {
	readonly outcome: Outcome;
	readonly reason?: NeedsYou | Failure;
	/** Untrusted. */
	readonly detail?: string;
}

const needsYou = (reason: NeedsYou, detail?: string): Decision => ({
	outcome: "needs_you",
	reason,
	...(detail !== undefined && { detail }),
});

/**
 * Worst first. An agent erroring after the cap refused it is `spend_cap`, not a failure. The report
 * can only make the outcome worse.
 */
export function decide(facts: Facts): Decision {
	if (facts.spendCapped) return needsYou("spend_cap");
	if (facts.agent === "turn_cap") return needsYou("turn_cap");
	if (facts.agent === "failed") return { outcome: "failed", reason: "agent_failed" };
	if (facts.agent === "timeout") return { outcome: "failed", reason: "agent_timeout" };
	if (facts.refused !== undefined) return needsYou("refused_path", facts.refused);
	if (facts.deps !== undefined) return needsYou("deps_changed", facts.deps);
	if (facts.noChange) return needsYou("no_change");
	if (facts.verifyFailed) return needsYou("verify_red");
	if (facts.report !== undefined && facts.report !== "done") return needsYou("report_blocked");
	return { outcome: "delivered" };
}

/** Verify runs only when it could still change the outcome. */
export function verifyCounts(facts: Facts): boolean {
	const { reason } = decide({ ...facts, verifyFailed: false });
	return reason === undefined || reason === "report_blocked";
}

export function exitCode(outcome: Outcome | undefined): number {
	if (outcome === "delivered") return 0;
	if (outcome === "needs_you") return 2;
	return 1;
}
