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
	/** No repository there, or no such commit in it. */
	| "not_found"
	/** Not all of its history is there, or grafts say it is another. */
	| "shallow"
	| "partial"
	| "submodule"
	/** A filter decides what is in a file, LFS included, and hull runs none. */
	| "filter"
	/** A `.gitignore` that is a link. Git reads none through one. */
	| "linked_ignore"
	/** A path that is not UTF-8. */
	| "unsafe_path"
	/** The files on disk are not those of the commit: this filesystem cannot hold them. */
	| "checkout_differs";

/** A refusal is an answer, not a failure: trying again gives the same one. */
export class InputRefusal extends Error {
	readonly reason: RefusalReason;
	readonly detail: string | undefined;

	constructor(reason: RefusalReason, detail?: string) {
		super(detail === undefined ? reason : `${reason}: ${JSON.stringify(detail)}`);
		this.name = "InputRefusal";
		this.reason = reason;
		this.detail = detail;
	}
}

export type ObjectFormat = "sha1" | "sha256";

/** A commit hull took in, in a bare repository of its own that nothing else writes to. */
export interface Input {
	readonly hostGit: string;
	readonly commit: string;
	readonly format: ObjectFormat;
}

const EMPTY_TREES: Record<ObjectFormat, string> = {
	sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
	sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
};

/** Names are the bytes they are, whatever the filesystem takes for the same. */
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

/** A path as git gave it. One that is not UTF-8 is refused: nothing here could name it again. */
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

/** Refuses a source that does not have all of its own history. */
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

/** Whether a `.gitattributes` file names a filter, in a macro or not. */
export function namesFilter(text: string): boolean {
	return text.split("\n").some((line) => {
		if (line.startsWith("#")) return false;
		return line
			.split(/[ \t\r]+/)
			.slice(1)
			.some((token) => token.startsWith("filter="));
	});
}

/** A blob's bytes, or `undefined` when there are more than `maxBytes` of them. */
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

/** Every file, link and submodule of a commit, or of the given paths of it. */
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
	await must(git, ["init", "--quiet", "--bare", `--object-format=${format}`, gitDir], { gitDir });
}

const FETCH = ["fetch", "--quiet", "--depth=1", "--no-tags", "--no-write-fetch-head"];
FETCH.push("--no-auto-maintenance", "--no-recurse-submodules");

/** The repository of a source: its `.git`, a file that points to one, or the source itself when bare. */
export function sourceGitDir(source: string): string {
	const inner = path.join(source, ".git");
	return existsSync(inner) ? inner : source;
}

/**
 * Takes the commit `ref` names in the repository at `source` into a new bare repository at
 * `hostGit`, at depth 1. Only committed objects are read: nothing of the source's working tree.
 * Changes nothing in the source.
 */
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

/** An index for one use, and nothing of it left after. */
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
 * The tracked files of a work tree that differ from `commit`'s: changed, deleted, or of another
 * type. A file that only became executable is no change, but is listed apart: package managers do
 * that to the programs of a repository's own packages, and need it to run them. Untracked files
 * are not looked at.
 */
export async function changedTracked(
	git: Git,
	input: Input,
	workTree: string,
	commit: string = input.commit,
): Promise<{ readonly changed: string[]; readonly executable: string[] }> {
	const { hostGit } = input;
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

/**
 * The untracked and ignored paths of a work tree checked out from `commit`. A directory that holds
 * nothing tracked is one entry, without its trailing slash.
 */
export async function untrackedPaths(
	git: Git,
	input: Input,
	workTree: string,
	commit: string = input.commit,
): Promise<string[]> {
	return withIndex(input, workTree, async (call) => {
		await must(git, ["read-tree", commit], call);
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
 * Checks `commit` (the input's when left out) out into `dir`, which must not exist yet, with a
 * depth-1 `.git` of its own that hull never opens again. Refuses a checkout that differs from it.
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
