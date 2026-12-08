import type { CommandFailed, RunEvent, RunRecord } from "../kernel/store.ts";
import { safeText } from "../kernel/text.ts";

/** The most lines of a command's output `show` prints, from its end. */
const TAIL_LINES = 40;
const TASK_WIDTH = 60;

/** One line: no escape, control or direction character, and no line break. */
export const oneLine = (text: string): string => safeText(text).replace(/\s+/g, " ").trim();

/** Each line of untrusted text set in, so none reads as one of hull's own. */
function block(text: string, last?: number): string[] {
	let lines = safeText(text).replace(/\s+$/, "").split("\n");
	if (last !== undefined && lines.length > last) {
		lines = [`[${lines.length - last} lines before]`, ...lines.slice(-last)];
	}
	return lines.map((line) => `    │ ${line}`);
}

export const dollars = (micro: number): string => `$${(micro / 1_000_000).toFixed(2)}`;

/** `needs_you: verify_red`, or the state of a run still going. */
export function status(record: RunRecord): string {
	if (record.state === "running") return "running";
	return [record.outcome, record.reason].filter(Boolean).join(": ");
}

export function renderEvent(event: RunEvent): string {
	const time = event.at.slice(11, 19);
	return `${time}  ${oneLine(event.step).padEnd(7)} ${oneLine(event.text)}\n`;
}

/** `hull ls`: one line per run, as given. */
export function renderList(records: readonly RunRecord[]): string {
	if (records.length === 0) return "no runs\n";
	const width = Math.max(...records.map((record) => status(record).length));
	return records
		.map((record) => {
			const task = oneLine(record.task);
			const cut = task.length > TASK_WIDTH ? `${task.slice(0, TASK_WIDTH - 1)}…` : task;
			return `${record.id}  ${status(record).padEnd(width)}  ${dollars(record.spent).padStart(6)}  ${cut}\n`;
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

/** `hull show`: the run's record. Everything an agent, a command or a person wrote is cleaned. */
export function renderRun(record: RunRecord): string {
	const lines = [`run       ${record.id}`, `outcome   ${status(record)}`];
	if (record.detail !== undefined) lines.push(...block(record.detail));
	lines.push("task", ...block(record.task));
	const base = record.base === undefined ? "" : ` (${record.base.slice(0, 12)})`;
	lines.push(`repo      ${oneLine(record.repo)} at ${oneLine(record.ref)}${base}`);
	const effort = record.effort === undefined ? "" : ` (${oneLine(record.effort)})`;
	lines.push(`model     ${oneLine(record.model)}${effort}`);
	if (record.branch !== undefined) {
		const verified = record.outcome === "delivered" ? "" : " (unverified)";
		lines.push(`branch    ${oneLine(record.branch)}${verified}`);
	}
	let spend = `spend     ${dollars(record.spent)} of ${dollars(record.capUsd * 1_000_000)}`;
	if (record.tokens !== undefined) {
		const { input, output, cacheRead, cacheWrite } = record.tokens;
		spend += ` · tokens in ${input}, out ${output}, cache read ${cacheRead}, cache write ${cacheWrite}`;
	}
	lines.push(spend);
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
	if (record.failed !== undefined) lines.push(...failedLines(record.failed));
	return `${lines.join("\n")}\n`;
}
