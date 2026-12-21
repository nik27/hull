import type { Finding } from "../kernel/review.ts";
import type { CallRecord, CommandFailed, RunEvent, RunRecord } from "../kernel/store.ts";
import { byteLength, safeText } from "../kernel/text.ts";

/** From the end of a command's output. */
const TAIL_LINES = 40;
const TASK_WIDTH = 60;

/** No escape, control or direction character, and no line break. */
export const oneLine = (text: string): string => safeText(text).replace(/\s+/g, " ").trim();

/** Indents untrusted text, so no line reads as hull's own. */
function block(text: string, last?: number): string[] {
	let lines = safeText(text).replace(/\s+$/, "").split("\n");
	if (last !== undefined && lines.length > last) {
		lines = [`[${lines.length - last} lines before]`, ...lines.slice(-last)];
	}
	return lines.map((line) => `    │ ${line}`);
}

export const dollars = (micro: number): string => `$${(micro / 1_000_000).toFixed(2)}`;

/** E.g. `1m 31s`, or `13s`. */
export function duration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	const minutes = Math.floor(seconds / 60);
	return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

/** One agent or review call: what it was, how long, what it cost and how it ended. */
export function callLine(call: CallRecord, metered: boolean): string {
	const effort = call.effort === undefined ? "" : ` (${call.effort})`;
	const parts = [
		`${call.kind} ${call.attempt}`,
		`${call.model}${effort}`,
		duration(Date.parse(call.endedAt) - Date.parse(call.startedAt)),
		metered ? dollars(call.spent) : "not metered",
	];
	if (call.turns !== undefined) parts.push(`${call.turns} turns`);
	parts.push(
		call.findings === undefined
			? call.ended
			: `${call.findings} findings, ${call.blocking ?? 0} blocking`,
	);
	if (call.infraRetries > 0) {
		parts.push(`${call.infraRetries} infra ${call.infraRetries === 1 ? "retry" : "retries"}`);
	}
	return `  ${String(call.n).padStart(2)}  ${parts.map(oneLine).join(" · ")}`;
}

/** E.g. `needs_you: verify_red`, or the state of a running run. */
export function status(record: RunRecord): string {
	if (record.state === "running") return "running";
	return [record.outcome, record.reason].filter(Boolean).join(": ");
}

/** Unverified unless the run delivered. */
export const branchText = ({ branch, outcome }: RunRecord): string | undefined =>
	branch === undefined
		? undefined
		: `${oneLine(branch)}${outcome === "delivered" ? "" : " (unverified)"}`;

export function renderEvent(event: RunEvent): string {
	const time = event.at.slice(11, 19);
	return `${time}  ${oneLine(event.step).padEnd(7)} ${oneLine(event.text)}\n`;
}

/** `hull ls`: one line per run. */
export function renderList(records: readonly RunRecord[]): string {
	if (records.length === 0) return "no runs\n";
	const width = Math.max(...records.map((record) => status(record).length));
	return records
		.map((record) => {
			const task = oneLine(record.task);
			const cut = task.length > TASK_WIDTH ? `${task.slice(0, TASK_WIDTH - 1)}…` : task;
			const spend = record.auth === "subscription" ? "—" : dollars(record.spent);
			return `${record.id}  ${status(record).padEnd(width)}  ${spend.padStart(6)}  ${cut}\n`;
		})
		.join("");
}

function failedLines(failed: CommandFailed): string[] {
	const ended = failed.timedOut ? "timed out" : `exited ${failed.code}`;
	const lines = [`${failed.step}    ${ended}:`, ...block(failed.command)];
	if (failed.stdoutTail.trim() !== "")
		lines.push("stdout", ...block(failed.stdoutTail, TAIL_LINES));
	if (failed.stderrTail.trim() !== "")
		lines.push("stderr", ...block(failed.stderrTail, TAIL_LINES));
	return lines;
}

function reviewLines(review: NonNullable<RunRecord["review"]>): string[] {
	const blocking = review.findings.filter((finding) => finding.severity === "blocking").length;
	const lines = [
		`review    ${review.findings.length} findings, ${blocking} blocking, on ${oneLine(review.commit).slice(0, 12)}`,
	];
	for (const finding of review.findings) lines.push(...findingLines(finding));
	return lines;
}

function findingLines(finding: Finding): string[] {
	const severity = finding.severity === "blocking" ? "blocking" : "note";
	const line = finding.line === undefined ? "" : `:${finding.line}`;
	const where = finding.path === undefined ? "" : ` ${oneLine(finding.path)}${line}`;
	return [`  ${severity}${where}`, ...block(finding.title), ...block(finding.detail)];
}

/** `hull show`. Everything an agent, command or person wrote is cleaned. */
export function renderRun(record: RunRecord): string {
	const lines = [`run       ${record.id}`, `outcome   ${status(record)}`];
	if (record.detail !== undefined) lines.push(...block(record.detail));
	lines.push("task", ...block(record.task));
	if (record.context !== undefined) {
		lines.push(`context   ${byteLength(record.context)} bytes, quoted to the agent`);
	}
	if (record.pipeline !== undefined) lines.push(`pipeline  ${oneLine(record.pipeline)}`);
	const base = record.base === undefined ? "" : ` (${record.base.slice(0, 12)})`;
	lines.push(`repo      ${oneLine(record.repo)} at ${oneLine(record.ref)}${base}`);
	const effort = record.effort === undefined ? "" : ` (${oneLine(record.effort)})`;
	lines.push(`model     ${oneLine(record.model)}${effort}`);
	const branch = branchText(record);
	if (branch !== undefined) lines.push(`branch    ${branch}`);
	const pr = record.delivery;
	if (pr?.url !== undefined) {
		lines.push(`pr        ${oneLine(pr.url)}${pr.draft ? " (draft)" : ""}`);
	}
	if (pr?.error !== undefined) {
		const label = pr.url === undefined ? "pr        " : "          ";
		lines.push(`${label}failed; hull deliver ${record.id} tries again`, ...block(pr.error));
	}
	let spend =
		record.auth === "subscription"
			? "spend     subscription, not metered"
			: `spend     ${dollars(record.spent)} of ${dollars(record.capUsd * 1_000_000)}`;
	if (record.tokens !== undefined) {
		const { input, output, cacheRead, cacheWrite } = record.tokens;
		spend += ` · tokens in ${input}, out ${output}, cache read ${cacheRead}, cache write ${cacheWrite}`;
	}
	lines.push(spend);
	if (Array.isArray(record.calls) && record.calls.length > 0) {
		lines.push(
			"calls",
			...record.calls.map((call) => callLine(call, record.auth !== "subscription")),
		);
	}
	if (record.report !== undefined) {
		lines.push(`report    ${record.report.status}`);
		if (record.report.summary !== "") lines.push(...block(record.report.summary));
		for (const assumption of record.report.assumptions) {
			lines.push("assumes", ...block(assumption));
		}
	}
	if (record.changed !== undefined) {
		const more = record.changedMore ? ` and ${record.changedMore} more` : "";
		lines.push(`changed   ${record.changed.length} paths${more}`);
		lines.push(...record.changed.map((file) => `    ${oneLine(file)}`));
	}
	if (record.review !== undefined) lines.push(...reviewLines(record.review));
	if (record.failed !== undefined) lines.push(...failedLines(record.failed));
	return `${lines.join("\n")}\n`;
}
