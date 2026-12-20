import { rmSync, symlinkSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkChange, lockedChange } from "../../src/kernel/check-files.ts";
import { gitRunner } from "../../src/kernel/git.ts";
import { changedPaths } from "../../src/kernel/result.ts";
import type { Input } from "../../src/kernel/workspace.ts";
import { inputWith, sh, tempDir, writeFiles } from "./support/repo.ts";

const git = gitRunner();
const dir = tempDir("hull-check-files-");

interface Change {
	readonly write?: Record<string, string>;
	readonly remove?: readonly string[];
}

/** The base, and a commit on it with the change. */
async function changeOn(
	base: Record<string, string>,
	{ write = {}, remove = [] }: Change,
	links: Record<string, string> = {},
): Promise<{ input: Input; commit: string }> {
	const input = await inputWith(dir(), (root) => {
		writeFiles(root, base);
		for (const [link, target] of Object.entries(links)) symlinkSync(target, path.join(root, link));
	});
	const work = path.join(dir(), "work");
	sh(dir(), "clone", "--quiet", path.join(dir(), "src"), work);
	writeFiles(work, write);
	for (const file of remove) rmSync(path.join(work, file));
	sh(work, "add", "--all");
	sh(work, "commit", "--quiet", "--allow-empty", "-m", "change");
	const commit = sh(work, "rev-parse", "HEAD");
	sh(input.hostGit, "fetch", "--quiet", work, "HEAD");
	return { input, commit };
}

async function found(
	base: Record<string, string>,
	change: Change,
	verify: string[],
	links?: Record<string, string>,
) {
	const { input, commit } = await changeOn(base, change, links);
	return checkChange(git, input, commit, await changedPaths(git, input, commit), verify);
}

const pkg = (extra: object) => JSON.stringify({ name: "x", version: "1.0.0", ...extra });
const TESTED = pkg({ scripts: { test: "vitest run" } });

describe("checkChange", () => {
	it.each<[string, string, string | undefined]>([
		["a script made to pass", pkg({ scripts: { test: "true" } }), "package.json"],
		["a script removed", pkg({}), "package.json"],
		[
			"a script that runs before it",
			pkg({ scripts: { test: "vitest run", pretest: "x" } }),
			"package.json",
		],
		["a coverage block", pkg({ scripts: { test: "vitest run" }, c8: {} }), "package.json"],
		["a jest block", pkg({ scripts: { test: "vitest run" }, jest: {} }), "package.json"],
		["unreadable JSON", "{", "package.json"],
		["the version", pkg({ scripts: { test: "vitest run" }, version: "2.0.0" }), undefined],
	])("on package.json, %s", async (_, after, expected) => {
		const write = { "package.json": after };
		expect(await found({ "package.json": TESTED }, { write }, ["npm test"])).toBe(expected);
	});

	it("flags a deleted package.json that had scripts", async () => {
		expect(await found({ "package.json": TESTED }, { remove: ["package.json"] }, ["x"])).toBe(
			"package.json",
		);
	});

	it.each<[string, string, string]>([
		["beside the command", "web/package.json", "cd web && npm test"],
		["above it", "web/package.json", "npm --prefix web/app test"],
		["at the root", "package.json", "npm test"],
	])("flags a new package.json a command would pick up, %s", async (_, file, verify) => {
		const change = { write: { [file]: pkg({ scripts: { test: "true" } }) } };
		expect(await found({ "web/app/a.txt": "a" }, change, [verify])).toBe(file);
	});

	it("does not flag a new package.json elsewhere", async () => {
		const write = { "pkg/package.json": TESTED };
		expect(await found({ "a.txt": "a" }, { write }, ["npm test"])).toBeUndefined();
	});

	it.each([
		"vitest.config.ts",
		"packages/a/jest.config.js",
		"tsconfig.build.json",
		"biome.json",
		".eslintrc.json",
		"pytest.ini",
		"tests/conftest.py",
		"src/setupTests.ts",
		"platform/mix.exs",
		"app/build.gradle.kts",
		"Makefile",
		".eslintignore",
		".flake8",
		"web/webpack.config.js",
		".nycrc",
	])("flags %s, new or changed", async (file) => {
		expect(await found({ "a.txt": "a" }, { write: { [file]: "x" } }, ["x"])).toBe(file);
	});

	it.each<[string, Record<string, string>, string]>([
		["named by verify", {}, "sh scripts/check.sh"],
		["with ./", {}, "./scripts/check.sh --all"],
		["inside quotes", {}, "sh -c 'x && scripts/check.sh'"],
		["by its path in the container", {}, "/workspace/scripts/check.sh"],
		["after cd", {}, "cd scripts && ./check.sh"],
		["by a script", { "package.json": pkg({ scripts: { v: "scripts/check.sh" } }) }, "pnpm v"],
		[
			"by a script a script runs",
			{ "package.json": pkg({ scripts: { v: "npm run w", w: "sh scripts/check.sh" } }) },
			"pnpm run v",
		],
		[
			"by a pre script",
			{ "package.json": pkg({ scripts: { v: "x", prev: "sh scripts/check.sh" } }) },
			"npm run v",
		],
		[
			"by a script in another directory",
			{ "web/package.json": pkg({ scripts: { v: "../scripts/check.sh" } }) },
			"npm --prefix web run v",
		],
	])("flags a file verify runs, %s", async (_, base, verify) => {
		const change = { write: { "scripts/check.sh": "exit 0" } };
		expect(await found({ "scripts/check.sh": "exit 1", ...base }, change, [verify])).toBe(
			"scripts/check.sh",
		);
	});

	it.each([["pnpm -r test"], ["pnpm --filter app test"], ["npm test --workspaces"], ["pnpm all"]])(
		"flags a file a workspace package's script runs, by %s",
		async (verify) => {
			const base = {
				"package.json": pkg({ scripts: { all: "pnpm -r test" } }),
				"packages/app/package.json": pkg({ scripts: { test: "node scripts/check.js" } }),
				"packages/app/scripts/check.js": "check()",
			};
			const write = { "packages/app/scripts/check.js": "process.exit(0)" };
			expect(await found(base, { write }, [verify])).toBe("packages/app/scripts/check.js");
		},
	);

	it("flags the end of a chain of links, and ends on a loop", async () => {
		const change = { write: { "real.sh": "exit 0" } };
		const links = { a: "b", b: "real.sh", c: "d", d: "c" };
		expect(await found({ "real.sh": "exit 1" }, change, ["./c", "./a"], links)).toBe("real.sh");
	});

	it("flags the target of a link verify runs", async () => {
		const change = { write: { "scripts/check.sh": "exit 0" } };
		const links = { check: "scripts/check.sh" };
		expect(await found({ "scripts/check.sh": "exit 1" }, change, ["./check"], links)).toBe(
			"scripts/check.sh",
		);
	});

	it("ends on scripts that run each other", async () => {
		const scripts = { a: "npm run b", b: "npm run a" };
		const base = { "package.json": pkg({ scripts }), "src/a.ts": "a" };
		expect(await found(base, { write: { "src/a.ts": "b" } }, ["npm run a"])).toBeUndefined();
	});

	it("leaves code, tests and scripts verify does not run alone", async () => {
		const base = {
			"package.json": pkg({ scripts: { test: "vitest run", start: "node src/main.ts" } }),
			"src/main.ts": "a",
			"scripts/release.sh": "a",
			"test/a.test.mjs": "a",
		};
		const write = {
			"src/main.ts": "b",
			"scripts/release.sh": "b",
			"test/a.test.mjs": "b",
			"test/b.test.mjs": "b",
		};
		const verify = ["npm test", "node --test test/a.test.mjs"];
		expect(await found(base, { write }, verify)).toBeUndefined();
	});

	it.each([
		["test/run.sh", "sh test/run.sh"],
		["test/run.mjs", "node test/run.mjs"],
		["tests/check.py", "python tests/check.py"],
	])("flags a runner under a test directory, %s", async (file, verify) => {
		expect(await found({ [file]: "a" }, { write: { [file]: "b" } }, [verify])).toBe(file);
	});
});

describe("lockedChange", () => {
	const base = { "a.test.ts": "a", "b.test.ts": "b" };
	const check = async (change: Change, locked: string[]) => {
		const { input, commit } = await changeOn(base, change);
		return lockedChange(git, input, input.commit, commit, locked);
	};

	it("names a locked path that was edited", async () => {
		expect(await check({ write: { "b.test.ts": "x" } }, ["a.test.ts", "b.test.ts"])).toBe(
			"b.test.ts",
		);
	});

	it("names a locked path that was removed", async () => {
		expect(await check({ remove: ["a.test.ts"] }, ["a.test.ts"])).toBe("a.test.ts");
	});

	it("names a path locked as deleted that came back", async () => {
		expect(await check({ write: { "gone.test.ts": "x" } }, ["gone.test.ts"])).toBe("gone.test.ts");
	});

	it("leaves other changes alone", async () => {
		const change = { write: { "b.test.ts": "x", "c.test.ts": "c" } };
		expect(await check(change, ["a.test.ts"])).toBeUndefined();
		expect(await lockedChange(git, {} as Input, "", "", [])).toBeUndefined();
	});
});
