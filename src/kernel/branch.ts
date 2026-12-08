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
	// By id, into no ref: the branch is made below, only if absent.
	const fetch = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-maintenance"];
	fetch.push("--no-recurse-submodules", input.hostGit, commit);
	await must(git, fetch, { gitDir });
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
