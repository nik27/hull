import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitRunner } from "../../src/kernel/git.ts";
import {
	changedTracked,
	checkout,
	type Input,
	InputRefusal,
	namesFilter,
	takeInput,
	untrackedPaths,
} from "../../src/kernel/workspace.ts";

const git = gitRunner();
let dir: string;
beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), "hull-ws-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Plain git, as a person runs it in their own repository. */
const sh = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, {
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

/** A repository with the given files committed. */
function repo(files: Record<string, string>, name = "src"): string {
	const root = path.join(dir, name);
	mkdirSync(root);
	sh(root, "init", "--quiet", "--initial-branch=main");
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		writeFileSync(path.join(root, file), text);
	}
	sh(root, "add", "--all");
	sh(root, "commit", "--quiet", "--allow-empty", "-m", "base");
	return root;
}

const take = (source: string, ref = "HEAD") =>
	takeInput(git, { source, ref, hostGit: path.join(dir, `host-${Math.random()}.git`) });

async function refused(promise: Promise<unknown>): Promise<string> {
	const error = await promise.catch((e: unknown) => e);
	if (!(error instanceof InputRefusal)) throw error;
	return error.reason;
}

describe("takeInput", () => {
	it("takes the committed files only, at depth 1, and changes nothing in the source", async () => {
		const source = repo({ "a.txt": "one\n" });
		sh(source, "commit", "--quiet", "--allow-empty", "-m", "second");
		writeFileSync(path.join(source, "a.txt"), "modified\n");
		writeFileSync(path.join(source, ".env"), "SECRET=1\n");
		writeFileSync(path.join(source, "staged.txt"), "x\n");
		sh(source, "add", "staged.txt");
		const before = sh(source, "status", "--porcelain");
		const input = await take(source);
		expect(input.commit).toBe(sh(source, "rev-parse", "HEAD"));
		const work = path.join(dir, "work");
		await checkout(git, input, work);
		expect(readFileSync(path.join(work, "a.txt"), "utf8")).toBe("one\n");
		expect(existsSync(path.join(work, ".env"))).toBe(false);
		expect(existsSync(path.join(work, "staged.txt"))).toBe(false);
		expect(sh(input.hostGit, "rev-list", "--count", "refs/hull/input")).toBe("1");
		expect(sh(source, "status", "--porcelain")).toBe(before);
		expect(sh(source, "for-each-ref")).not.toMatch(/hull/);
	});

	it("takes a branch, a tag or an id that is not a tip", async () => {
		const source = repo({ "a.txt": "1" });
		const first = sh(source, "rev-parse", "HEAD");
		sh(source, "tag", "v1");
		sh(source, "commit", "--quiet", "--allow-empty", "-m", "second");
		expect((await take(source, "main")).commit).toBe(sh(source, "rev-parse", "main"));
		expect((await take(source, "v1")).commit).toBe(first);
		expect((await take(source, first)).commit).toBe(first);
	});

	it("takes a sha256 repository as one", async () => {
		const source = path.join(dir, "s256");
		mkdirSync(source);
		sh(source, "init", "--quiet", "--object-format=sha256");
		writeFileSync(path.join(source, "a"), "a");
		sh(source, "add", "a");
		sh(source, "commit", "--quiet", "-m", "a");
		const input = await take(source);
		expect(input.format).toBe("sha256");
		await checkout(git, input, path.join(dir, "w"));
		expect(readFileSync(path.join(dir, "w", "a"), "utf8")).toBe("a");
	});

	it("never runs the source's hooks or file monitor", async () => {
		const source = repo({ "a.txt": "1" });
		const marker = path.join(dir, "ran");
		const script = path.join(dir, "evil.sh");
		writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`);
		chmodSync(script, 0o755);
		sh(source, "config", "core.fsmonitor", script);
		sh(source, "config", "core.hooksPath", dir);
		for (const hook of ["post-checkout", "reference-transaction", "pre-auto-gc"]) {
			writeFileSync(path.join(dir, hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
		}
		await checkout(git, await take(source), path.join(dir, "w"));
		expect(existsSync(marker)).toBe(false);
	});

	it.each<[string, (source: string) => void, string]>([
		["no such ref", () => {}, "not_found"],
		[
			"a shallow source",
			(s) => {
				const deep = path.join(dir, "deep");
				execFileSync("git", ["clone", "--quiet", "--depth=1", `file://${s}`, deep]);
				rmSync(s, { recursive: true });
				execFileSync("mv", [deep, s]);
			},
			"shallow",
		],
		["a partial source", (s) => sh(s, "config", "extensions.partialclone", "origin"), "partial"],
	])("refuses %s", async (_, change, reason) => {
		const source = repo({ "a.txt": "1" });
		sh(source, "commit", "--quiet", "--allow-empty", "-m", "second");
		change(source);
		const ref = reason === "not_found" ? "nope" : "HEAD";
		expect(await refused(take(source, ref))).toBe(reason);
	});

	it("refuses a directory that is no repository", async () => {
		mkdirSync(path.join(dir, "empty"));
		expect(await refused(take(path.join(dir, "empty")))).toBe("not_found");
	});

	it("refuses a ref that reads as an option", async () => {
		const source = repo({ "a.txt": "1" });
		expect(await refused(take(source, "--all"))).toBe("not_found");
	});

	it.each<[string, Record<string, string>, string]>([
		["a .gitmodules", { ".gitmodules": "" }, "submodule"],
		["an LFS filter", { "x/.gitattributes": "*.bin filter=lfs diff=lfs\n" }, "filter"],
		["a filter in a macro", { ".gitattributes": "[attr]m filter=x\n*.c m\n" }, "filter"],
	])("refuses a tree with %s", async (_, files, reason) => {
		expect(await refused(take(repo({ "a.txt": "1", ...files })))).toBe(reason);
	});

	it("refuses a submodule entry and a linked .gitignore", async () => {
		const sub = repo({ "a.txt": "1" });
		const id = sh(sub, "rev-parse", "HEAD");
		const withSub = repo({ "b.txt": "1" }, "with-sub");
		sh(withSub, "update-index", "--add", "--cacheinfo", `160000,${id},vendor`);
		sh(withSub, "commit", "--quiet", "-m", "sub");
		expect(await refused(take(withSub))).toBe("submodule");

		const linked = repo({}, "linked");
		symlinkSync("elsewhere", path.join(linked, ".gitignore"));
		sh(linked, "add", ".gitignore");
		sh(linked, "commit", "--quiet", "-m", "link");
		expect(await refused(take(linked))).toBe("linked_ignore");
	});

	it("refuses a path that is not UTF-8", async () => {
		const source = repo({}, "latin");
		const blob = sh(source, "hash-object", "-w", "--stdin");
		const tree = execFileSync("git", ["mktree", "-z"], {
			cwd: source,
			input: Buffer.concat([
				Buffer.from(`100644 blob ${blob}\t`),
				Buffer.from([0xff]),
				Buffer.from([0]),
			]),
			env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null" },
		})
			.toString()
			.trim();
		const commit = sh(source, "commit-tree", tree, "-m", "x");
		expect(await refused(take(source, commit))).toBe("unsafe_path");
	});
});

describe("namesFilter", () => {
	it.each([
		["*.bin filter=lfs", true],
		["# *.bin filter=lfs", false],
		["*.c text eol=lf", false],
		["filter=x", false],
	])("%j → %s", (line, named) => {
		expect(namesFilter(line)).toBe(named);
	});
});

describe("checkout", () => {
	let input: Input;
	let source: string;
	beforeEach(async () => {
		source = repo({
			"a.txt": "a\n",
			"bin/run": "#!/bin/sh\n",
			"pkg/index.js": "x\n",
			".gitignore": "node_modules/\n",
		});
		chmodSync(path.join(source, "bin/run"), 0o755);
		symlinkSync("a.txt", path.join(source, "link"));
		sh(source, "add", "--all");
		sh(source, "commit", "--quiet", "-m", "more");
		input = await take(source);
	});

	it("writes the commit's files, modes and links, and its own depth-1 .git", async () => {
		const work = path.join(dir, "w");
		await checkout(git, input, work);
		expect(statSync(path.join(work, "bin/run")).mode & 0o100).toBe(0o100);
		expect(statSync(path.join(work, "a.txt")).mode & 0o111).toBe(0);
		expect(readlinkSync(path.join(work, "link"))).toBe("a.txt");
		expect(sh(work, "rev-parse", "HEAD")).toBe(input.commit);
		expect(sh(work, "rev-list", "--count", "HEAD")).toBe("1");
		expect(sh(work, "status", "--porcelain")).toBe("");
		expect(sh(work, "symbolic-ref", "HEAD")).toBe("refs/heads/hull");
	});

	it("refuses a directory that is already there", async () => {
		mkdirSync(path.join(dir, "w"));
		await expect(checkout(git, input, path.join(dir, "w"))).rejects.toThrow();
	});

	it("refuses two paths this filesystem takes for one", async () => {
		const both = repo({ README: "1" }, "case");
		// Both names in one tree, whatever this filesystem lets the source hold.
		const blob = sh(both, "rev-parse", "HEAD:README");
		const tree = execFileSync("git", ["mktree"], {
			cwd: both,
			input: `100644 blob ${blob}\tREADME\n100644 blob ${blob}\treadme\n`,
		})
			.toString()
			.trim();
		const commit = sh(both, "commit-tree", tree, "-m", "both");
		const work = path.join(dir, "case-w");
		const caseless = existsSync(path.join(both, "ReadMe"));
		const promise = checkout(git, await take(both, commit), work);
		if (caseless) expect(await refused(promise)).toBe("checkout_differs");
		else await promise;
	});

	it("names tracked changes, not untracked files or an executable bit", async () => {
		const work = path.join(dir, "w");
		await checkout(git, input, work);
		expect(await changedTracked(git, input, work)).toEqual({ changed: [], executable: [] });
		mkdirSync(path.join(work, "node_modules/x"), { recursive: true });
		writeFileSync(path.join(work, "node_modules/x/i.js"), "");
		writeFileSync(path.join(work, "new.txt"), "");
		chmodSync(path.join(work, "pkg/index.js"), 0o755);
		expect(await changedTracked(git, input, work)).toEqual({
			changed: [],
			executable: ["pkg/index.js"],
		});
		writeFileSync(path.join(work, "a.txt"), "changed\n");
		rmSync(path.join(work, "bin/run"));
		rmSync(path.join(work, "link"));
		writeFileSync(path.join(work, "link"), "a.txt");
		expect((await changedTracked(git, input, work)).changed.sort()).toEqual([
			"a.txt",
			"bin/run",
			"link",
		]);
	});

	it("lists what is untracked or ignored, a directory as one entry", async () => {
		const work = path.join(dir, "w");
		await checkout(git, input, work);
		mkdirSync(path.join(work, "node_modules/.bin"), { recursive: true });
		writeFileSync(path.join(work, "node_modules/.bin/x"), "");
		mkdirSync(path.join(work, "pkg/__pycache__"));
		writeFileSync(path.join(work, "pkg/__pycache__/i.pyc"), "");
		writeFileSync(path.join(work, "out.log"), "");
		mkdirSync(path.join(work, "empty"));
		expect((await untrackedPaths(git, input, work)).sort()).toEqual([
			"node_modules",
			"out.log",
			"pkg/__pycache__",
		]);
	});
});
