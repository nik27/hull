import path from "node:path";
import type { Git } from "./git.ts";
import { type Input, listTree, readBlob } from "./workspace.ts";

/** Files, by name at any depth and without case, that say what gets installed. */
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

/** The keys of a `package.json` that change what is installed. */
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

/** A `package.json`'s dependency keys as one comparable text, or `undefined` when it is unreadable. */
async function dependencyKeys(git: Git, input: Input, commit: string, file: string) {
	const [entry] = (await listTree(git, input.hostGit, commit, [file])).filter(
		(e) => e.path === file,
	);
	if (entry === undefined) return JSON.stringify(DEPENDENCY_KEYS.map(() => null));
	if (entry.mode !== "100644" && entry.mode !== "100755") return undefined;
	const blob = await readBlob(git, input.hostGit, entry.id, MAX_MANIFEST);
	if (blob === undefined) return undefined;
	try {
		const value: unknown = JSON.parse(blob.toString("utf8"));
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const fields = value as Record<string, unknown>;
		return JSON.stringify(DEPENDENCY_KEYS.map((key) => fields[key] ?? null));
	} catch {
		return undefined;
	}
}

/**
 * The first changed path that changes what gets installed: a lockfile or manifest, or a
 * `package.json` whose dependency keys changed or that can no longer be read. Setup never runs again
 * on what the agent wrote, so verify would test against the old dependencies.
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
		const before = await dependencyKeys(git, input, input.commit, file);
		const after = await dependencyKeys(git, input, result, file);
		if (after === undefined || before !== after) return file;
	}
	return undefined;
}
