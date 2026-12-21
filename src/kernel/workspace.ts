import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import {
	type Git,
	type GitCall,
	GitLimitError,
	type GitSettings,
	must,
	mustBytes,
	records,
} from "./git.ts";

/** Why hull will not take a repository's commit. Fixed codes: the detail is the untrusted part. */
export type RefusalReason =
	| "not_found"
	/** History missing, or grafts rewrite it. */
	| "shallow"
	| "partial"
	| "submodule"
	/** Filters (LFS included) decide file contents, and hull runs none. */
	| "filter"
	/** A linked `.gitignore`: git reads none through a link. */
	| "linked_ignore"
	/** A path that is not UTF-8. */
	| "unsafe_path"
	/** This filesystem cannot hold the commit's files as they are. */
	| "checkout_differs";

/** A refusal is an answer, not a failure: trying again gives the same one. */
export class Refusal<R extends string> extends Error {
	readonly reason: R;
	readonly detail: string | undefined;

	constructor(reason: R, detail?: string) {
		super(detail === undefined ? reason : `${reason}: ${JSON.stringify(detail)}`);
		this.reason = reason;
		this.detail = detail;
	}

	get summary(): string {
		return this.detail === undefined ? this.reason : `${this.reason}: ${this.detail}`;
	}
}

export class InputRefusal extends Refusal<RefusalReason> {
	override name = "InputRefusal";
}

export type ObjectFormat = "sha1" | "sha256";

/** A taken commit, in a bare repository nothing else writes to. */
export interface Input {
	readonly hostGit: string;
	readonly commit: string;
	readonly format: ObjectFormat;
}

const EMPTY_TREES: Record<ObjectFormat, string> = {
	sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
	sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};

/** Names match byte for byte, whatever the filesystem folds together. */
const EXACT: GitSettings = {
	"core.bare": false,
	"core.fileMode": true,
	"core.ignoreCase": false,
	"core.precomposeUnicode": false,
};

const INPUT_REF = "refs/hull/input";
/** The branch a checkout's own `.git` is on. */
export const WORK_BRANCH = "refs/heads/hull";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Refuses non-UTF-8 paths: nothing here could name them again. */
export function pathOf(bytes: Uint8Array): string {
	try {
		return utf8.decode(bytes);
	} catch {
		throw new InputRefusal("unsafe_path", Buffer.from(bytes).toString("latin1"));
	}
}

function assertAbsolute(dir: string, what: string): void {
	if (!path.isAbsolute(dir)) throw new Error(`${what} must be an absolute path`);
}

async function refuseIncomplete(git: Git, gitDir: string): Promise<void> {
	const shallow = await must(git, ["rev-parse", "--is-shallow-repository"], { gitDir });
	const args = ["rev-parse", "--path-format=absolute", "--git-path", "info/grafts"];
	if (shallow !== "false" || existsSync(await must(git, args, { gitDir }))) {
		throw new InputRefusal("shallow");
	}
	const pattern = "^(extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter))$";
	const partial = await git(["config", "--includes", "--get-regexp", pattern], { gitDir });
	// 1 is what git says when nothing matched.
	if (partial.code !== 1) throw new InputRefusal("partial");
}

const MAX_ATTRIBUTES = 1024 * 1024;

/** Whether `.gitattributes` names a filter, in a macro or not. */
export function namesFilter(text: string): boolean {
	return text.split("\n").some((line) => {
		if (line.startsWith("#")) return false;
		return line
			.split(/[ \t\r]+/)
			.slice(1)
			.some((token) => token.startsWith("filter="));
	});
}

/** `undefined` when over `maxBytes`. */
export async function readBlob(
	git: Git,
	gitDir: string,
	id: string,
	maxBytes: number,
): Promise<Buffer | undefined> {
	try {
		return await mustBytes(git, ["cat-file", "blob", id], { gitDir, maxBytes });
	} catch (error) {
		if (error instanceof GitLimitError && error.limit === "output") return undefined;
		throw error;
	}
}

export interface TreeEntry {
	readonly mode: string;
	readonly id: string;
	readonly path: string;
}

/** Files, links and submodules of a commit, or of the given paths in it. */
export async function listTree(
	git: Git,
	gitDir: string,
	commit: string,
	paths: readonly string[] = [],
): Promise<TreeEntry[]> {
	const literal = paths.map((file) => `:(literal)${file}`);
	const args = ["ls-tree", "-r", "-z", "--full-tree", commit, "--", ...literal];
	const listing = await mustBytes(git, args, { gitDir, maxBytes: 512 * 1024 * 1024 });
	return records(listing).map((record) => {
		const tab = record.indexOf(9);
		const [mode, , id] = record.subarray(0, tab).toString("latin1").split(" ");
		if (tab === -1 || mode === undefined || id === undefined) throw new Error("not a tree entry");
		return { mode, id, path: pathOf(record.subarray(tab + 1)) };
	});
}

export async function treeByPath(
	git: Git,
	gitDir: string,
	commit: string,
): Promise<Map<string, TreeEntry>> {
	return new Map((await listTree(git, gitDir, commit)).map((entry) => [entry.path, entry]));
}

export async function treeEntry(
	git: Git,
	gitDir: string,
	commit: string,
	file: string,
): Promise<TreeEntry | undefined> {
	return (await listTree(git, gitDir, commit, [file])).find((entry) => entry.path === file);
}

/** Not a link, directory or submodule. */
export const isRegular = (mode: string): boolean => mode === "100644" || mode === "100755";

/** Refuses a commit that a plain checkout would not give the files of. */
async function refuseTree(git: Git, gitDir: string, commit: string): Promise<void> {
	for (const { mode, id, path: file } of await listTree(git, gitDir, commit)) {
		const name = file.slice(file.lastIndexOf("/") + 1);
		if (mode === "160000" || file === ".gitmodules") throw new InputRefusal("submodule", file);
		if (name === ".gitignore" && mode === "120000") throw new InputRefusal("linked_ignore", file);
		// Git reads no attributes through a link.
		if (name !== ".gitattributes" || mode === "120000") continue;
		const blob = await readBlob(git, gitDir, id, MAX_ATTRIBUTES);
		if (blob === undefined || namesFilter(blob.toString("latin1"))) {
			throw new InputRefusal("filter", file);
		}
	}
}

async function initBare(git: Git, gitDir: string, format: ObjectFormat): Promise<void> {
	await must(
		git,
		["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, gitDir],
		{ gitDir },
	);
}

const FETCH = ["fetch", "--quiet", "--depth=1", "--no-tags", "--no-write-fetch-head"];
FETCH.push("--no-auto-maintenance", "--no-recurse-submodules");

/** Its `.git` (a directory, or a file pointing to one), or the source itself when bare. */
export function sourceGitDir(source: string): string {
	const inner = path.join(source, ".git");
	return existsSync(inner) ? inner : source;
}

/** Fetches at depth 1, reads only committed objects, and changes nothing in the source. */
export async function takeInput(
	git: Git,
	options: { readonly source: string; readonly ref: string; readonly hostGit: string },
): Promise<Input> {
	const { source, ref, hostGit } = options;
	assertAbsolute(source, "the source");
	assertAbsolute(hostGit, "the host repository");
	const gitDir = sourceGitDir(source);
	const found = await git(["rev-parse", "--show-object-format"], { gitDir });
	const format = found.stdout.toString("utf8").trim();
	if (found.code !== 0 || (format !== "sha1" && format !== "sha256")) {
		throw new InputRefusal("not_found", source);
	}
	await refuseIncomplete(git, gitDir);
	const resolve = ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`];
	const resolved = await git(resolve, { gitDir });
	const commit = resolved.stdout.toString("utf8").trim();
	if (resolved.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
		throw new InputRefusal("not_found", ref);
	}
	mkdirSync(hostGit);
	await initBare(git, hostGit, format);
	// From the source's repository, not its working tree, whatever it has checked out.
	await must(git, [...FETCH, gitDir, `${commit}:${INPUT_REF}`], {
		gitDir: hostGit,
		fsck: "legacy",
	});
	await refuseTree(git, hostGit, commit);
	return { hostGit, commit, format };
}

/** A throwaway index, removed after `use`. */
export async function withIndex<T>(
	input: Input,
	workTree: string,
	use: (call: GitCall) => Promise<T>,
): Promise<T> {
	const dir = mkdtempSync(path.join(input.hostGit, "index-"));
	try {
		const call: GitCall = {
			gitDir: input.hostGit,
			workTree,
			index: path.join(dir, "index"),
			settings: EXACT,
			// No attributes, so what a file holds is what is stored: no filter or line end changes it.
			attributes: EMPTY_TREES[input.format],
		};
		return await use(call);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export async function treeOf(git: Git, gitDir: string, commit: string): Promise<string> {
	return must(git, ["rev-parse", "--verify", `${commit}^{tree}`], { gitDir });
}

const RAW = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [AMDT]$/;

/**
 * Tracked files that differ from the input commit. A file that only became executable is listed
 * apart, not as a change: package managers do that to a repository's own package bins.
 */
export async function changedTracked(
	git: Git,
	input: Input,
	workTree: string,
): Promise<{ readonly changed: string[]; readonly executable: string[] }> {
	const { hostGit, commit } = input;
	const listing = await withIndex(input, workTree, async (call) => {
		await must(git, ["read-tree", commit], call);
		await must(git, ["add", "--update", "--", "."], call);
		const tree = await must(git, ["write-tree"], call);
		const before = await treeOf(git, hostGit, commit);
		const args = ["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", before, tree];
		return records(await mustBytes(git, args, { gitDir: hostGit }));
	});
	const changed: string[] = [];
	const executable: string[] = [];
	for (let i = 0; i < listing.length; i += 2) {
		const raw = RAW.exec(listing[i]?.toString("latin1") ?? "");
		const name = listing[i + 1];
		if (!raw || !name) throw new Error("not a raw diff");
		const [, oldMode, newMode, oldId, newId] = raw;
		const onlyMode = oldMode === "100644" && newMode === "100755" && oldId === newId;
		(onlyMode ? executable : changed).push(pathOf(name));
	}
	return { changed, executable };
}

/** Untracked and ignored. A directory with nothing tracked is one entry, no trailing slash. */
export async function untrackedPaths(git: Git, input: Input, workTree: string): Promise<string[]> {
	return withIndex(input, workTree, async (call) => {
		await must(git, ["read-tree", input.commit], call);
		const args = ["ls-files", "--others", "--directory", "--no-empty-directory", "-z"];
		return records(await mustBytes(git, args, call)).map((name) => pathOf(name).replace(/\/$/, ""));
	});
}

/** Refuses a checkout that does not hold exactly what its commit does. */
async function assertCheckout(git: Git, input: Input, dir: string, commit: string) {
	await withIndex(input, dir, async (call) => {
		await must(git, ["read-tree", "--empty"], call);
		await must(git, ["add", "--all", "--force", "--", "."], call);
		const tree = await must(git, ["write-tree"], call);
		const expected = await treeOf(git, input.hostGit, commit);
		if (tree === expected) return;
		const args = ["diff-tree", "-r", "-z", "--name-only", "--no-renames", expected, tree];
		const [first] = records(await mustBytes(git, args, { gitDir: input.hostGit }));
		throw new InputRefusal("checkout_differs", first && pathOf(first));
	});
}

/** A checkout's own repository: its commit, none of its history, and nothing of the host. */
async function makeOwnGit(git: Git, input: Input, dir: string, commit: string): Promise<void> {
	const gitDir = path.join(dir, ".git");
	// Made bare, so git looks at no directory around it.
	await initBare(git, gitDir, input.format);
	await must(git, ["config", "core.bare", "false"], { gitDir });
	await must(git, ["symbolic-ref", "HEAD", WORK_BRANCH], { gitDir });
	const args = [...FETCH, "--update-head-ok", input.hostGit, `${commit}:${WORK_BRANCH}`];
	await must(git, args, { gitDir, fsck: "legacy" });
	await must(git, ["read-tree", "HEAD"], { gitDir });
}

/**
 * `dir` must not exist yet. Its depth-1 `.git` is never opened by hull again. Refuses a checkout
 * that differs from `commit`.
 */
export async function checkout(
	git: Git,
	input: Input,
	dir: string,
	commit: string = input.commit,
): Promise<void> {
	assertAbsolute(dir, "a checkout");
	mkdirSync(dir);
	await withIndex(input, dir, async (call) => {
		await must(git, ["read-tree", commit], call);
		// It fails where one file would overwrite another; the comparison names it.
		await git(["checkout-index", "--all", "--quiet"], call);
	});
	await assertCheckout(git, input, dir, commit);
	await makeOwnGit(git, input, dir, commit);
}
