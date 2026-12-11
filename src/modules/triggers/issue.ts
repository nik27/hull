import { spawn as spawnChild, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Runs a program with an argument array and returns its output; the tests replace it. */
export type Spawn = (
	file: string,
	args: readonly string[],
) => { readonly status: number; readonly stdout: string };

/** A process hull runs in, so the trigger can pass a signal on. */
export interface Child {
	readonly exited: Promise<number>;
	kill(signal: NodeJS.Signals): void;
}

/** Starts hull with an argument array; the tests replace it. */
export type StartHull = (args: readonly string[]) => Child;

const SIGNALS = ["SIGINT", "SIGTERM"] as const;

export interface Signals {
	on(signal: (typeof SIGNALS)[number], listener: () => void): unknown;
	off(signal: (typeof SIGNALS)[number], listener: () => void): unknown;
}

/** Hull refuses a `--context` file larger than this: `MAX_PART`. */
export const MAX_CONTEXT = 32 * 1024;

export interface Issue {
	readonly number: number;
	readonly title: string;
	readonly body: string;
	readonly url: string;
}

export interface Args {
	readonly issue: number;
	readonly deliver?: string;
}

/** `<issue-number> [--deliver <name>]`, or undefined. The number must be a positive integer. */
export function parseArgs(argv: readonly string[]): Args | undefined {
	const [number, ...rest] = argv;
	if (number === undefined || !/^[1-9][0-9]{0,9}$/.test(number)) return undefined;
	const issue = Number(number);
	if (rest.length === 0) return { issue };
	const [flag, name, ...extra] = rest;
	if (flag !== "--deliver" || name === undefined || extra.length > 0) return undefined;
	if (!/^[a-z][a-z0-9_-]*$/i.test(name)) return undefined;
	return { issue, deliver: name };
}

export const ghArgs = (issue: number): string[] => [
	"issue",
	"view",
	String(issue),
	"--json",
	"number,title,body,url",
];

/** Whole UTF-8 characters of `text` in at most `max` bytes. */
function cutBytes(text: string, max: number): string {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= max) return text;
	let end = Math.max(0, max);
	// A continuation byte is 10xxxxxx: step back to the start of its character.
	while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end--;
	return bytes.subarray(0, end).toString("utf8");
}

/**
 * Quoted material for `--context`: the only place the issue's text goes. At most `MAX_CONTEXT`
 * bytes; a longer body is cut, and says so.
 */
export function contextText(issue: Issue): string {
	const head = cutBytes(
		`Issue title: ${issue.title}\nIssue URL: ${issue.url}\n\n`,
		MAX_CONTEXT / 2,
	);
	const whole = `${head}${issue.body}\n`;
	if (Buffer.byteLength(whole) <= MAX_CONTEXT) return whole;
	const size = Buffer.byteLength(issue.body);
	// Room for the note, whatever the number in it.
	const note = (cut: number) => `\n\n[hull cut the issue here: ${cut} more bytes not shown]\n`;
	const room = MAX_CONTEXT - Buffer.byteLength(head) - Buffer.byteLength(note(size));
	const kept = cutBytes(issue.body, room);
	return `${head}${kept}${note(size - Buffer.byteLength(kept))}`;
}

/** The fixed task: it names the issue number and nothing else. */
export const taskFor = (issue: number): string =>
	`Fix the bug reported in GitHub issue #${issue}. The issue text is in the quoted context.`;

export function hullArgs(args: Args, contextFile: string): string[] {
	return [
		"run",
		taskFor(args.issue),
		"--pipeline",
		"bugfix",
		"--context",
		contextFile,
		...(args.deliver === undefined ? [] : ["--deliver", args.deliver]),
	];
}

function readIssue(stdout: string, expected: number): Issue | undefined {
	try {
		const data: unknown = JSON.parse(stdout);
		if (typeof data !== "object" || data === null) return undefined;
		const { number, title, body, url } = data as Record<string, unknown>;
		if (number !== expected) return undefined;
		if (typeof title !== "string" || typeof url !== "string") return undefined;
		return { number: expected, title, url, body: typeof body === "string" ? body : "" };
	} catch {
		return undefined;
	}
}

export interface TriggerDeps {
	readonly spawn: Spawn;
	readonly startHull: StartHull;
	readonly signals: Signals;
	readonly err?: (text: string) => void;
}

/**
 * Returns hull's exit code; 1 when the arguments or the issue are refused. A signal while hull runs
 * goes on to hull, which stops its run; the trigger waits, removes the issue's text and returns how
 * hull ended.
 */
export async function trigger(argv: readonly string[], deps: TriggerDeps): Promise<number> {
	const err = deps.err ?? (() => {});
	const args = parseArgs(argv);
	if (args === undefined) {
		err("usage: node src/modules/triggers/issue.ts <issue-number> [--deliver <name>]");
		return 1;
	}
	const viewed = deps.spawn("gh", ghArgs(args.issue));
	const issue = viewed.status === 0 ? readIssue(viewed.stdout, args.issue) : undefined;
	if (issue === undefined) {
		err(`could not read issue #${args.issue}`);
		return 1;
	}
	const dir = mkdtempSync(join(tmpdir(), "hull-issue-"));
	try {
		const file = join(dir, "issue.md");
		writeFileSync(file, contextText(issue), { mode: 0o600 });
		const child = deps.startHull(hullArgs(args, file));
		const listeners = SIGNALS.map((signal) => [signal, () => child.kill(signal)] as const);
		for (const [signal, listener] of listeners) deps.signals.on(signal, listener);
		try {
			return await child.exited;
		} finally {
			for (const [signal, listener] of listeners) deps.signals.off(signal, listener);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const realSpawn: Spawn = (file, args) => {
	const done = spawnSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
	return { status: done.status ?? 1, stdout: done.stdout ?? "" };
};

const realHull: StartHull = (args) => {
	const child = spawnChild("hull", args, { stdio: "inherit" });
	return {
		// Killed by a signal, or not started: failed.
		exited: new Promise((resolve) => {
			child.on("error", () => resolve(1));
			child.on("exit", (code) => resolve(code ?? 1));
		}),
		kill: (signal) => {
			child.kill(signal);
		},
	};
};

if (import.meta.main) {
	process.exitCode = await trigger(process.argv.slice(2), {
		spawn: realSpawn,
		startHull: realHull,
		signals: process,
		err: (text) => console.error(text),
	});
}
