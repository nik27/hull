import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { cleanText } from "./text.ts";

/** Where the agent container has its out directory, and the report in it. */
export const OUT_DIR = "/hull/out";
export const REPORT_PATH = `${OUT_DIR}/report.json`;

export const MAX_REPORT_BYTES = 8 * 1024;
const MAX_SUMMARY = 2000;
const MAX_ASSUMPTION = 500;
const MAX_ASSUMPTIONS = 5;
const STATUSES = ["done", "partial", "blocked"] as const;

/** Why a report was not taken as written. It then reads as `blocked`. */
export type ReportProblem = "not_a_file" | "unreadable" | "too_large" | "invalid";

export interface Report {
	readonly status: (typeof STATUSES)[number];
	/** Cleaned, but the agent's words: untrusted. */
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

/** A text field, cleaned, or `undefined` when it breaks its rule. */
function textOf(value: unknown, max: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const clean = cleanText(value);
	return clean.trim() === "" || clean.length > max ? undefined : clean;
}

/** Checks a report's bytes. Anything but a valid report is `blocked`. */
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

/** The agent runs as the host's user, so it can take the host's right to read away. */
const unreadable = (error: unknown) =>
	["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");

/**
 * Reads `report.json` from the host directory that was the agent's out directory. Only once its
 * container is gone: nothing may still write there. Follows no link and blocks on nothing.
 */
export async function readReport(outDir: string): Promise<Report> {
	const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(path.join(outDir, "report.json"), flags);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT") return MISSING;
		if (code === "ELOOP" || code === "EMLINK" || code === "ENXIO") return refused("not_a_file");
		if (unreadable(error)) return refused("unreadable");
		throw error;
	}
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) return refused("not_a_file");
		if (stat.size > MAX_REPORT_BYTES) return refused("too_large");
		const buffer = Buffer.alloc(MAX_REPORT_BYTES + 1);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		return parseReport(buffer.subarray(0, bytesRead));
	} catch (error) {
		if (unreadable(error)) return refused("unreadable");
		throw error;
	} finally {
		await handle.close();
	}
}
