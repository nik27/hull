import { RUN_ID, type RunId } from "./docker/spec.ts";
import { type Git, GitError, must } from "./git.ts";
import { type Input, sourceGitDir } from "./workspace.ts";

export const resultBranch = (run: RunId): string => `refs/heads/hull/${run}`;

/** Hull never moves a ref it did not make. */
export class BranchExists extends Error {
	constructor(ref: string) {
		super(`${ref} already exists`);
		this.name = "BranchExists";
	}
}

/** By id, into no ref. */
async function fetchCommit(git: Git, gitDir: string, input: Input, commit: string): Promise<void> {
	const fetch = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance"];
	fetch.push("--no-recurse-submodules", input.hostGit, commit);
	await must(git, fetch, { gitDir });
}

/**
 * Objects come in with every git check. Nothing else in the source changes, and an existing branch
 * is left alone.
 */
export async function writeBranch(
	git: Git,
	options: {
		readonly source: string;
		readonly input: Input;
		readonly run: RunId;
		readonly commit: string;
	},
): Promise<string> {
	const { input, run, commit } = options;
	if (!RUN_ID.test(run)) throw new Error("not a run id");
	const ref = resultBranch(run);
	const gitDir = sourceGitDir(options.source);
	const exists = await git(["rev-parse", "--verify", "--quiet", ref], { gitDir });
	if (exists.code === 0) throw new BranchExists(ref);
	// Into no ref: the branch is made below, only if absent.
	await fetchCommit(git, gitDir, input, commit);
	const zero = "0".repeat(input.format === "sha1" ? 40 : 64);
	try {
		await must(git, ["update-ref", "--no-deref", ref, commit, zero], { gitDir });
	} catch (error) {
		if (
			error instanceof GitError &&
			/reference already exists|unable to lock/i.test(error.result.stderr)
		) {
			throw new BranchExists(ref);
		}
		throw error;
	}
	return ref;
}

/** `hull/<id>` no longer points where hull left it. */
export class BranchMoved extends Error {
	constructor(ref: string) {
		super(`${ref} moved`);
		this.name = "BranchMoved";
	}
}

/** Moves `hull/<id>` from `from` to `to`, only if it still points at `from`. */
export async function moveBranch(
	git: Git,
	options: {
		readonly source: string;
		readonly input: Input;
		readonly run: RunId;
		readonly from: string;
		readonly to: string;
	},
): Promise<void> {
	const { input, run, from, to } = options;
	if (!RUN_ID.test(run)) throw new Error("not a run id");
	const ref = resultBranch(run);
	const gitDir = sourceGitDir(options.source);
	await fetchCommit(git, gitDir, input, to);
	const moved = await git(["update-ref", "--no-deref", ref, to, from], { gitDir });
	if (moved.code !== 0) throw new BranchMoved(ref);
}
