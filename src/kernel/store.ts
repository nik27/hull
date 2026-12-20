import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { ownerAlive, ownerIsDead, startOf as psStartOf, type StartOf } from "./docker/owner.ts";
import type { RunId } from "./docker/spec.ts";
import type { SecretMatcher } from "./leak.ts";
import type { Report } from "./report.ts";
import type { Finding } from "./review.ts";
import { removeTree } from "./snapshot.ts";

export type Outcome = "delivered" | "needs_you" | "failed" | "stopped";

export type NeedsYou =
	| "spend_cap"
	| "refused_path"
	| "deps_changed"
	/** What verify runs, or a path the pipeline locked. */
	| "checks_changed"
	| "no_change"
	| "verify_red"
	| "report_blocked"
	| "turn_cap"
	| "token_leak"
	/** A pipeline said delivered for a commit no check passed. */
	| "unverified"
	/** Subscription mode: the plan's usage limit (a 429). */
	| "usage_limit"
	/** Blocking review findings the fix round did not settle. */
	| "review_blocking"
	/** The reviewer left no valid review. */
	| "review_failed";

export type Failure =
	| "input_refused"
	| "config"
	| "setup_failed"
	| "setup_changed"
	| "agent_failed"
	| "agent_timeout"
	| "result_refused"
	| "run_wall"
	/** `hull/<id>` no longer pointed where hull left it. */
	| "branch_moved"
	/** Derived on read, never written. */
	| "owner_gone"
	| "error";

export interface CommandFailed {
	readonly step: "setup" | "verify";
	readonly command: string;
	readonly code: number;
	readonly timedOut: boolean;
	/** Untrusted. */
	readonly stdoutTail: string;
	/** Untrusted. */
	readonly stderrTail: string;
}

/** Summed over the run's metered requests. */
export interface Tokens {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
}

/** How an agent or review call came out. */
export type CallEnded =
	| "commit"
	| "unchanged"
	| "findings"
	| "none"
	| "ended"
	| "stopped"
	| "error";

/** One `ctx.agent()` or `ctx.review()`, as the kernel metered it. */
export interface CallRecord {
	/** 1-based over the run. */
	readonly n: number;
	readonly kind: "agent" | "review";
	/** 1-based among calls of its kind. */
	readonly attempt: number;
	readonly model: string;
	readonly effort?: string;
	readonly startedAt: string;
	readonly endedAt: string;
	/** Micro-dollars over every proxy the call started, as the proxy metered it. */
	readonly spent: number;
	readonly tokens: Tokens;
	/** Times the call ran again after an API or peer failure. */
	readonly infraRetries: number;
	/** From the agent's stream: untrusted numbers, never summed into `spent`. */
	readonly turns?: number;
	readonly estimatedUsd?: number;
	readonly ended: CallEnded;
	/** A review's, when it read one. */
	readonly findings?: number;
	readonly blocking?: number;
}

/** `run.json`. Written only by the run's own process. Holds no key or token. */
export interface RunRecord {
	readonly id: RunId;
	readonly state: "running" | "ended";
	readonly outcome?: Outcome;
	readonly reason?: NeedsYou | Failure;
	/** Untrusted: a path, or what a tool said. */
	readonly detail?: string;
	/** `pid.start` of the process that runs it. */
	readonly owner: string;
	readonly startedAt: string;
	readonly endedAt?: string;
	/** Untrusted. */
	readonly task: string;
	/** From `--context`; fenced into every brief as quoted material. Untrusted. */
	readonly context?: string;
	/** Absent for the default. */
	readonly pipeline?: string;
	readonly repo: string;
	readonly ref: string;
	readonly base?: string;
	readonly model: string;
	readonly effort?: string;
	/** Absent for an API key, metered at the proxy. A subscription run has no dollar cap. */
	readonly auth?: "subscription";
	readonly capUsd: number;
	/** In micro-dollars, as the proxy metered it. */
	readonly spent: number;
	readonly tokens?: Tokens;
	/** Each finished agent and review call; their `spent` sums to the run's. Absent before 0.4. */
	readonly calls?: readonly CallRecord[];
	readonly commit?: string;
	readonly branch?: string;
	/** Untrusted. */
	readonly report?: Report;
	/** Untrusted. */
	readonly changed?: readonly string[];
	readonly changedMore?: number;
	readonly failed?: CommandFailed;
	/** The last review, blocking findings first. */
	readonly review?: { readonly commit: string; readonly findings: readonly Finding[] };
	/** The last delivery as a pull request, written after the run ended. */
	readonly delivery?: PullRequestDelivery;
}

export interface PullRequestDelivery {
	/** The delivery's name. */
	readonly to: string;
	readonly at: string;
	readonly base?: string;
	readonly url?: string;
	readonly number?: number;
	readonly draft?: boolean;
	/** Why it failed; the run stays delivered. */
	readonly error?: string;
}

/** `text` may hold untrusted parts. */
export interface RunEvent {
	readonly at: string;
	readonly step: string;
	readonly text: string;
	/** The agent or review call it happened in. */
	readonly call?: number;
}

export const RUN_FILE = "run.json";
export const EVENTS_FILE = "events.ndjson";
/** Copies and the host repository; removed after the run. */
export const SCRATCH_DIR = "scratch";
/** Ids read in are checked against it, so none walks out of the store. */
const ID = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

/** `~/.hull`, or `HULL_HOME`. */
export function hullHome(env: Readonly<Record<string, string | undefined>>): string {
	const home = env.HULL_HOME;
	if (home !== undefined && home !== "") return path.resolve(home);
	return path.join(homedir(), ".hull");
}

export const runsDir = (home: string): string => path.join(home, "runs");

/** `YYYYMMDD-HHMMSS-xxxx` UTC: sorts by start, and is a valid branch name. */
export function newRunId(now: Date = new Date(), random: Uint8Array = randomBytes(2)): RunId {
	const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
	return `${stamp}-${Buffer.from(random.subarray(0, 2)).toString("hex")}`;
}

export const isRunId = (id: string): boolean => ID.test(id);

export class UnknownRun extends Error {
	constructor(id: string) {
		super(`no run ${JSON.stringify(id)}`);
		this.name = "UnknownRun";
	}
}

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

function runDir(home: string, id: string): string {
	if (!isRunId(id)) throw new UnknownRun(id);
	return path.join(runsDir(home), id);
}

/** Rename, so a reader sees the old record or the new one. */
function writeRecord(dir: string, record: RunRecord): void {
	const temporary = path.join(dir, `.${RUN_FILE}.${process.pid}`);
	writeFileSync(temporary, `${JSON.stringify(record, null, "\t")}\n`, { mode: 0o600 });
	renameSync(temporary, path.join(dir, RUN_FILE));
}

/** Written only by the process that runs it. */
export interface RunFiles {
	readonly dir: string;
	readonly record: () => RunRecord;
	/** Strings that hold the secret are redacted. */
	update(change: Partial<RunRecord>): RunRecord;
	event(step: string, text: string, at?: Date, call?: number): RunEvent;
	/** `value` with the secret redacted from every string. */
	clean<T>(value: T): T;
	/** Whether the secret was ever redacted. */
	leaked(): boolean;
	/** What it redacts, if anything. */
	readonly secret?: SecretMatcher;
}

/** The run's directory must be new. With `secret`, nothing holding it is written. */
export function createRun(home: string, record: RunRecord, secret?: SecretMatcher): RunFiles {
	const dir = runDir(home, record.id);
	let leaked = false;
	const clean = <T>(value: T): T => {
		if (secret === undefined) return value;
		if (typeof value === "string") {
			if (!secret.inText(value)) return value;
			leaked = true;
			return secret.redact(value) as T;
		}
		if (Array.isArray(value)) return value.map(clean) as T;
		if (typeof value === "object" && value !== null) {
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [key, clean(item)]),
			) as T;
		}
		return value;
	};
	mkdirSync(runsDir(home), { recursive: true, mode: 0o700 });
	mkdirSync(dir, { mode: 0o700 });
	let current = clean(record);
	writeRecord(dir, current);
	writeFileSync(path.join(dir, EVENTS_FILE), "", { mode: 0o600, flag: "wx" });
	return {
		dir,
		record: () => current,
		update(change) {
			current = { ...current, ...clean(change) };
			writeRecord(dir, current);
			return current;
		},
		clean,
		leaked: () => leaked,
		...(secret !== undefined && { secret }),
		event(step, text, at = new Date(), call) {
			const event: RunEvent = {
				at: at.toISOString(),
				step: clean(step),
				text: clean(text),
				...(call !== undefined && { call }),
			};
			appendFileSync(path.join(dir, EVENTS_FILE), `${JSON.stringify(event)}\n`);
			return event;
		},
	};
}

type Check = (value: unknown) => boolean;

const isText = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => Number.isFinite(value);
const isFlag = (value: unknown): boolean => typeof value === "boolean";
const isDate = (value: unknown): boolean => isText(value) && !Number.isNaN(Date.parse(value));
const optional =
	(check: Check): Check =>
	(value) =>
		value === undefined || check(value);
const oneOf =
	(...allowed: readonly string[]): Check =>
	(value) =>
		isText(value) && allowed.includes(value);
const listOf =
	(check: Check): Check =>
	(value) =>
		Array.isArray(value) && value.every(check);
/** An object whose every field in `checks` passes. */
const fields =
	(checks: Readonly<Record<string, Check>>): Check =>
	(value) => {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
		const object = value as Readonly<Record<string, unknown>>;
		return Object.entries(checks).every(([key, check]) => check(object[key]));
	};

const isTokens = fields({
	input: isNumber,
	output: isNumber,
	cacheRead: isNumber,
	cacheWrite: isNumber,
});

const isCall = fields({
	n: isNumber,
	kind: oneOf("agent", "review"),
	attempt: isNumber,
	model: isText,
	effort: optional(isText),
	startedAt: isDate,
	endedAt: isDate,
	spent: isNumber,
	tokens: isTokens,
	infraRetries: isNumber,
	turns: optional(isNumber),
	estimatedUsd: optional(isNumber),
	ended: isText,
	findings: optional(isNumber),
	blocking: optional(isNumber),
});

/** Every field `ls`, `show`, `stats` and `--json` read, with its type. */
const isRecord = fields({
	id: (value) => isText(value) && isRunId(value),
	state: oneOf("running", "ended"),
	outcome: optional(oneOf("delivered", "needs_you", "failed", "stopped")),
	reason: optional(isText),
	detail: optional(isText),
	owner: isText,
	startedAt: isDate,
	endedAt: optional(isDate),
	task: isText,
	context: optional(isText),
	pipeline: optional(isText),
	repo: isText,
	ref: isText,
	base: optional(isText),
	model: isText,
	effort: optional(isText),
	auth: optional(oneOf("subscription")),
	capUsd: isNumber,
	spent: isNumber,
	tokens: optional(isTokens),
	calls: optional(listOf(isCall)),
	commit: optional(isText),
	branch: optional(isText),
	report: optional(
		fields({
			status: isText,
			summary: isText,
			assumptions: listOf(isText),
			problem: optional(isText),
		}),
	),
	changed: optional(listOf(isText)),
	changedMore: optional(isNumber),
	failed: optional(
		fields({
			step: isText,
			command: isText,
			code: isNumber,
			timedOut: isFlag,
			stdoutTail: isText,
			stderrTail: isText,
		}),
	),
	review: optional(
		fields({
			commit: isText,
			findings: listOf(
				fields({
					severity: isText,
					title: isText,
					detail: isText,
					path: optional(isText),
					line: optional(isNumber),
				}),
			),
		}),
	),
	delivery: optional(
		fields({
			to: isText,
			at: isDate,
			base: optional(isText),
			url: optional(isText),
			number: optional(isNumber),
			draft: optional(isFlag),
			error: optional(isText),
		}),
	),
});

const isEvent = fields({ at: isDate, step: isText, text: isText, call: optional(isNumber) });

/** A record with any field missing or of the wrong type is unreadable. */
function parseRecord(text: string): RunRecord | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return isRecord(value) ? (value as RunRecord) : undefined;
	} catch {
		return undefined;
	}
}

/** A running record whose process is gone reads as failed; the file stays as its owner wrote it. */
export function settled(record: RunRecord, start: StartOf = psStartOf): RunRecord {
	if (record.state !== "running") return record;
	// An owner that is no `pid.start` counts as gone.
	if (ownerAlive(record.owner, start)) return record;
	return { ...record, state: "ended", outcome: "failed", reason: "owner_gone" };
}

export function readRecord(home: string, id: string): RunRecord | undefined {
	let text: string;
	try {
		text = readFileSync(path.join(runDir(home, id), RUN_FILE), "utf8");
	} catch (error) {
		if (error instanceof UnknownRun || isMissing(error)) return undefined;
		throw error;
	}
	return parseRecord(text);
}

/** Only the owner: a record unreadable for anything else still says whose its scratch is. */
function readOwner(home: string, id: string): string | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(path.join(runDir(home, id), RUN_FILE), "utf8"));
		const owner = (value as { owner?: unknown } | null)?.owner;
		return isText(owner) ? owner : undefined;
	} catch {
		return undefined;
	}
}

/** Changes an ended run's record; only delivery does, after the run. */
export function updateEnded(home: string, id: string, change: Partial<RunRecord>): RunRecord {
	const record = readRecord(home, id);
	if (record === undefined) throw new UnknownRun(id);
	if (record.state !== "ended") throw new Error(`run ${id} has not ended`);
	const updated = { ...record, ...change };
	writeRecord(runDir(home, id), updated);
	return updated;
}

/** Newest first, and how many run directories held no readable record. */
export function scanRuns(home: string): { records: RunRecord[]; unreadable: number } {
	let names: string[];
	try {
		names = readdirSync(runsDir(home));
	} catch (error) {
		if (isMissing(error)) return { records: [], unreadable: 0 };
		throw error;
	}
	const ids = names.filter(isRunId).sort().reverse();
	const records = ids.flatMap((id) => readRecord(home, id) ?? []);
	return { records, unreadable: ids.length - records.length };
}

/** Newest first; unreadable runs left out. */
export const listRuns = (home: string): RunRecord[] => scanRuns(home).records;

/**
 * Removes the scratch directory (the agent's work and home, any planted token) of each run whose
 * owner is known dead: a killed hull process never removed its own. Records and events stay; a live,
 * unreadable or unknown owner is left alone, and so is a scratch directory that will not go.
 * Returns the swept ids.
 */
export function sweepScratch(
	home: string,
	isDead: (owner: string) => boolean = ownerIsDead,
): string[] {
	let names: string[];
	try {
		names = readdirSync(runsDir(home));
	} catch {
		return [];
	}
	return names.filter(isRunId).filter((id) => {
		const scratch = path.join(runDir(home, id), SCRATCH_DIR);
		try {
			if (lstatSync(scratch, { throwIfNoEntry: false }) === undefined) return false;
			const owner = readOwner(home, id);
			if (owner === undefined || !isDead(owner)) return false;
			removeTree(scratch);
			return true;
		} catch {
			return false;
		}
	});
}

/** From byte `offset`. A cut last line waits for the next read. */
export function readEvents(
	home: string,
	id: string,
	offset = 0,
): { events: RunEvent[]; next: number } {
	const file = path.join(runDir(home, id), EVENTS_FILE);
	let bytes: Buffer;
	try {
		bytes = readFileSync(file).subarray(offset);
	} catch (error) {
		if (isMissing(error)) return { events: [], next: offset };
		throw error;
	}
	const end = bytes.lastIndexOf(10) + 1;
	const events = bytes
		.subarray(0, end)
		.toString("utf8")
		.split("\n")
		.flatMap((line) => {
			try {
				const value: unknown = JSON.parse(line);
				return isEvent(value) ? [value as RunEvent] : [];
			} catch {
				return [];
			}
		});
	return { events, next: offset + end };
}
