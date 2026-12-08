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

/**
 * What setup left: the untracked paths of its checkout, and its HOME. Every container mounts a copy
 * of them at the same paths, as `.venv` and editable installs hold absolute ones.
 */
export interface Snapshot {
	/** The setup checkout. No container mounts it again. */
	readonly work: string;
	readonly home: string;
	/** Relative to `work`, a directory as one entry. */
	readonly paths: readonly string[];
	/** Tracked files setup made executable, as package managers do to a workspace package's programs. */
	readonly executable: readonly string[];
}

/** The checkout would put something where the snapshot has to go. */
export class SnapshotConflict extends Error {
	/** Untrusted. */
	readonly path: string;

	constructor(file: string, why: string) {
		super(`${why}: ${JSON.stringify(file)}`);
		this.name = "SnapshotConflict";
		this.path = file;
	}
}

const COPY = {
	recursive: true,
	// A link stays the link it is: the host follows none of what setup wrote.
	verbatimSymlinks: true,
	dereference: false,
	force: false,
	errorOnExist: true,
	preserveTimestamps: true,
	// A clone where the filesystem has them: node_modules is copied once per check.
	mode: constants.COPYFILE_FICLONE,
} as const;

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/** Makes `relative`'s parents in `root`, refusing any that is a link or a file, and returns its path. */
function placeIn(root: string, relative: string): string {
	const parts = relative.split("/");
	if (parts.some((part) => part === "" || part === "." || part === "..")) {
		throw new SnapshotConflict(relative, "not a plain relative path");
	}
	let at = root;
	for (const part of parts.slice(0, -1)) {
		at = path.join(at, part);
		try {
			if (!lstatSync(at).isDirectory())
				throw new SnapshotConflict(relative, "a parent is not a directory");
		} catch (error) {
			if (!missing(error)) throw error;
			mkdirSync(at);
		}
	}
	const target = path.join(at, parts.at(-1) ?? "");
	try {
		lstatSync(target);
	} catch (error) {
		if (missing(error)) return target;
		throw error;
	}
	throw new SnapshotConflict(relative, "the checkout already has it");
}

/**
 * Copies the snapshot into a checkout, `work`, and to `home`, which must not exist yet. Writes
 * nowhere but below them, whatever links the checkout or the snapshot hold.
 */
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

/**
 * Makes a regular file of the checkout executable, as setup left it. Follows no link: a path the
 * checkout does not have as a regular file, below directories only, is left as it is.
 */
function markExecutable(root: string, relative: string): void {
	const parts = relative.split("/");
	if (parts.some((part) => part === "" || part === "." || part === "..")) return;
	let at = root;
	for (const [i, part] of parts.entries()) {
		at = path.join(at, part);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(at);
		} catch (error) {
			if (missing(error)) return;
			throw error;
		}
		const last = i === parts.length - 1;
		if (last ? !stat.isFile() : !stat.isDirectory()) return;
	}
	chmodSync(at, 0o755);
}

/** Makes every directory below `dir` writable, following no link, so all of it can be removed. */
function unlock(dir: string): void {
	chmodSync(dir, 0o700);
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.isDirectory()) unlock(path.join(dir, entry.name));
	}
}

/** Removes a tree that a container wrote, read-only directories (a Go module cache) included. */
export function removeTree(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		unlock(dir);
		rmSync(dir, { recursive: true, force: true });
	}
}
