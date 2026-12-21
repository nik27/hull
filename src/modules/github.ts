import type { Delivery, PullRequestText } from "../kernel/pipeline.ts";
import type { RunRecord } from "../kernel/store.ts";
import { codeBlock, safeText } from "../kernel/text.ts";

const TITLE_CHARS = 100;
/** Under GitHub's 65,536. */
const BODY_CHARS = 60_000;
const PART_CHARS = 8_000;

function cut(text: string, max: number): string {
	const chars = [...text];
	return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/** Untrusted text, fenced so it renders as written. */
const quoted = (text: string): string => codeBlock(cut(safeText(text), PART_CHARS));

export function pullRequestText(run: RunRecord): PullRequestText {
	const line =
		safeText(run.task)
			.split("\n")
			.find((part) => part.trim() !== "") ?? "";
	const title = `hull: ${cut(line.trim(), TITLE_CHARS)}`;
	const parts = [`Run \`${run.id}\` by hull. Verify passed on ${run.commit?.slice(0, 12) ?? "?"}.`];
	parts.push("### Task", quoted(run.task));
	const report = run.report;
	if (report !== undefined && report.summary.trim() !== "") {
		parts.push("### The agent's report", quoted(report.summary));
	}
	if (report !== undefined && report.assumptions.length > 0) {
		parts.push("### The agent's assumptions", quoted(report.assumptions.join("\n")));
	}
	if (run.changed !== undefined) {
		const more = run.changedMore ? ` and ${run.changedMore} more` : "";
		parts.push(`### Changed: ${run.changed.length} paths${more}`, quoted(run.changed.join("\n")));
	}
	const review = run.review;
	const findings = review?.findings ?? [];
	if (review !== undefined && findings.length > 0) {
		const blocking = findings.filter((finding) => finding.severity === "blocking").length;
		const fixed = review.commit === run.commit ? "" : ", before the fix round";
		const lines = findings.map((finding) => {
			const at =
				finding.path === undefined
					? ""
					: ` ${finding.path}${finding.line ? `:${finding.line}` : ""}`;
			return `${finding.severity}${at}: ${finding.title}\n  ${finding.detail}`;
		});
		parts.push(
			`### Review: ${findings.length} findings, ${blocking} blocking${fixed}`,
			quoted(lines.join("\n")),
		);
	}
	parts.push("The agent's text above is untrusted: read the diff, not the summary.");
	return { title, body: cut(parts.join("\n\n"), BODY_CHARS) };
}

/** A draft PR on GitHub. */
export const githubDelivery: Delivery = { name: "github", pullRequest: pullRequestText };
