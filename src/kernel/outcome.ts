import type { Report } from "./report.ts";
import type { Failure, NeedsYou, Outcome } from "./store.ts";

/** What a run found, step by step. A fact not set was not checked. */
export interface Facts {
	/** A step before the agent failed, or the run wall passed. */
	readonly failed?: { readonly reason: Failure; readonly detail?: string };
	/** The proxy refused a request at the cap, or the meter reached it. */
	readonly spendCapped?: boolean;
	readonly agent?: "ok" | "failed" | "timeout";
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
 * The outcome, worst first. An agent that ends in an error once the cap refused it was stopped by
 * the cap, so that is `spend_cap`, not a failure. The report can only make it worse.
 */
export function decide(facts: Facts): Decision {
	if (facts.failed) return { outcome: "failed", ...facts.failed };
	if (facts.spendCapped) return needsYou("spend_cap");
	if (facts.agent === "failed") return { outcome: "failed", reason: "agent_failed" };
	if (facts.agent === "timeout") return { outcome: "failed", reason: "agent_timeout" };
	if (facts.refused !== undefined) return needsYou("refused_path", facts.refused);
	if (facts.deps !== undefined) return needsYou("deps_changed", facts.deps);
	if (facts.noChange) return needsYou("no_change");
	if (facts.verifyFailed) return needsYou("verify_red");
	if (facts.report !== undefined && facts.report !== "done") return needsYou("report_blocked");
	return { outcome: "delivered" };
}

/** Whether verify could still change the outcome. When it cannot, it does not run. */
export function verifyCounts(facts: Facts): boolean {
	const { reason } = decide({ ...facts, verifyFailed: false });
	return reason === undefined || reason === "report_blocked";
}

/** What `hull run` exits with. */
export function exitCode(outcome: Outcome | undefined): number {
	if (outcome === "delivered") return 0;
	if (outcome === "needs_you") return 2;
	return 1;
}
