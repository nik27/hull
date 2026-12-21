import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { cleanText } from "./text.ts";

export const OUT_DIR = "/hull/out";
export const REPORT_PATH = `${OUT_DIR}/report.json`;

export const MAX_REPORT_BYTES = 8 * 1024;
const MAX_SUMMARY = 2000;
const MAX_ASSUMPTION = 500;
const MAX_ASSUMPTIONS = 5;
const STATUSES = ["done", "partial", "blocked"] as const;

/** The report then reads as `blocked`. */
export type ReportProblem = "not_a_file" | "unreadable" | "too_large" | "invalid";

export interface Report {
	readonly status: (typeof STATUSES)[number];
	/** Cleaned, but untrusted. */
	readonly summary: string;
	readonly assumptions: readonly string[];
	readonly problem?: ReportProblem;
}

const MISSING: Report = { status: "done", summary: "", assumptions: [] };
const SUMMARIES: Record<ReportProblem, string> = {
	not_a_file: "The report file was not a regular file.",
	unreadable: "The report file could not be read.",
	too_large: `The report file was over ${MAX_REPORT_BYTES} bytes.`,
	invalid: "The report file was not a valid report.",
};
const refused = (problem: ReportProblem): Report => ({
	status: "blocked",
	summary: SUMMARIES[problem],
	assumptions: [],
	problem,
});

/** `undefined` when it breaks its rule. */
export function textOf(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const clean = cleanText(value);
	return clean.trim() === "" || clean.length > max ? undefined : clean;
}

/** Anything but a valid report is `blocked`. */
export function parseReport(bytes: Uint8Array): Report {
	if (bytes.length > MAX_REPORT_BYTES) return refused("too_large");
	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return refused("invalid");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value))
		return refused("invalid");
	const { status, summary, assumptions = [], ...rest } = value as Record<string, unknown>;
	if (Object.keys(rest).length > 0) return refused("invalid");
	const known = STATUSES.find((one) => one === status);
	const said = textOf(summary, MAX_SUMMARY);
	if (known === undefined || said === undefined) return refused("invalid");
	if (!Array.isArray(assumptions) || assumptions.length > MAX_ASSUMPTIONS)
		return refused("invalid");
	const kept = assumptions.map((one) => textOf(one, MAX_ASSUMPTION));
	if (kept.some((one) => one === undefined)) return refused("invalid");
	return { status: known, summary: said, assumptions: kept as string[] };
}

/** The agent runs as the host's user, so it can revoke the host's read access. */
const unreadable = (error: unknown) =>
	["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");

/** What `readOutFile` found instead of a file's bytes. */
export type OutProblem = "missing" | ReportProblem;

/**
 * Only once the container is gone, so nothing writes there. Follows no link, never blocks, reads at
 * most `max` bytes.
 */
export async function readOutFile(
	outDir: string,
	name: string,
	max: number,
): Promise<Uint8Array | OutProblem> {
	const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(path.join(outDir, name), flags);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT") return "missing";
		if (code === "ELOOP" || code === "EMLINK" || code === "ENXIO") return "not_a_file";
		if (unreadable(error)) return "unreadable";
		throw error;
	}
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) return "not_a_file";
		if (stat.size > max) return "too_large";
		const buffer = Buffer.alloc(max + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		return buffer.subarray(0, bytesRead);
	} catch (error) {
		if (unreadable(error)) return "unreadable";
		throw error;
	} finally {
		await handle.close();
	}
}

/** Only once the container is gone. A missing report is `done`; any other problem `blocked`. */
export async function readReport(outDir: string): Promise<Report> {
	const read = await readOutFile(outDir, "report.json", MAX_REPORT_BYTES);
	if (read === "missing") return MISSING;
	return typeof read === "string" ? refused(read) : parseReport(read);
}
