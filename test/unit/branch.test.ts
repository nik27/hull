import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { BranchExists, BranchMoved, moveBranch, writeBranch } from "../../src/kernel/branch.ts";
import { gitRunner } from "../../src/kernel/git.ts";
import { makeResult } from "../../src/kernel/result.ts";
import { checkout, type Input } from "../../src/kernel/workspace.ts";
import { makeRepo, sh, takeHead, tempDir } from "./support/repo.ts";

const git = gitRunner();
const dir = tempDir("hull-branch-");
let source: string;
let input: Input;
let commit: string;

beforeEach(async () => {
	source = makeRepo(path.join(dir(), "src"), { "a.txt": "a\n" });
	sh(source, "commit", "--quiet", "--allow-empty", "-m", "second");
	input = await takeHead(dir(), source);
	const work = path.join(dir(), "work");
	await checkout(git, input, work);
	writeFileSync(path.join(work, "a.txt"), "by the agent\n");
	const snapshot = { work, home: work, paths: [], executable: [] };
	const result = await makeResult(git, { input, snapshot, work, title: "t", at: new Date() });
	if (result.kind !== "made") throw new Error();
	commit = result.commit;
});

describe("writeBranch", () => {
	it("creates hull/<run> at the result, and changes nothing else of the source", async () => {
		writeFileSync(path.join(source, "a.txt"), "uncommitted\n");
		writeFileSync(path.join(source, "untracked"), "");
		const before = {
			status: sh(source, "status", "--porcelain"),
			head: sh(source, "symbolic-ref", "HEAD"),
			refs: sh(source, "for-each-ref", "--format=%(refname) %(objectname)"),
			index: readFileSync(path.join(source, ".git/index")),
		};
		expect(await writeBranch(git, { source, input, run: "r-1", commit })).toBe(
			"refs/heads/hull/r-1",
		);
		expect(sh(source, "rev-parse", "hull/r-1")).toBe(commit);
		expect(sh(source, "cat-file", "-p", "hull/r-1:a.txt")).toBe("by the agent");
		expect(sh(source, "fsck", "--strict", "--no-dangling")).toBe("");
		expect(sh(source, "status", "--porcelain")).toBe(before.status);
		expect(sh(source, "symbolic-ref", "HEAD")).toBe(before.head);
		expect(readFileSync(path.join(source, ".git/index")).equals(before.index)).toBe(true);
		const refs = sh(source, "for-each-ref", "--format=%(refname) %(objectname)");
		expect(refs.split("\n").filter((line) => !line.startsWith("refs/heads/hull/"))).toEqual(
			before.refs.split("\n"),
		);
	});

	it("refuses a branch that exists, and leaves it", async () => {
		sh(source, "branch", "hull/r-1", "HEAD~1");
		const was = sh(source, "rev-parse", "hull/r-1");
		await expect(writeBranch(git, { source, input, run: "r-1", commit })).rejects.toThrow(
			BranchExists,
		);
		expect(sh(source, "rev-parse", "hull/r-1")).toBe(was);
	});

	it("runs none of the source's hooks", async () => {
		const marker = path.join(dir(), "ran");
		const hooks = path.join(source, ".git/hooks");
		for (const hook of [
			"reference-transaction",
			"post-checkout",
			"pre-auto-gc",
			"post-index-change",
		]) {
			writeFileSync(path.join(hooks, hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
		}
		await writeBranch(git, { source, input, run: "r-2", commit });
		expect(existsSync(marker)).toBe(false);
	});

	it("refuses a run id that is not one", async () => {
		await expect(writeBranch(git, { source, input, run: "../x", commit })).rejects.toThrow(
			"run id",
		);
	});
});

describe("moveBranch", () => {
	/** A second result on top of the first, as a retry makes it. */
	async function next(): Promise<string> {
		const work = path.join(dir(), "work2");
		await checkout(git, input, work, commit);
		writeFileSync(path.join(work, "b.txt"), "retry\n");
		const snapshot = { work, home: work, paths: [], executable: [] };
		const result = await makeResult(git, {
			input,
			snapshot,
			work,
			title: "t",
			at: new Date(),
			parent: commit,
		});
		if (result.kind !== "made") throw new Error();
		return result.commit;
	}

	it("moves hull/<run> from the last result to the next", async () => {
		await writeBranch(git, { source, input, run: "r-1", commit });
		const second = await next();
		await moveBranch(git, { source, input, run: "r-1", from: commit, to: second });
		expect(sh(source, "rev-parse", "hull/r-1")).toBe(second);
		expect(sh(source, "rev-parse", "hull/r-1^")).toBe(commit);
		expect(sh(source, "cat-file", "-p", "hull/r-1:a.txt")).toBe("by the agent");
	});

	it("leaves a branch someone else moved", async () => {
		await writeBranch(git, { source, input, run: "r-1", commit });
		sh(source, "branch", "--force", "hull/r-1", "HEAD");
		const second = await next();
		await expect(
			moveBranch(git, { source, input, run: "r-1", from: commit, to: second }),
		).rejects.toThrow(BranchMoved);
		expect(sh(source, "rev-parse", "hull/r-1")).toBe(sh(source, "rev-parse", "HEAD"));
	});
});
