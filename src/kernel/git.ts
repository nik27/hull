import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

/**
 * Old-tool mistakes in objects that name no path, allowed in a person's own history. Checks of tree
 * entries, `.git*` files and links stay errors.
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
	/** Git never searches for a repository itself. */
	readonly gitDir: string;
	readonly workTree?: string;
	/** Replaces the repository's own index. */
	readonly index?: string;
	readonly settings?: GitSettings;
	/** The only tree attributes are read from. */
	readonly attributes?: string;
	/** `legacy` allows old mistakes in a person's own history. */
	readonly fsck?: "strict" | "legacy";
	/** Stdout cap. */
	readonly maxBytes?: number;
	readonly stdin?: string;
	/** Author and committer. */
	readonly identity?: Identity;
	/** The one https remote this call may reach, with a header sent to it only. */
	readonly remote?: Remote;
}

export interface Remote {
	/** `https://host[:port]`. */
	readonly origin: string;
	/** One `Name: value` line. */
	readonly header: string;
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

/** Rejects only when git cannot run or passes a limit. */
export type Git = (args: readonly string[], call: GitCall) => Promise<GitResult>;

export class GitError extends Error {
	readonly result: GitResult;

	constructor(args: readonly string[], result: GitResult) {
		super(`git ${args[0]} exited ${result.code}: ${result.stderr.trim().slice(-2000)}`);
		this.name = "GitError";
		this.result = result;
	}
}

/** Killed for taking too long or writing too much. */
export class GitLimitError extends Error {
	readonly limit: "time" | "output";

	constructor(args: readonly string[], limit: "time" | "output") {
		super(`git ${args[0]} passed its ${limit} limit`);
		this.name = "GitLimitError";
		this.limit = limit;
	}
}

const TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;

/** These and `PATH` are all git gets of the environment. */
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

const ORIGIN = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?$/;
const HEADER = /^[A-Za-z0-9-]+: [\x20-\x7e]+$/;

/**
 * Git's environment for a call. A remote's header goes in through `GIT_CONFIG_*`, never argv,
 * where any process on the host could read it.
 */
export function gitEnv(path: string, call: GitCall): Record<string, string> {
	const env: Record<string, string> = { PATH: path, ...ENV };
	if (call.index !== undefined) env.GIT_INDEX_FILE = call.index;
	if (call.remote) {
		const { origin, header } = call.remote;
		// A newline would add a header, or a setting, of its own.
		if (!ORIGIN.test(origin)) throw new Error("a remote's origin is https://host[:port]");
		if (!HEADER.test(header)) throw new Error("a remote's header is one Name: value line");
		env.GIT_ALLOW_PROTOCOL = "https";
		env.GIT_CONFIG_COUNT = "1";
		env.GIT_CONFIG_KEY_0 = `http.${origin}/.extraHeader`;
		env.GIT_CONFIG_VALUE_0 = header;
	}
	if (call.identity) {
		const { name, email, at } = call.identity;
		const date = `@${Math.floor(at.getTime() / 1000)} +0000`;
		for (const who of ["AUTHOR", "COMMITTER"]) {
			env[`GIT_${who}_NAME`] = name;
			env[`GIT_${who}_EMAIL`] = email;
			env[`GIT_${who}_DATE`] = date;
		}
	}
	return env;
}

/** On the command line, so they win over a repository's own config. */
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
 * Nothing of the host's: no outside config, prompt, hook, fsmonitor, replaced or lazily fetched
 * object, and no protocol but local files, or the one https remote a call names.
 */
export function gitRunner(path: string = process.env.PATH ?? ""): Git {
	return (args, call) => {
		const { maxBytes = DEFAULT_MAX_BYTES } = call;
		return new Promise((resolve, reject) => {
			let env: Record<string, string>;
			try {
				env = gitEnv(path, call);
			} catch (error) {
				reject(error);
				return;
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
			const timer = setTimeout(() => end("time"), TIMEOUT_MS);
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

/** Throws `GitError` on a non-zero exit. */
export async function mustBytes(git: Git, args: readonly string[], call: GitCall): Promise<Buffer> {
	const result = await git(args, call);
	if (result.code !== 0) throw new GitError(args, result);
	return result.stdout;
}

export async function must(git: Git, args: readonly string[], call: GitCall): Promise<string> {
	return (await mustBytes(git, args, call)).toString("utf8").trim();
}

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
