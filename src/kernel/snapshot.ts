import {
	chmodSync,
	constants,
	cpSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import path from "node:path";

/** Copies mount at the same paths everywhere: `.venv` and editable installs hold absolute ones. */
export interface Snapshot {
	/** No container mounts it again. */
	readonly work: string;
	readonly home: string;
	/** Relative to `work`; a directory is one entry. */
	readonly paths: readonly string[];
	/** Tracked files setup made executable, as package managers do to workspace bins. */
	readonly executable: readonly string[];
}

export class SnapshotConflict extends Error {
	constructor(file: string, why: string) {
		super(`${why}: ${JSON.stringify(file)}`);
		this.name = "SnapshotConflict";
	}
}

const COPY = {
	recursive: true,
	// Links copied as links: the host follows none of what setup wrote.
	verbatimSymlinks: true,
	dereference: false,
	force: false,
	errorOnExist: true,
	preserveTimestamps: true,
	// Clone where supported: node_modules is copied once per check.
	mode: constants.COPYFILE_FICLONE,
} as const;

/** Refuses a parent that is a link or a file. */
function placeIn(root: string, relative: string): string {
	const parts = relative.split("/");
	if (parts.some((part) => part === "" || part === "." || part === "..")) {
		throw new SnapshotConflict(relative, "not a plain relative path");
	}
	let at = root;
	for (const part of parts.slice(0, -1)) {
		at = path.join(at, part);
		const stat = lstatSync(at, { throwIfNoEntry: false });
		if (stat === undefined) mkdirSync(at);
		else if (!stat.isDirectory())
			throw new SnapshotConflict(relative, "a parent is not a directory");
	}
	const target = path.join(at, parts.at(-1) ?? "");
	if (lstatSync(target, { throwIfNoEntry: false }) === undefined) return target;
	throw new SnapshotConflict(relative, "the checkout already has it");
}

/** `home` must not exist. Writes only below `work` and `home`, whatever links they hold. */
export function copySnapshot(snapshot: Snapshot, work: string, home: string): void {
	for (const relative of snapshot.paths) {
		const from = path.join(snapshot.work, relative);
		const to = placeIn(work, relative);
		// cpSync cannot copy a link that leads nowhere on the host, as `.venv/bin/python` may.
		if (lstatSync(from).isSymbolicLink()) symlinkSync(readlinkSync(from), to);
		else cpSync(from, to, COPY);
	}
	for (const relative of snapshot.executable) markExecutable(work, relative);
	cpSync(snapshot.home, home, COPY);
}

/** Follows no link: skips a path that is not a regular file below plain directories. */
function markExecutable(root: string, relative: string): void {
	const parts = relative.split("/");
	if (parts.some((part) => part === "" || part === "." || part === "..")) return;
	let at = root;
	for (const [i, part] of parts.entries()) {
		at = path.join(at, part);
		const stat = lstatSync(at, { throwIfNoEntry: false });
		const last = i === parts.length - 1;
		if (stat === undefined || (last ? !stat.isFile() : !stat.isDirectory())) return;
	}
	chmodSync(at, 0o755);
}

/** Follows no link. */
function unlock(dir: string): void {
	chmodSync(dir, 0o700);
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isDirectory()) unlock(path.join(dir, entry.name));
	}
}

/** Handles read-only directories a container wrote (a Go module cache). */
export function removeTree(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		unlock(dir);
		rmSync(dir, { recursive: true, force: true });
	}
}
