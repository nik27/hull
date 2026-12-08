import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dependencyChange } from "../../src/kernel/deps.ts";
import { gitRunner } from "../../src/kernel/git.ts";
import { BUILT_IN_REFUSED, globMatcher, refusedPath } from "../../src/kernel/refused.ts";
import {
	caseCollision,
	changedPaths,
	makeResult,
	ResultRefusal,
	scan,
} from "../../src/kernel/result.ts";
import type { Snapshot } from "../../src/kernel/snapshot.ts";
import { checkout, type Input, takeInput } from "../../src/kernel/workspace.ts";
import { makeRepo, sh, writeFiles } from "./support/repo.ts";

const git = gitRunner();
let dir: string;
let work: string;
let input: Input;
let snapshot: Snapshot;
const AT = new Date("2026-12-08T12:00:00Z");

async function start(
	files: Record<string, string>,
	paths: string[] = [],
	executable: string[] = [],
) {
	const source = makeRepo(path.join(dir, "src"), files);
	input = await takeInput(git, { source, ref: "HEAD", hostGit: path.join(dir, "host.git") });
	work = path.join(dir, "work");
	await checkout(git, input, work);
	snapshot = { work: path.join(dir, "setup"), home: path.join(dir, "home"), paths, executable };
}

const make = () => makeResult(git, { input, snapshot, work, title: "add a test\nmore", at: AT });
async function made(): Promise<string> {
	const result = await make();
	if (result.kind !== "made") throw new Error("no commit");
	return result.commit;
}
const show = (commit: string, ...args: string[]) => sh(input.hostGit, ...args, commit);
async function reason(promise: Promise<unknown>): Promise<string> {
	const error = await promise.catch((e: unknown) => e);
	if (!(error instanceof ResultRefusal)) throw error;
	return error.reason;
}

beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), "hull-result-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("makeResult", () => {
	it("commits the files on the base, by a fixed identity, with the task's first line", async () => {
		await start({ "a.txt": "a\n", "old.txt": "x" });
		writeFileSync(path.join(work, "a.txt"), "changed\n");
		writeFileSync(path.join(work, "new.txt"), "new\n");
		rmSync(path.join(work, "old.txt"));
		const commit = await made();
		expect(show(commit, "log", "-1", "--format=%P|%an <%ae>|%cn|%at|%s")).toBe(
			`${input.commit}|hull <hull@localhost>|hull|${AT.getTime() / 1000}|add a test`,
		);
		expect((await changedPaths(git, input, commit)).sort()).toEqual([
			"a.txt",
			"new.txt",
			"old.txt",
		]);
	});

	it("is no_change when the files are the base's", async () => {
		await start({ "a.txt": "a" });
		expect(await make()).toEqual({ kind: "no_change" });
	});

	it("never opens the agent's .git: its commits, index, config and hooks change nothing", async () => {
		await start({ "a.txt": "a", ".gitignore": "*.log\n" });
		writeFileSync(path.join(work, "a.txt"), "agent");
		sh(work, "add", "a.txt");
		sh(work, "commit", "--quiet", "-m", "agent's own");
		writeFileSync(path.join(work, ".git", "info", "exclude"), "a.txt\n");
		sh(work, "config", "core.hooksPath", "/nonexistent");
		const marker = path.join(dir, "ran");
		writeFileSync(path.join(work, ".git/hooks/post-index-change"), `#!/bin/sh\ntouch ${marker}\n`, {
			mode: 0o755,
		});
		const commit = await made();
		expect(show(commit, "log", "-1", "--format=%an")).toBe("hull");
		expect(show(`${commit}:a.txt`, "cat-file", "blob")).toBe("agent");
		expect(existsSync(marker)).toBe(false);
	});

	it("leaves out the snapshot paths and what .gitignore ignores", async () => {
		await start({ "a.txt": "a", ".gitignore": "dist/\n" }, [
			"node_modules",
			"pkg/.venv",
			"out.log",
		]);
		writeFiles(work, {
			"node_modules/x.js": "",
			"pkg/.venv/bin/py": "",
			"out.log": "",
			"dist/b.js": "",
			"src/new.ts": "x",
		});
		const commit = await made();
		expect(await changedPaths(git, input, commit)).toEqual(["src/new.ts"]);
	});

	it("leaves out a snapshot path .gitignore also ignores, or that the agent un-ignores", async () => {
		await start({ "a.txt": "a", ".gitignore": "node_modules/\n" }, ["node_modules", "odd [x]*"]);
		writeFiles(work, { "node_modules/x.js": "", "odd [x]*/f": "", "src/new.ts": "x" });
		expect(await changedPaths(git, input, await made())).toEqual(["src/new.ts"]);
		writeFileSync(path.join(work, ".gitignore"), "!node_modules/\n!/node_modules\n");
		expect((await changedPaths(git, input, await made())).sort()).toEqual([
			".gitignore",
			"src/new.ts",
		]);
	});

	it("keeps a tracked file setup made executable at its committed mode", async () => {
		await start({ "bin/cli.js": "x", "run.sh": "y" }, [], ["bin/cli.js"]);
		chmodSync(path.join(work, "bin/cli.js"), 0o755);
		chmodSync(path.join(work, "run.sh"), 0o755);
		const commit = await made();
		expect(show(commit, "ls-tree", "-r")).toMatch(
			/^100644 blob \w+\tbin\/cli\.js\n100755 blob \w+\trun\.sh$/,
		);
	});

	it("keeps links as links", async () => {
		await start({ "a.txt": "a" });
		symlinkSync("/etc/passwd", path.join(work, "pw"));
		const commit = await made();
		expect(show(commit, "ls-tree", "-r")).toMatch(/^120000 blob \w+\tpw$/m);
	});

	it.each<[string, (work: string) => void, string]>([
		[
			"a nested .git",
			(w) => mkdirSync(path.join(w, "vendor/lib/.git"), { recursive: true }),
			"nested_repo",
		],
		["a .GIT", (w) => writeFiles(w, { "pkg/.GIT": "" }), "nested_repo"],
		["a FIFO", (w) => execFileSync("mkfifo", [path.join(w, "pipe")]), "special_file"],
		[
			"an unreadable file",
			(w) => {
				writeFileSync(path.join(w, "secret"), "");
				chmodSync(path.join(w, "secret"), 0);
			},
			"unreadable",
		],
	])("refuses %s", async (_, plant, expected) => {
		await start({ "a.txt": "a" });
		plant(work);
		expect(await reason(make())).toBe(expected);
	});

	// APFS takes no name that is not UTF-8.
	it.skipIf(process.platform === "darwin")("refuses a name that is not UTF-8", async () => {
		await start({ "a.txt": "a" });
		writeFileSync(Buffer.from([...Buffer.from(`${work}/`), 0xff]), "");
		expect(await reason(make())).toBe("unsafe_path");
	});

	it("refuses passing the entry, byte and depth caps", async () => {
		await start({ "a.txt": "a" });
		writeFiles(work, { "d/1": "", "d/2": "", big: "x".repeat(100) });
		const caps = { entries: 1000, bytes: 1000, depth: 64 };
		await expect(scan(work, new Set(), { ...caps, entries: 3 })).rejects.toThrow("too_large");
		await expect(scan(work, new Set(), { ...caps, bytes: 50 })).rejects.toThrow("too_large");
		await expect(scan(work, new Set(), { ...caps, depth: 1 })).rejects.toThrow("too_large");
		expect((await scan(work, new Set(["d"]), caps)).has("d/1")).toBe(false);
	});

	it("refuses a case collision where the filesystem folds case", async () => {
		expect(caseCollision(["src/A.ts", "lib/x", "SRC/b.ts"])).toBe("SRC");
		expect(caseCollision(["a/b", "a/c"])).toBeUndefined();
	});
});

describe("globMatcher", () => {
	it.each<[string, string, boolean]>([
		[".github/workflows/**", ".github/workflows/ci.yml", true],
		[".github/workflows/**", ".github/workflows", true],
		[".github/workflows/**", ".GitHub/Workflows/ci.yml", true],
		[".github/workflows/**", "x/.github/workflows/ci.yml", false],
		["**/CLAUDE.md", "CLAUDE.md", true],
		["**/CLAUDE.md", "pkg/a/claude.md", true],
		["**/CLAUDE.md", "CLAUDE.md.bak", false],
		["**/.claude/**", "pkg/.claude/settings.json", true],
		["infra/*.tf", "infra/main.tf", true],
		["infra/*.tf", "infra/x/main.tf", false],
		["a?c", "abc", true],
		["a.c", "abc", false],
	])("%s ~ %s → %s", (glob, file, matched) => {
		expect(globMatcher(glob)(file)).toBe(matched);
	});

	it("covers the built-in list", () => {
		expect(BUILT_IN_REFUSED).toContain(".hull.json");
	});
});

describe("refusedPath", () => {
	async function changedBy(files: Record<string, string>, edit: (work: string) => void) {
		await start(files);
		edit(work);
		const commit = await made();
		return { commit, changed: await changedPaths(git, input, commit) };
	}

	it.each([
		".github/workflows/ci.yml",
		"CLAUDE.md",
		"pkg/AGENTS.md",
		".claude/settings.json",
		".hull.json",
		".vscode/tasks.json",
		".devcontainer/devcontainer.json",
		"sub/.envrc",
	])("refuses %s", async (file) => {
		const { commit, changed } = await changedBy({ "a.txt": "a" }, (w) =>
			writeFiles(w, { [file]: "x" }),
		);
		expect(await refusedPath(git, input, commit, changed, [])).toBe(file);
	});

	it("adds the repository's own globs", async () => {
		const { commit, changed } = await changedBy({ "a.txt": "a" }, (w) =>
			writeFiles(w, { "infra/main.tf": "x", "src/a.ts": "y" }),
		);
		expect(await refusedPath(git, input, commit, changed, ["infra/**"])).toBe("infra/main.tf");
		expect(await refusedPath(git, input, commit, changed, [])).toBeUndefined();
	});

	it("refuses an edit through a link at a refused path", async () => {
		const { commit, changed } = await changedBy({ "docs/rules.md": "rules" }, (w) => {
			writeFileSync(path.join(w, "docs/rules.md"), "new rules");
		});
		expect(await refusedPath(git, input, commit, changed, [])).toBeUndefined();
		rmSync(dir, { recursive: true, force: true });
		mkdirSync(dir);
		const source = makeRepo(path.join(dir, "src"), {
			"docs/rules.md": "rules",
			"conf/ci.yml": "x",
		});
		symlinkSync("docs/rules.md", path.join(source, "CLAUDE.md"));
		mkdirSync(path.join(source, ".github"));
		symlinkSync("../conf", path.join(source, ".github/workflows"));
		sh(source, "add", "--all");
		sh(source, "commit", "--quiet", "-m", "links");
		input = await takeInput(git, { source, ref: "HEAD", hostGit: path.join(dir, "h2.git") });
		work = path.join(dir, "w2");
		await checkout(git, input, work);
		snapshot = { ...snapshot, paths: [], executable: [] };
		writeFileSync(path.join(work, "docs/rules.md"), "new rules");
		const first = await made();
		expect(await refusedPath(git, input, first, await changedPaths(git, input, first), [])).toBe(
			"docs/rules.md",
		);
		writeFileSync(path.join(work, "docs/rules.md"), "rules");
		writeFileSync(path.join(work, "conf/ci.yml"), "changed");
		const second = await made();
		expect(await refusedPath(git, input, second, await changedPaths(git, input, second), [])).toBe(
			"conf/ci.yml",
		);
	});

	/** A base with links made by `link` in the source, and the refused path the agent's edit hits. */
	async function throughLinks(
		files: Record<string, string>,
		links: Record<string, string>,
		edit: (work: string) => void,
		extra: string[] = [],
	) {
		const source = makeRepo(path.join(dir, "src"), files);
		for (const [at, target] of Object.entries(links)) {
			mkdirSync(path.dirname(path.join(source, at)), { recursive: true });
			symlinkSync(target, path.join(source, at));
		}
		sh(source, "add", "--all");
		sh(source, "commit", "--quiet", "--allow-empty", "-m", "links");
		input = await takeInput(git, { source, ref: "HEAD", hostGit: path.join(dir, "host.git") });
		work = path.join(dir, "work");
		await checkout(git, input, work);
		snapshot = { work, home: work, paths: [], executable: [] };
		edit(work);
		const commit = await made();
		return refusedPath(git, input, commit, await changedPaths(git, input, commit), extra);
	}

	it("follows a link written with a trailing slash", async () => {
		const hit = await throughLinks({ "cfg/settings.json": "{}" }, { ".claude": "cfg/" }, (w) =>
			writeFileSync(path.join(w, "cfg/settings.json"), '{"x":1}'),
		);
		expect(hit).toBe("cfg/settings.json");
	});

	it("refuses a new link that puts an existing file at a refused path", async () => {
		const hit = await throughLinks({ "tools/tasks.json": "{}" }, {}, (w) =>
			symlinkSync("tools", path.join(w, ".vscode")),
		);
		expect(hit).toBe(".vscode");
	});

	it("refuses a link moved to lead to a workflow", async () => {
		const hit = await throughLinks(
			{ "meta/workflows/ci.yml": "on: push", "docs/x.md": "" },
			{ ".github": "docs" },
			(w) => {
				rmSync(path.join(w, ".github"));
				symlinkSync("meta", path.join(w, ".github"));
			},
		);
		expect(hit).toBe(".github");
	});

	it("matches a repository glob with no slash at any depth", async () => {
		const hit = await throughLinks(
			{ "a.txt": "a" },
			{},
			(w) => writeFiles(w, { "certs/k.pem": "" }),
			["*.pem"],
		);
		expect(hit).toBe("certs/k.pem");
	});
});

describe("dependencyChange", () => {
	const pkg = (extra: object) => JSON.stringify({ name: "x", version: "1.0.0", ...extra });

	it.each([
		"pnpm-lock.yaml",
		"packages/a/package-lock.json",
		"uv.lock",
		"pyproject.toml",
		"requirements-dev.txt",
		"go.sum",
		"Cargo.lock",
		".npmrc",
	])("flags %s", async (file) => {
		await start({ "a.txt": "a" });
		writeFiles(work, { [file]: "x" });
		const commit = await made();
		expect(await dependencyChange(git, input, commit, await changedPaths(git, input, commit))).toBe(
			file,
		);
	});

	it.each<[string, string, string | undefined]>([
		["a dependency", pkg({ dependencies: { a: "1" } }), "package.json"],
		["a dev dependency", pkg({ devDependencies: { b: "1" } }), "package.json"],
		["an override", pkg({ pnpm: { overrides: {} } }), "package.json"],
		[
			"scripts and version only",
			JSON.stringify({ name: "x", version: "2.0.0", scripts: { t: "x" } }),
			undefined,
		],
		["unreadable JSON", "{", "package.json"],
	])("on package.json, %s", async (_, after, expected) => {
		await start({ "package.json": pkg({}) });
		writeFileSync(path.join(work, "package.json"), after);
		const commit = await made();
		expect(await dependencyChange(git, input, commit, await changedPaths(git, input, commit))).toBe(
			expected,
		);
	});

	it("does not flag a new package.json with no dependencies", async () => {
		await start({ "a.txt": "a" });
		writeFiles(work, { "pkg/package.json": pkg({ scripts: {} }) });
		const commit = await made();
		expect(
			await dependencyChange(git, input, commit, await changedPaths(git, input, commit)),
		).toBeUndefined();
	});
});
