import { OUT_DIR, type OutProblem, readOutFile, textOf } from "./report.ts";

export const REVIEW_PATH = `${OUT_DIR}/review.json`;
export const MAX_REVIEW_BYTES = 16 * 1024;
export const MAX_FINDINGS = 20;
const SEVERITIES = ["blocking", "non_blocking"] as const;
const MAX = { title: 200, detail: 1500, path: 300 } as const;
/** No file of a repository hull takes has this many lines. */
const MAX_LINE = 10_000_000;

/** Cleaned, but untrusted. */
export interface Finding {
	readonly severity: (typeof SEVERITIES)[number];
	readonly title: string;
	readonly detail: string;
	readonly path?: string;
	readonly line?: number;
}

/** `none`: the reviewer left no valid review, so nothing it found can be weighed. */
export type Review =
	| { readonly kind: "findings"; readonly findings: readonly Finding[] }
	| { readonly kind: "none"; readonly why: OutProblem | "invalid" };

function findingOf(value: unknown): Finding | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const { severity, title, detail, path, line, ...rest } = value as Record<string, unknown>;
	if (Object.keys(rest).length > 0) return undefined;
	const known = SEVERITIES.find((one) => one === severity);
	const said = textOf(title, MAX.title);
	const why = textOf(detail, MAX.detail);
	if (known === undefined || said === undefined || why === undefined) return undefined;
	const where = path === undefined ? undefined : textOf(path, MAX.path);
	if (path !== undefined && where === undefined) return undefined;
	if (line !== undefined && !(Number.isInteger(line) && (line as number) >= 1)) return undefined;
	if (line !== undefined && (line as number) > MAX_LINE) return undefined;
	return {
		severity: known,
		title: said,
		detail: why,
		...(where !== undefined && { path: where }),
		...(line !== undefined && { line: line as number }),
	};
}

/** Strict: one bad finding, an unknown key or too many findings make the whole review invalid. */
export function parseReview(bytes: Uint8Array): Review {
	const invalid: Review = { kind: "none", why: "invalid" };
	if (bytes.length > MAX_REVIEW_BYTES) return { kind: "none", why: "too_large" };
	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return invalid;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid;
	const { findings, ...rest } = value as Record<string, unknown>;
	if (Object.keys(rest).length > 0) return invalid;
	if (!Array.isArray(findings) || findings.length > MAX_FINDINGS) return invalid;
	const kept = findings.map(findingOf);
	if (kept.some((one) => one === undefined)) return invalid;
	return { kind: "findings", findings: kept as Finding[] };
}

/** Only once the reviewer's container is gone. */
export async function readReview(outDir: string): Promise<Review> {
	const read = await readOutFile(outDir, "review.json", MAX_REVIEW_BYTES);
	return typeof read === "string" ? { kind: "none", why: read } : parseReview(read);
}

/** A finding's path as the change names it: from the root, no `./` or `/workspace/`. */
export function repoPath(path: string): string {
	let at = path.trim();
	if (at.startsWith("/workspace/")) at = at.slice("/workspace/".length);
	while (at.startsWith("./")) at = at.slice(2);
	return at;
}

/**
 * A finding blocks only on a path the change touches; any other is non-blocking. Blocking ones
 * first.
 */
export function weigh(findings: readonly Finding[], changed: readonly string[]): Finding[] {
	const touched = new Set(changed);
	const weighed = findings.map((finding): Finding => {
		if (finding.severity !== "blocking") return finding;
		const on = finding.path === undefined ? undefined : repoPath(finding.path);
		return on !== undefined && touched.has(on) ? finding : { ...finding, severity: "non_blocking" };
	});
	return [
		...weighed.filter((one) => one.severity === "blocking"),
		...weighed.filter((one) => one.severity !== "blocking"),
	];
}
