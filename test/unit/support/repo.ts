import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Plain git, as a person runs it in their own repository. */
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

/** Writes the files below `root`, making their directories. */
export function writeFiles(root: string, files: Record<string, string>): void {
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		writeFileSync(path.join(root, file), text);
	}
}

/** A new repository at `root` with the files committed on `main`. */
export function makeRepo(root: string, files: Record<string, string>): string {
	mkdirSync(root, { recursive: true });
	sh(root, "init", "--quiet", "--initial-branch=main");
	writeFiles(root, files);
	sh(root, "add", "--all");
	sh(root, "commit", "--quiet", "--allow-empty", "-m", "base");
	return root;
}
