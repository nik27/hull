import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { startOf as psStartOf, type StartOf } from "./docker/owner.ts";
import type { RunId } from "./docker/spec.ts";
import type { Report } from "./report.ts";

export type Outcome = "delivered" | "needs_you" | "failed" | "stopped";

/** Why a run ended `needs_you`. */
export type NeedsYou =
	| "spend_cap"
	| "refused_path"
	| "deps_changed"
	| "no_change"
	| "verify_red"
	| "report_blocked";

/** Why a run ended `failed`. */
export type Failure =
	| "input_refused"
	| "config"
	| "setup_failed"
	| "setup_changed"
	| "agent_failed"
	| "agent_timeout"
	| "result_refused"
	| "run_wall"
	/** Owned by a process that is gone. Only ever read, never written. */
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

/** In tokens, summed over the run's metered requests. */
export interface Tokens {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
}

/** `run.json`. Written by the run's own process only. Holds no key or token. */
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
	readonly repo: string;
	readonly ref: string;
	readonly base?: string;
	readonly model: string;
	readonly effort?: string;
	readonly capUsd: number;
	/** In micro-dollars, as the proxy metered it. */
	readonly spent: number;
	readonly tokens?: Tokens;
	readonly commit?: string;
	readonly branch?: string;
	/** Untrusted. */
	readonly report?: Report;
	/** Untrusted. */
	readonly changed?: readonly string[];
	readonly changedMore?: number;
	readonly failed?: CommandFailed;
}

/** One line of `events.ndjson`. The text may hold untrusted parts. */
export interface RunEvent {
	readonly at: string;
	readonly step: string;
	readonly text: string;
}

export const RUN_FILE = "run.json";
export const EVENTS_FILE = "events.ndjson";
/** What a run makes and removes again: copies, the host's repository. */
export const SCRATCH_DIR = "scratch";
/** A run id of `newRunId`. Read ids are checked against it, so none walks out of the store. */
const ID = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

/** `~/.hull`, or `HULL_HOME`. */
export function hullHome(env: Readonly<Record<string, string | undefined>>): string {
	const home = env.HULL_HOME;
	if (home !== undefined && home !== "") return path.resolve(home);
	return path.join(homedir(), ".hull");
}

export const runsDir = (home: string): string => path.join(home, "runs");

/** `YYYYMMDD-HHMMSS-xxxx` in UTC: sorts by start, and is a valid branch name and run id. */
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

function runDir(home: string, id: string): string {
	if (!isRunId(id)) throw new UnknownRun(id);
	return path.join(runsDir(home), id);
}

/** Replaces `run.json` whole, so a reader sees the old record or the new one. */
function writeRecord(dir: string, record: RunRecord): void {
	const temporary = path.join(dir, `.${RUN_FILE}.${process.pid}`);
	writeFileSync(temporary, `${JSON.stringify(record, null, "\t")}\n`, { mode: 0o600 });
	renameSync(temporary, path.join(dir, RUN_FILE));
}

/** A run's files, written by the one process that runs it. */
export interface RunFiles {
	readonly dir: string;
	readonly record: () => RunRecord;
	update(change: Partial<RunRecord>): RunRecord;
	event(step: string, text: string, at?: Date): RunEvent;
}

/** Makes the run's directory, which must be new, and its first record. */
export function createRun(home: string, record: RunRecord): RunFiles {
	const dir = runDir(home, record.id);
	mkdirSync(runsDir(home), { recursive: true, mode: 0o700 });
	mkdirSync(dir, { mode: 0o700 });
	let current = record;
	writeRecord(dir, current);
	writeFileSync(path.join(dir, EVENTS_FILE), "", { mode: 0o600, flag: "wx" });
	return {
		dir,
		record: () => current,
		update(change) {
			current = { ...current, ...change };
			writeRecord(dir, current);
			return current;
		},
		event(step, text, at = new Date()) {
			const event = { at: at.toISOString(), step, text };
			appendFileSync(path.join(dir, EVENTS_FILE), `${JSON.stringify(event)}\n`);
			return event;
		},
	};
}

function parseRecord(text: string): RunRecord | undefined {
	try {
		const value = JSON.parse(text) as Partial<RunRecord>;
		if (typeof value !== "object" || value === null) return undefined;
		if (typeof value.id !== "string" || !isRunId(value.id)) return undefined;
		if (value.state !== "running" && value.state !== "ended") return undefined;
		const texts = [value.owner, value.startedAt, value.task, value.repo, value.ref, value.model];
		if (texts.some((text) => typeof text !== "string")) return undefined;
		if (!Number.isFinite(value.capUsd) || !Number.isFinite(value.spent)) return undefined;
		return value as RunRecord;
	} catch {
		return undefined;
	}
}

/**
 * The record as it stands: a run still marked running whose process is gone failed. The file is
 * left as it is; only its own process writes it.
 */
export function settled(record: RunRecord, start: StartOf = psStartOf): RunRecord {
	if (record.state !== "running") return record;
	const match = /^([1-9]\d*)\.([0-9a-f]+)$/.exec(record.owner);
	if (match && start(Number(match[1])) === match[2]) return record;
	return { ...record, state: "ended", outcome: "failed", reason: "owner_gone" };
}

/** The run's record as written, or `undefined` when there is none. */
export function readRecord(home: string, id: string): RunRecord | undefined {
	let text: string;
	try {
		text = readFileSync(path.join(runDir(home, id), RUN_FILE), "utf8");
	} catch (error) {
		if (error instanceof UnknownRun) return undefined;
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	return parseRecord(text);
}

/** Every readable run, newest first. */
export function listRuns(home: string): RunRecord[] {
	let names: string[];
	try {
		names = readdirSync(runsDir(home));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	return names
		.filter(isRunId)
		.sort()
		.reverse()
		.flatMap((id) => readRecord(home, id) ?? []);
}

/** Events from byte `offset` on, and where the next read starts. A cut last line waits. */
export function readEvents(
	home: string,
	id: string,
	offset = 0,
): { events: RunEvent[]; next: number } {
	const file = path.join(runDir(home, id), EVENTS_FILE);
	let fd: number;
	try {
		fd = openSync(file, "r");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { events: [], next: offset };
		throw error;
	}
	const chunks: Buffer[] = [];
	try {
		const buffer = Buffer.alloc(64 * 1024);
		for (let at = offset; ; ) {
			const read = readSync(fd, buffer, 0, buffer.length, at);
			if (read === 0) break;
			chunks.push(Buffer.from(buffer.subarray(0, read)));
			at += read;
		}
	} finally {
		closeSync(fd);
	}
	const bytes = Buffer.concat(chunks);
	const end = bytes.lastIndexOf(10) + 1;
	const events = bytes
		.subarray(0, end)
		.toString("utf8")
		.split("\n")
		.flatMap((line) => {
			try {
				const value = JSON.parse(line) as RunEvent;
				return typeof value.step === "string" && typeof value.text === "string" ? [value] : [];
			} catch {
				return [];
			}
		});
	return { events, next: offset + end };
}
