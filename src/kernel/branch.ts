import { RUN_ID, type RunId } from "./docker/spec.ts";
import { type Git, GitError, must } from "./git.ts";
import { type Input, sourceGitDir } from "./workspace.ts";

/** The branch a run leaves in the person's repository. */
export const resultBranch = (run: RunId): string => `refs/heads/hull/${run}`;

/** The run's branch is already there. Hull never moves a ref it did not make. */
export class BranchExists extends Error {
	constructor(ref: string) {
		super(`${ref} already exists`);
		this.name = "BranchExists";
	}
}

/**
 * Creates `hull/<run>` in the source repository at the result commit. Its objects come in from
 * hull's repository with every check git has; nothing else of the source changes, and an existing
 * branch is left as it is.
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
	// By id, into no ref: the branch is made below, only where there is none.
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
