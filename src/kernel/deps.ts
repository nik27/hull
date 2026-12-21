import path from "node:path";
import type { Git } from "./git.ts";
import { type Input, isRegular, readBlob, treeEntry } from "./workspace.ts";

/** Matched by name at any depth, case-insensitive. */
export const DEPENDENCY_FILES = new Set(
	[
		// npm, pnpm, yarn, bun
		"package-lock.json",
		"npm-shrinkwrap.json",
		"pnpm-lock.yaml",
		"pnpm-workspace.yaml",
		".pnpmfile.cjs",
		".npmrc",
		"yarn.lock",
		".yarnrc",
		".yarnrc.yml",
		"bun.lock",
		"bun.lockb",
		// uv, poetry, pip
		"pyproject.toml",
		"uv.lock",
		"poetry.lock",
		"pipfile",
		"pipfile.lock",
		"setup.py",
		"setup.cfg",
		// Go, Cargo, Bundler
		"go.mod",
		"go.sum",
		"cargo.toml",
		"cargo.lock",
		"gemfile",
		"gemfile.lock",
	].map((name) => name.toLowerCase()),
);

export const DEPENDENCY_KEYS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
	"bundleDependencies",
	"bundledDependencies",
	"overrides",
	"resolutions",
	"workspaces",
	"packageManager",
	"pnpm",
] as const;

const MAX_MANIFEST = 4 * 1024 * 1024;

const isDependencyFile = (file: string) => {
	const name = path.posix.basename(file).toLowerCase();
	return DEPENDENCY_FILES.has(name) || /^requirements.*\.(txt|in)$/.test(name);
};

/** The manifest's `keys` as comparable text, or `undefined` when unreadable. */
export async function manifestKeys(
	git: Git,
	input: Input,
	commit: string,
	file: string,
	keys: readonly string[],
): Promise<string | undefined> {
	const entry = await treeEntry(git, input.hostGit, commit, file);
	if (entry === undefined) return JSON.stringify(keys.map(() => null));
	if (!isRegular(entry.mode)) return undefined;
	const blob = await readBlob(git, input.hostGit, entry.id, MAX_MANIFEST);
	if (blob === undefined) return undefined;
	try {
		const value: unknown = JSON.parse(blob.toString("utf8"));
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const fields = value as Record<string, unknown>;
		return JSON.stringify(keys.map((key) => fields[key] ?? null));
	} catch {
		return undefined;
	}
}

/**
 * Setup never reruns on the agent's work, so verify would test against the old dependencies. An
 * unreadable `package.json` counts as changed.
 */
export async function dependencyChange(
	git: Git,
	input: Input,
	result: string,
	changed: readonly string[],
): Promise<string | undefined> {
	for (const file of changed) {
		if (isDependencyFile(file)) return file;
		if (path.posix.basename(file).toLowerCase() !== "package.json") continue;
		const before = await manifestKeys(git, input, input.commit, file, DEPENDENCY_KEYS);
		const after = await manifestKeys(git, input, result, file, DEPENDENCY_KEYS);
		if (after === undefined || before !== after) return file;
	}
	return undefined;
}
