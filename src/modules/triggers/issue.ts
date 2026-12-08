import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Runs a program with an argument array; the tests replace it. */
export type Spawn = (
	file: string,
	args: readonly string[],
) => { readonly status: number; readonly stdout: string };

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

/** Quoted material for `--context`: the only place the issue's text goes. */
export function contextText(issue: Issue): string {
	return `Issue title: ${issue.title}\nIssue URL: ${issue.url}\n\n${issue.body}\n`;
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

/** Returns hull's exit code; 1 when the arguments or the issue are refused. */
export function trigger(
	argv: readonly string[],
	spawn: Spawn,
	err: (text: string) => void = () => {},
): number {
	const args = parseArgs(argv);
	if (args === undefined) {
		err("usage: node src/modules/triggers/issue.ts <issue-number> [--deliver <name>]");
		return 1;
	}
	const viewed = spawn("gh", ghArgs(args.issue));
	const issue = viewed.status === 0 ? readIssue(viewed.stdout, args.issue) : undefined;
	if (issue === undefined) {
		err(`could not read issue #${args.issue}`);
		return 1;
	}
	const dir = mkdtempSync(join(tmpdir(), "hull-issue-"));
	try {
		const file = join(dir, "issue.md");
		writeFileSync(file, contextText(issue), { mode: 0o600 });
		return spawn("hull", hullArgs(args, file)).status;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const realSpawn: Spawn = (file, args) => {
	const done = spawnSync(file, args, {
		encoding: "utf8",
		stdio: file === "hull" ? ["inherit", "inherit", "inherit"] : ["ignore", "pipe", "inherit"],
	});
	return { status: done.status ?? 1, stdout: done.stdout ?? "" };
};

if (import.meta.main) {
	process.exitCode = trigger(process.argv.slice(2), realSpawn, (t) => console.error(t));
}
