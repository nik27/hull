import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import type { Docker } from "./docker/docker.ts";
import type { Attachment, RunId } from "./docker/spec.ts";
import type { Git } from "./git.ts";
import { copySnapshot, removeTree, type Snapshot } from "./snapshot.ts";
import { changedTracked, checkout, type Input, untrackedPaths } from "./workspace.ts";

/** Where every container has the checkout, and its HOME: the same paths setup wrote into. */
export const WORKSPACE = "/workspace";
export const HOME = "/home/agent";

export const COMMAND_WALL_SECONDS = 15 * 60;
/** Of each stream of a failed command. */
export const MAX_TAIL = 16 * 1024;
/** Of each setup, check and agent container. The agent needs at least 512 processes. */
export const STEP_LIMITS = { memoryMb: 4096, cpus: 2, pids: 1024 } as const;
/** The most changed paths setup reports. */
const MAX_CHANGES = 50;

export interface CommandFailure {
	/** Of the command in its list. */
	readonly index: number;
	readonly code: number;
	readonly timedOut: boolean;
	/** The last of each stream, as text. Untrusted. */
	readonly stdoutTail: string;
	readonly stderrTail: string;
}

/** What the checks run with. The containers run as `user`, who owns the copies on the host. */
export interface CheckOptions {
	readonly docker: Docker;
	readonly git: Git;
	readonly run: RunId;
	/** The agent image, by id. */
	readonly image: string;
	readonly input: Input;
	readonly user: { readonly uid: number; readonly gid: number };
	readonly commands: readonly string[];
	/** An absolute path of a directory for this run's copies. */
	readonly root: string;
	readonly wallSeconds?: number;
}

/** Keeps the last `max` bytes of a stream that is read to its end. */
export function tailOf(stream: Readable, max: number): () => string {
	let kept = Buffer.alloc(0);
	stream.on("data", (chunk: Buffer) => {
		kept = Buffer.concat([kept, chunk]);
		if (kept.length > 2 * max) kept = kept.subarray(kept.length - max);
	});
	return () => kept.subarray(Math.max(0, kept.length - max)).toString("utf8");
}

/** Runs each command in a container of its own, in order, and stops at the first that fails. */
async function runCommands(
	options: CheckOptions & {
		readonly role: "setup" | "check";
		readonly work: string;
		readonly home: string;
		readonly networks: readonly Attachment[];
	},
): Promise<CommandFailure | undefined> {
	const { docker, commands, wallSeconds = COMMAND_WALL_SECONDS } = options;
	for (const [index, command] of commands.entries()) {
		const container = await docker.start({
			run: options.run,
			role: options.role,
			image: options.image,
			command: ["bash", "-eo", "pipefail", "-c", command],
			user: options.user,
			// Nothing of the host's, and no credential: the image's own environment and HOME.
			env: { HOME },
			mounts: [
				{ host: options.work, container: WORKSPACE, readOnly: false },
				{ host: options.home, container: HOME, readOnly: false },
			],
			workdir: WORKSPACE,
			networks: options.networks,
			limits: { ...STEP_LIMITS, wallSeconds },
		});
		container.stdin.end();
		const stdout = tailOf(container.stdout, MAX_TAIL);
		const stderr = tailOf(container.stderr, MAX_TAIL);
		const { code, timedOut } = await container.exit;
		if (code !== 0 || timedOut) {
			return { index, code, timedOut, stdoutTail: stdout(), stderrTail: stderr() };
		}
	}
	return undefined;
}

export type SetupResult =
	| { readonly result: "passed"; readonly snapshot: Snapshot }
	| ({ readonly result: "failed" } & CommandFailure)
	/** Setup changed tracked files. The paths are untrusted. */
	| { readonly result: "changed"; readonly paths: readonly string[]; readonly more: number };

/**
 * Runs `setup` once on a checkout of the input, with the open network, no secrets and a HOME of
 * its own, and records what it left as the snapshot. Setup must not change a tracked file.
 */
export async function setup(options: CheckOptions): Promise<SetupResult> {
	const dir = path.join(options.root, "setup");
	mkdirSync(dir);
	const work = path.join(dir, "work");
	const home = path.join(dir, "home");
	await checkout(options.git, options.input, work);
	mkdirSync(home, { mode: 0o700 });
	if (options.commands.length > 0) {
		const network = await options.docker.createNetwork(options.run, "egress");
		const networks = [{ network: network.name }];
		const failure = await runCommands({ ...options, role: "setup", work, home, networks });
		if (failure) return { result: "failed", ...failure };
	}
	const { changed, executable } = await changedTracked(options.git, options.input, work);
	if (changed.length > 0) {
		const paths = changed.slice(0, MAX_CHANGES);
		return { result: "changed", paths, more: changed.length - paths.length };
	}
	const paths = await untrackedPaths(options.git, options.input, work);
	return { result: "passed", snapshot: { work, home, paths, executable } };
}

export type VerifyResult =
	| { readonly result: "passed" }
	| ({ readonly result: "failed" } & CommandFailure);

/**
 * Runs `verify` with no network on a fresh checkout of `commit` and a fresh copy of the snapshot,
 * and deletes both after. Nothing an earlier step changed in any other copy reaches it.
 */
export async function verify(
	options: CheckOptions & { readonly snapshot: Snapshot; readonly commit?: string },
): Promise<VerifyResult> {
	const dir = mkdtempSync(path.join(options.root, "verify-"));
	try {
		const work = path.join(dir, "work");
		const home = path.join(dir, "home");
		await checkout(options.git, options.input, work, options.commit);
		copySnapshot(options.snapshot, work, home);
		const failure = await runCommands({ ...options, role: "check", work, home, networks: [] });
		return failure ? { result: "failed", ...failure } : { result: "passed" };
	} finally {
		removeTree(dir);
	}
}
