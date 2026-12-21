import { constants, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { access, lstat, opendir } from "node:fs/promises";
import path from "node:path";
import { type Git, type GitCall, GitLimitError, must, mustBytes, records } from "./git.ts";
import type { Snapshot } from "./snapshot.ts";
import { cleanText } from "./text.ts";
import {
	type Input,
	InputRefusal,
	listTree,
	pathOf,
	Refusal,
	type TreeEntry,
	treeOf,
	withIndex,
} from "./workspace.ts";

/** The detail is an untrusted path. */
export type ResultReason =
	/** Git would keep a nested repo's id and none of its files. */
	| "nested_repo"
	| "special_file"
	| "unreadable"
	| "too_large"
	| "case_collision"
	| "unsafe_path"
	/** The detail is what git said. */
	| "not_staged";

export class ResultRefusal extends Refusal<ResultReason> {
	override name = "ResultRefusal";
}

export interface ScanLimits {
	/** Ignored entries count; snapshot paths do not. */
	readonly entries: number;
	/** Of files and links. */
	readonly bytes: number;
	readonly depth: number;
}

export const SCAN_LIMITS: ScanLimits = { entries: 200_000, bytes: 512 * 1024 * 1024, depth: 64 };

export const RESULT_AUTHOR = { name: "hull", email: "hull@localhost" } as const;

function refusedBy(error: unknown, at: string): unknown {
	const { code } = error as NodeJS.ErrnoException;
	if (code === "EACCES" || code === "EPERM") return new ResultRefusal("unreadable", at);
	if (code === "ENAMETOOLONG") return new ResultRefusal("too_large", at);
	if (error instanceof InputRefusal) return new ResultRefusal("unsafe_path", error.detail);
	return error;
}

/**
 * Runs before git, reading no content and following no link: git would block on a FIFO, skip what
 * it can't read, and take a nested repo for one entry. Returns file and link sizes.
 */
export async function scan(
	work: string,
	skipped: ReadonlySet<string>,
	limits: ScanLimits = SCAN_LIMITS,
): Promise<Map<string, number>> {
	const sizes = new Map<string, number>();
	let entries = 0;
	let bytes = 0;
	async function visit(dir: string, depth: number): Promise<void> {
		const below: string[] = [];
		const listing = await opendir(path.join(work, dir), {
			encoding: "buffer" as BufferEncoding,
		}).catch((error: unknown) => {
			throw refusedBy(error, dir);
		});
		for await (const entry of listing) {
			const name = entry.name as unknown as Buffer;
			let at: string;
			try {
				at = pathOf(Buffer.concat([Buffer.from(dir === "" ? "" : `${dir}/`), name]));
			} catch (error) {
				throw refusedBy(error, dir);
			}
			if (at === ".git" || skipped.has(at)) continue;
			if (path.posix.basename(at).toLowerCase() === ".git") {
				throw new ResultRefusal("nested_repo", at);
			}
			entries += 1;
			if (entries > limits.entries || depth > limits.depth) {
				throw new ResultRefusal("too_large", at);
			}
			try {
				const full = path.join(work, at);
				const stat = await lstat(full);
				if (stat.isDirectory()) {
					below.push(at);
					continue;
				}
				if (!stat.isFile() && !stat.isSymbolicLink()) throw new ResultRefusal("special_file", at);
				if (stat.isFile()) await access(full, constants.R_OK);
				bytes += stat.size;
				if (bytes > limits.bytes) throw new ResultRefusal("too_large", at);
				sizes.set(at, stat.size);
			} catch (error) {
				throw refusedBy(error, at);
			}
		}
		for (const at of below) await visit(at, depth + 1);
	}
	await visit("", 1);
	return sizes;
}

/** First path that a case-folding filesystem takes for an earlier one. Directories count. */
export function caseCollision(paths: Iterable<string>): string | undefined {
	const seen = new Map<string, string>();
	for (const file of paths) {
		for (let end = file.length; end > 0; end = file.lastIndexOf("/", end - 1)) {
			const at = file.slice(0, end);
			const known = seen.get(at.toLowerCase());
			if (known === at) break;
			if (known !== undefined) return at;
			seen.set(at.toLowerCase(), at);
		}
	}
	return undefined;
}

/** Git exits 0 even when it leaves files out, and only says so on stderr. */
async function stage(git: Git, args: readonly string[], call: GitCall): Promise<void> {
	const { code, stderr } = await git(args, call);
	if (code !== 0 || stderr !== "") {
		throw new ResultRefusal("not_staged", stderr.trim().split("\n")[0]?.slice(0, 500));
	}
}

/** Stages the work tree without the snapshot; returns the index. */
async function stageWork(
	git: Git,
	input: Input,
	snapshot: Snapshot,
	call: GitCall,
	limits: ScanLimits,
	parent: string,
): Promise<TreeEntry[]> {
	const work = call.workTree ?? "";
	const sizes = await scan(work, new Set(snapshot.paths), limits);
	const tracked = (await listTree(git, input.hostGit, parent)).map((entry) => entry.path);
	await must(git, ["read-tree", parent], call);
	// Where a filesystem folds case, git finds a file by a name it no longer has, and keeps both.
	const gone = tracked.filter((file) => !sizes.has(file)).map((file) => `${file}\0`);
	await must(git, ["update-index", "-z", "--force-remove", "--stdin"], {
		...call,
		stdin: gone.join(""),
	});
	// Excluded so git does not hash what setup installed. An agent `.gitignore` can undo that, so
	// snapshot paths are removed again below.
	mkdirSync(path.join(input.hostGit, "info"), { recursive: true });
	const patterns = snapshot.paths.map((file) => `/${file.replace(/[\\*?[\]!# ]/g, "\\$&")}\n`);
	writeFileSync(path.join(input.hostGit, "info", "exclude"), patterns.join(""));
	await stage(git, ["add", "--update", "--", "."], call);
	await stage(git, ["add", "--all", "--", "."], call);
	if (snapshot.paths.length > 0) {
		const literal = snapshot.paths.map((file) => `:(literal)${file}`);
		const remove = ["rm", "--cached", "-r", "--quiet", "--ignore-unmatch", "--", ...literal];
		await must(git, remove, call);
	}
	const listing = await mustBytes(git, ["ls-files", "-z", "--stage"], call);
	return records(listing).map((record) => {
		const tab = record.indexOf(9);
		const [mode = "", id = ""] = record.subarray(0, tab).toString("latin1").split(" ");
		return { mode, id, path: pathOf(record.subarray(tab + 1)) };
	});
}

export type Result =
	| { readonly kind: "no_change" }
	| { readonly kind: "made"; readonly commit: string };

/**
 * Uses the host's own index: the agent's `.git` is never opened, so nothing it committed, staged or
 * configured there counts. No container may still have `work` mounted.
 */
export async function makeResult(
	git: Git,
	options: {
		readonly input: Input;
		readonly snapshot: Snapshot;
		readonly work: string;
		/** Cleaned and cut here. */
		readonly title: string;
		readonly at: Date;
		readonly limits?: ScanLimits;
		/** The commit the work started from; the base when not given. */
		readonly parent?: string;
	},
): Promise<Result> {
	const { input, snapshot } = options;
	const parent = options.parent ?? input.commit;
	return withIndex(input, options.work, async (call) => {
		const limits = options.limits ?? SCAN_LIMITS;
		const entries = await stageWork(git, input, snapshot, call, limits, parent);
		const repo = entries.find((entry) => entry.mode === "160000");
		if (repo) throw new ResultRefusal("nested_repo", repo.path);
		// Whether this filesystem folds case.
		if (existsSync(path.join(input.hostGit, "head"))) {
			const collision = caseCollision(entries.map((entry) => entry.path));
			if (collision !== undefined) throw new ResultRefusal("case_collision", collision);
		}
		// Setup's executable bits are the package manager's, not a change of the agent's.
		const made = new Set(snapshot.executable);
		const plain = entries.filter(({ mode, path }) => mode === "100755" && made.has(path));
		if (plain.length > 0) {
			const stdin = plain.map(({ id, path }) => `100644 ${id}\t${path}\0`).join("");
			await must(git, ["update-index", "-z", "--index-info"], { ...call, stdin });
		}
		const tree = await must(git, ["write-tree"], call);
		if (tree === (await treeOf(git, input.hostGit, parent))) return { kind: "no_change" };
		const title = cleanText(options.title).split("\n")[0]?.trim().slice(0, 72) || "hull result";
		const commit = await must(git, ["commit-tree", tree, "-p", parent, "-F", "-"], {
			gitDir: input.hostGit,
			identity: { ...RESULT_AUTHOR, at: options.at },
			stdin: `${title}\n`,
		});
		return { kind: "made", commit };
	});
}

export async function changedPaths(git: Git, input: Input, commit: string): Promise<string[]> {
	const args = ["diff-tree", "-r", "-z", "--name-only", "--no-renames", input.commit, commit];
	const listing = await mustBytes(git, args, { gitDir: input.hostGit });
	return records(listing).map(pathOf);
}

/** Read at most; the reviewer's brief keeps less. */
const MAX_PATCH_READ = 1024 * 1024;

/** Base to `commit`, as text. Untrusted. Over the read cap, a line saying so. */
export async function patchOf(git: Git, input: Input, commit: string): Promise<string> {
	const args = ["diff-tree", "-p", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];
	args.push(input.commit, commit);
	try {
		const bytes = await mustBytes(git, args, { gitDir: input.hostGit, maxBytes: MAX_PATCH_READ });
		return bytes.toString("utf8");
	} catch (error) {
		if (!(error instanceof GitLimitError && error.limit === "output")) throw error;
		return `[the patch is over ${MAX_PATCH_READ} bytes: read the changed paths in /workspace]`;
	}
}
