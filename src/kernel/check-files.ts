import path from "node:path";
import { manifestKeys } from "./deps.ts";
import type { Git } from "./git.ts";
import { globMatcher } from "./refused.ts";
import { isTestFile } from "./text.ts";
import { type Input, isRegular, readBlob, type TreeEntry, treeByPath } from "./workspace.ts";

/**
 * Test runner, linter, type checker, build and task runner config, at any depth, and the setup files
 * a test runner loads by name: one can skip every test.
 */
export const CHECK_CONFIGS = [
	// JavaScript and TypeScript
	"**/vitest.config.*",
	"**/vitest.workspace.*",
	"**/vite.config.*",
	"**/jest.config.*",
	"**/jest.setup.*",
	"**/vitest.setup.*",
	"**/setupTests.*",
	"**/playwright.config.*",
	"**/cypress.config.*",
	"**/ava.config.*",
	"**/karma.conf.*",
	"**/.mocharc*",
	"**/tsconfig*.json",
	"**/biome.json",
	"**/biome.jsonc",
	"**/eslint.config.*",
	"**/.eslintrc*",
	"**/.eslintignore",
	"**/.prettierrc*",
	"**/prettier.config.*",
	"**/.prettierignore",
	"**/.stylelintrc*",
	"**/stylelint.config.*",
	"**/.stylelintignore",
	"**/.nycrc*",
	"**/.c8rc*",
	"**/.babelrc*",
	"**/babel.config.*",
	"**/.swcrc",
	"**/webpack.config.*",
	"**/rollup.config.*",
	"**/esbuild.config.*",
	"**/tsup.config.*",
	"**/next.config.*",
	"**/astro.config.*",
	"**/turbo.json",
	"**/nx.json",
	"**/bunfig.toml",
	"**/deno.json",
	"**/deno.jsonc",
	// Python
	"**/pytest.ini",
	"**/.pytest.ini",
	"**/pytest.toml",
	"**/.pytest.toml",
	"**/conftest.py",
	"**/tox.ini",
	"**/noxfile.py",
	"**/mypy.ini",
	"**/ruff.toml",
	"**/.ruff.toml",
	"**/.flake8",
	"**/.pylintrc",
	"**/pylintrc",
	"**/.coveragerc",
	// Elixir, Gradle, Go, Ruby, Rust, PHP, C
	"**/mix.exs",
	"**/.credo.exs",
	"**/build.gradle",
	"**/build.gradle.kts",
	"**/.golangci.*",
	"**/.rspec",
	"**/.rubocop.yml",
	"**/rustfmt.toml",
	"**/.rustfmt.toml",
	"**/clippy.toml",
	"**/.clippy.toml",
	"**/phpunit.xml*",
	"**/.clang-tidy",
	"**/Rakefile",
	// Task runners
	"**/Makefile",
	"**/GNUmakefile",
	"**/justfile",
	"**/Taskfile.yml",
	"**/Taskfile.yaml",
] as const;

/** What decides a check inside `package.json`. */
export const CHECK_KEYS = [
	"scripts",
	"jest",
	"mocha",
	"ava",
	"nyc",
	"c8",
	"babel",
	"eslintConfig",
	"eslintIgnore",
	"prettier",
	"stylelint",
] as const;

const isConfig = CHECK_CONFIGS.map(globMatcher);
const MAX_MANIFEST = 4 * 1024 * 1024;
/** No link target on Linux is longer. */
const MAX_TARGET = 4096;
/** The next word is the directory a command runs in. */
const INTO = new Set(["cd", "-C", "--dir", "--prefix", "--cwd"]);

/**
 * A test that verify names is still a test an agent may write, but only by its own name: any other
 * file under `test/` may be what runs them.
 */
const isRunner = (file: string) => !isTestFile(path.posix.basename(file)) || file.endsWith(".sh");

/** From the root, or `undefined` outside the repository. */
function within(dir: string, word: string): string | undefined {
	const at = word.startsWith("/workspace/") ? word.slice("/workspace/".length) : undefined;
	if (at === undefined && word.startsWith("/")) return undefined;
	const file = path.posix.normalize(at ?? path.posix.join(dir, word)).replace(/\/+$/, "");
	return file === ".." || file.startsWith("../") ? undefined : file;
}

async function scriptsOf(git: Git, input: Input, entry: TreeEntry) {
	const found = new Map<string, string>();
	const blob = await readBlob(git, input.hostGit, entry.id, MAX_MANIFEST);
	try {
		const { scripts } = JSON.parse(blob?.toString("utf8") ?? "{}") as { scripts?: unknown };
		for (const [name, text] of Object.entries(scripts ?? {})) {
			if (typeof text === "string") found.set(name, text);
		}
	} catch {
		// Not a manifest any package manager reads.
	}
	return found;
}

/**
 * The base's files the commands name, also through the `package.json` scripts they run. Not a shell:
 * a word that names a file counts, whatever the command does with it, and one that names a script
 * counts in every package, as `pnpm -r`, `--filter` and workspaces reach them. `dirs` are the
 * directories the commands run in.
 */
async function namedFiles(
	git: Git,
	input: Input,
	tree: ReadonlyMap<string, TreeEntry>,
	commands: readonly string[],
): Promise<{ readonly files: ReadonlySet<string>; readonly dirs: ReadonlySet<string> }> {
	const ranIn = new Set<string>();
	const found = new Set<string>();
	/** The file, and each file its links lead to. */
	const follow = async (file: string) => {
		let at: string | undefined = file;
		while (at !== undefined && !found.has(at)) {
			const entry = tree.get(at);
			if (entry === undefined) return;
			found.add(at);
			if (entry.mode !== "120000") return;
			const target = await readBlob(git, input.hostGit, entry.id, MAX_TARGET);
			at = target && within(path.posix.dirname(at), target.toString("utf8"));
		}
	};
	const seen = new Set<string>();
	const packages = new Map<string, ReadonlyMap<string, string>>();
	for (const entry of tree.values()) {
		if (path.posix.basename(entry.path) !== "package.json" || !isRegular(entry.mode)) continue;
		packages.set(path.posix.dirname(entry.path), await scriptsOf(git, input, entry));
	}
	const queue = commands.map((text) => ({ text, dir: "." }));
	for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
		const words = next.text.split(/[\s;&|()<>"'`=]+/).filter((word) => word !== "");
		const dirs = new Set([next.dir]);
		let dir = next.dir;
		for (const [i, word] of words.entries()) {
			const into = INTO.has(words[i - 1] ?? "") ? within(dir, word) : undefined;
			if (into !== undefined) {
				dir = into;
				dirs.add(dir);
			}
		}
		for (const at of dirs) {
			ranIn.add(at);
			for (const word of words) {
				const file = within(at, word);
				if (file !== undefined && isRunner(file)) await follow(file);
			}
		}
		const names = words.flatMap((word) => [word, `pre${word}`, `post${word}`]);
		for (const [at, scripts] of packages) {
			for (const name of names) {
				const text = scripts.get(name);
				const key = `${at}\0${name}`;
				if (text === undefined || seen.has(key)) continue;
				seen.add(key);
				queue.push({ text, dir: at });
			}
		}
	}
	return { files: found, dirs: ranIn };
}

/** A package manager takes the nearest `package.json` at or above where it runs. */
const isAbove = (manifest: string, dir: string) => {
	const at = path.posix.dirname(manifest);
	return at === "." || dir === at || dir.startsWith(`${at}/`);
};

/**
 * The first changed path that decides what verify runs: a check's config, the checks in an existing
 * `package.json`, a new one where a command would pick it up, or a file the verify commands name. A
 * pass after such a change proves little, so a person decides.
 */
export async function checkChange(
	git: Git,
	input: Input,
	result: string,
	changed: readonly string[],
	commands: readonly string[],
): Promise<string | undefined> {
	const tree = await treeByPath(git, input.hostGit, input.commit);
	const { files, dirs } = await namedFiles(git, input, tree, commands);
	for (const file of changed) {
		if (files.has(file) || isConfig.some((test) => test(file))) return file;
		if (path.posix.basename(file).toLowerCase() !== "package.json") continue;
		if (!tree.has(file) && ![...dirs].some((dir) => isAbove(file, dir))) continue;
		const before = await manifestKeys(git, input, input.commit, file, CHECK_KEYS);
		const after = await manifestKeys(git, input, result, file, CHECK_KEYS);
		if (after === undefined || before !== after) return file;
	}
	return undefined;
}

/** The first of `locked` that is not the same file, mode included, in both commits. */
export async function lockedChange(
	git: Git,
	input: Input,
	from: string,
	to: string,
	locked: readonly string[],
): Promise<string | undefined> {
	if (locked.length === 0) return undefined;
	const before = await treeByPath(git, input.hostGit, from);
	const after = await treeByPath(git, input.hostGit, to);
	return locked.find((file) => {
		const [a, b] = [before.get(file), after.get(file)];
		return a?.id !== b?.id || a?.mode !== b?.mode;
	});
}
