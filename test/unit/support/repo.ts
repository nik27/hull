import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "vitest";
import { gitRunner } from "../../../src/kernel/git.ts";
import { removeTree } from "../../../src/kernel/snapshot.ts";
import { type Input, takeInput } from "../../../src/kernel/workspace.ts";

/** Per test, removed after, read-only parts too. Register before hooks that use it or run first. */
export function tempDir(prefix: string): () => string {
	let dir = "";
	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), prefix));
	});
	afterEach(() => removeTree(dir));
	return () => dir;
}

/** Plain git, as a person runs it. */
export function sh(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			PATH: process.env.PATH,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@example.com",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@example.com",
		},
	}).trim();
}

export function writeFiles(root: string, files: Record<string, string>): void {
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		writeFileSync(path.join(root, file), text);
	}
}

/** Committed on `main`. `files` is a map or a writer. */
export function makeRepo(
	root: string,
	files: Record<string, string> | ((root: string) => void),
): string {
	mkdirSync(root, { recursive: true });
	sh(root, "init", "--quiet", "--initial-branch=main");
	if (typeof files === "function") files(root);
	else writeFiles(root, files);
	sh(root, "add", "--all");
	sh(root, "commit", "--quiet", "--allow-empty", "-m", "base");
	return root;
}

/** The source's HEAD, taken into `dir/name`. */
export const takeHead = (dir: string, source: string, name = "host.git"): Promise<Input> =>
	takeInput(gitRunner(), { source, ref: "HEAD", hostGit: path.join(dir, name) });

export const inputWith = (dir: string, write: (root: string) => void, name = "src") =>
	takeHead(dir, makeRepo(path.join(dir, name), write), `${name}.git`);
