import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

/**
 * Old tools' mistakes in objects that name no path, let through for a person's own history. Every
 * check of tree entries, `.git*` files and links stays an error.
 */
const LEGACY_FSCK = [
	"badDate",
	"badDateOverflow",
	"badEmail",
	"badName",
	"badTimezone",
	"missingAuthor",
	"missingCommitter",
	"missingEmail",
	"missingNameBeforeEmail",
	"missingSpaceBeforeDate",
	"missingSpaceBeforeEmail",
	"missingTagEntry",
	"missingTaggerEntry",
	"missingTypeEntry",
	"multipleAuthors",
	"zeroPaddedDate",
	"zeroPaddedFilemode",
] as const;

/** Settings a call may make itself. */
export interface GitSettings {
	readonly "core.bare"?: boolean;
	readonly "core.fileMode"?: boolean;
	readonly "core.ignoreCase"?: boolean;
	readonly "core.precomposeUnicode"?: boolean;
}

export interface GitCall {
	/** The repository. Git never looks for one itself. */
	readonly gitDir: string;
	readonly workTree?: string;
	/** An index file other than the repository's own. */
	readonly index?: string;
	readonly settings?: GitSettings;
	/** The tree attributes are read from, and nowhere else. */
	readonly attributes?: string;
	/** Lets through old mistakes in a person's own history; `strict` when left out. */
	readonly fsck?: "strict" | "legacy";
	readonly timeoutMs?: number;
	/** The most the command may write to stdout. */
	readonly maxBytes?: number;
	readonly stdin?: string;
	/** Author and committer of what the command makes. */
	readonly identity?: Identity;
}

export interface Identity {
	readonly name: string;
	readonly email: string;
	/** Whole seconds. */
	readonly at: Date;
}

export interface GitResult {
	readonly code: number;
	readonly stdout: Buffer;
	readonly stderr: string;
}

/** Runs one git command to its end. Rejects only when it cannot be run or passes a limit. */
export type Git = (args: readonly string[], call: GitCall) => Promise<GitResult>;

export class GitError extends Error {
	readonly result: GitResult;

	constructor(args: readonly string[], result: GitResult) {
		super(`git ${args[0]} exited ${result.code}: ${result.stderr.trim().slice(-2000)}`);
		this.name = "GitError";
		this.result = result;
	}
}

/** The command was ended: it took too long or wrote too much. */
export class GitLimitError extends Error {
	readonly limit: "time" | "output";

	constructor(args: readonly string[], limit: "time" | "output") {
		super(`git ${args[0]} passed its ${limit} limit`);
		this.name = "GitLimitError";
		this.limit = limit;
	}
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;

/** Every git process gets these and `PATH`, and nothing else of the host's environment. */
const ENV = {
	HOME: "/nonexistent",
	LC_ALL: "C",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_SYSTEM: "/dev/null",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_ATTR_NOSYSTEM: "1",
	GIT_ALLOW_PROTOCOL: "file",
	GIT_TERMINAL_PROMPT: "0",
	GIT_NO_LAZY_FETCH: "1",
	GIT_NO_REPLACE_OBJECTS: "1",
	GIT_OPTIONAL_LOCKS: "0",
	GIT_ADVICE: "0",
} as const;

/** On the command line, so they win over what a repository's own config says. */
const CONFIG = [
	"core.hooksPath=/dev/null",
	"core.fsmonitor=false",
	"core.untrackedCache=false",
	"core.attributesFile=/dev/null",
	"core.excludesFile=/dev/null",
	"core.autocrlf=false",
	"core.logAllRefUpdates=false",
	"core.protectHFS=true",
	"core.protectNTFS=true",
	"core.quotePath=false",
	"core.symlinks=true",
	"gc.auto=0",
	"maintenance.auto=false",
	"submodule.recurse=false",
	"fetch.recurseSubmodules=false",
	"fetch.fsckObjects=true",
	"transfer.fsckObjects=true",
] as const;

function globals(call: GitCall): string[] {
	const { gitDir, workTree, settings = {}, attributes, fsck = "strict" } = call;
	const legacy = fsck === "legacy" ? LEGACY_FSCK.map((id) => `fetch.fsck.${id}=warn`) : [];
	const own = Object.entries(settings).map(([name, value]) => `${name}=${value}`);
	return [
		...[...CONFIG, ...own, ...legacy].flatMap((setting) => ["-c", setting]),
		`--git-dir=${gitDir}`,
		...(workTree === undefined ? [] : [`--work-tree=${workTree}`]),
		...(attributes === undefined ? [] : [`--attr-source=${attributes}`]),
	];
}

/**
 * Git with nothing of the host's: no config but its own, no prompt, no protocol but local files, no
 * hook, file monitor or replaced object, and no object fetched on demand.
 */
export function gitRunner(path: string = process.env.PATH ?? ""): Git {
	return (args, call) => {
		const { timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES } = call;
		return new Promise((resolve, reject) => {
			const env: Record<string, string> = { PATH: path, ...ENV };
			if (call.index !== undefined) env.GIT_INDEX_FILE = call.index;
			if (call.identity) {
				const { name, email, at } = call.identity;
				const date = `@${Math.floor(at.getTime() / 1000)} +0000`;
				for (const who of ["AUTHOR", "COMMITTER"]) {
					env[`GIT_${who}_NAME`] = name;
					env[`GIT_${who}_EMAIL`] = email;
					env[`GIT_${who}_DATE`] = date;
				}
			}
			const child = spawn("git", [...globals(call), ...args], {
				cwd: tmpdir(),
				env,
				stdio: ["pipe", "pipe", "pipe"],
				// A group of its own, so what git starts ends with it.
				detached: true,
			});
			let passed: "time" | "output" | undefined;
			const end = (limit: "time" | "output") => {
				passed ??= limit;
				try {
					if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
				} catch {
					// Gone already.
				}
			};
			const timer = setTimeout(() => end("time"), timeoutMs);
			const stdout: Buffer[] = [];
			let size = 0;
			let stderr = "";
			child.stdout.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > maxBytes) end("output");
				else stdout.push(chunk);
			});
			child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
				if (stderr.length < MAX_STDERR) stderr += chunk.slice(0, MAX_STDERR - stderr.length);
			});
			// A command that does not read its input closes it.
			child.stdin.on("error", () => {});
			child.stdin.end(call.stdin ?? "");
			child.on("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
			child.on("close", (code, signal) => {
				clearTimeout(timer);
				if (passed) reject(new GitLimitError(args, passed));
				else if (code === null) reject(new Error(`git ${args[0]} was ended by ${signal}`));
				else resolve({ code, stdout: Buffer.concat(stdout), stderr });
			});
		});
	};
}

/** Runs a git command that has to succeed, and returns its stdout. */
export async function mustBytes(git: Git, args: readonly string[], call: GitCall): Promise<Buffer> {
	const result = await git(args, call);
	if (result.code !== 0) throw new GitError(args, result);
	return result.stdout;
}

/** As `mustBytes`, as trimmed text. */
export async function must(git: Git, args: readonly string[], call: GitCall): Promise<string> {
	return (await mustBytes(git, args, call)).toString("utf8").trim();
}

/** The records of a `-z` listing. */
export function records(bytes: Buffer): Buffer[] {
	const found: Buffer[] = [];
	for (let start = 0; start < bytes.length; ) {
		const end = bytes.indexOf(0, start);
		if (end === -1) throw new Error("a listing ends in the middle of a record");
		found.push(bytes.subarray(start, end));
		start = end + 1;
	}
	return found;
}
