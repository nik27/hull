import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	copySnapshot,
	removeTree,
	type Snapshot,
	SnapshotConflict,
} from "../../src/kernel/snapshot.ts";

let dir: string;
let snapshot: Snapshot;
let work: string;
beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), "hull-snap-"));
	const from = path.join(dir, "setup");
	mkdirSync(path.join(from, "node_modules/.bin"), { recursive: true });
	writeFileSync(path.join(from, "node_modules/x.js"), "x");
	symlinkSync("../x.js", path.join(from, "node_modules/.bin/x"));
	mkdirSync(path.join(from, "pkg/__pycache__"), { recursive: true });
	writeFileSync(path.join(from, "pkg/__pycache__/a.pyc"), "a");
	symlinkSync("/nonexistent/python3", path.join(from, "python"));
	const home = path.join(dir, "home");
	mkdirSync(path.join(home, ".cache"), { recursive: true });
	writeFileSync(path.join(home, ".cache/c"), "c");
	snapshot = {
		work: from,
		home,
		paths: ["node_modules", "pkg/__pycache__", "python"],
		executable: [],
	};
	work = path.join(dir, "work");
	mkdirSync(work);
});
afterEach(() => removeTree(dir));

describe("copySnapshot", () => {
	it("copies the paths and HOME, links as links, making missing parents", () => {
		copySnapshot(snapshot, work, path.join(dir, "copy-home"));
		expect(readFileSync(path.join(work, "node_modules/x.js"), "utf8")).toBe("x");
		expect(readlinkSync(path.join(work, "node_modules/.bin/x"))).toBe("../x.js");
		expect(readlinkSync(path.join(work, "python"))).toBe("/nonexistent/python3");
		expect(readFileSync(path.join(work, "pkg/__pycache__/a.pyc"), "utf8")).toBe("a");
		expect(readFileSync(path.join(dir, "copy-home/.cache/c"), "utf8")).toBe("c");
	});

	it("gives each copy its own files", () => {
		copySnapshot(snapshot, work, path.join(dir, "h1"));
		writeFileSync(path.join(work, "node_modules/x.js"), "planted");
		const again = path.join(dir, "work2");
		mkdirSync(again);
		copySnapshot(snapshot, again, path.join(dir, "h2"));
		expect(readFileSync(path.join(again, "node_modules/x.js"), "utf8")).toBe("x");
		expect(readFileSync(path.join(snapshot.work, "node_modules/x.js"), "utf8")).toBe("x");
	});

	it("refuses a parent that is a link in the checkout, and writes nothing through it", () => {
		const outside = path.join(dir, "outside");
		mkdirSync(outside);
		symlinkSync(outside, path.join(work, "pkg"));
		expect(() => copySnapshot(snapshot, work, path.join(dir, "h"))).toThrow(SnapshotConflict);
		expect(existsSync(path.join(outside, "__pycache__"))).toBe(false);
	});

	it("refuses a parent that is a file, and a path the checkout already has", () => {
		writeFileSync(path.join(work, "pkg"), "");
		expect(() => copySnapshot(snapshot, work, path.join(dir, "h"))).toThrow("not a directory");
		rmSync(path.join(work, "pkg"));
		rmSync(path.join(work, "node_modules"), { recursive: true, force: true });
		writeFileSync(path.join(work, "python"), "tracked");
		expect(() => copySnapshot(snapshot, work, path.join(dir, "h2"))).toThrow("already has it");
	});

	it("refuses a path that climbs out", () => {
		const bad = { ...snapshot, paths: ["../escape"] };
		expect(() => copySnapshot(bad, work, path.join(dir, "h"))).toThrow("not a plain relative path");
	});

	it("keeps a snapshot path that is a link to a directory a link", () => {
		symlinkSync("/etc", path.join(snapshot.work, "etc"));
		copySnapshot({ ...snapshot, paths: ["etc"] }, work, path.join(dir, "h"));
		expect(lstatSync(path.join(work, "etc")).isSymbolicLink()).toBe(true);
	});
});

describe("copySnapshot's executable files", () => {
	it("marks the checkout's regular files, and nothing through a link", () => {
		mkdirSync(path.join(work, "pkg"));
		writeFileSync(path.join(work, "pkg/bin.js"), "", { mode: 0o644 });
		const outside = path.join(dir, "outside");
		mkdirSync(outside);
		writeFileSync(path.join(outside, "f"), "", { mode: 0o644 });
		symlinkSync(outside, path.join(work, "linked"));
		symlinkSync(path.join(outside, "f"), path.join(work, "file-link"));
		const marked = {
			...snapshot,
			paths: [],
			executable: ["pkg/bin.js", "linked/f", "file-link", "gone.js", "../outside/f"],
		};
		copySnapshot(marked, work, path.join(dir, "h"));
		expect(lstatSync(path.join(work, "pkg/bin.js")).mode & 0o777).toBe(0o755);
		expect(lstatSync(path.join(outside, "f")).mode & 0o777).toBe(0o644);
	});
});

describe("removeTree", () => {
	it("removes read-only directories", () => {
		const ro = path.join(dir, "ro/inner");
		mkdirSync(ro, { recursive: true });
		writeFileSync(path.join(ro, "f"), "");
		chmodSync(ro, 0o555);
		chmodSync(path.dirname(ro), 0o555);
		removeTree(path.join(dir, "ro"));
		expect(existsSync(path.join(dir, "ro"))).toBe(false);
	});
});
