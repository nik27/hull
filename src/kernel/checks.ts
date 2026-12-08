import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import type { Docker } from "./docker/docker.ts";
import type { Attachment, ContainerSpec, Mount, RunId } from "./docker/spec.ts";
import type { Git } from "./git.ts";
import { copySnapshot, removeTree, type Snapshot } from "./snapshot.ts";
import { changedTracked, checkout, type Input, untrackedPaths } from "./workspace.ts";

/** Same paths in every container as in setup, which wrote into them. */
export const WORKSPACE = "/workspace";
export const HOME = "/home/agent";

export const COMMAND_WALL_SECONDS = 15 * 60;
/** Bytes kept per stream of a failed command. */
export const MAX_TAIL = 16 * 1024;
/** The agent needs at least 512 processes. */
export const STEP_LIMITS = { memoryMb: 4096, cpus: 2, pids: 1024 } as const;
const MAX_CHANGES = 50;

export interface CommandFailure {
	readonly index: number;
	readonly code: number;
	readonly timedOut: boolean;
	/** Untrusted. */
	readonly stdoutTail: string;
	readonly stderrTail: string;
}

/** Containers run as `user`, who owns the copies on the host. */
export interface CheckOptions {
	readonly docker: Docker;
	readonly git: Git;
	readonly run: RunId;
	/** Image id. */
	readonly image: string;
	readonly input: Input;
	readonly user: { readonly uid: number; readonly gid: number };
	readonly commands: readonly string[];
	/** Absolute. */
	readonly root: string;
	readonly wallSeconds?: number;
}

export function tailOf(stream: Readable, max: number): () => string {
	let kept = Buffer.alloc(0);
	stream.on("data", (chunk: Buffer) => {
		kept = Buffer.concat([kept, chunk]);
		if (kept.length > 2 * max) kept = kept.subarray(kept.length - max);
	});
	return () => kept.subarray(Math.max(0, kept.length - max)).toString("utf8");
}

/** Callers name each field rather than spread options, so nothing reaches a container unseen. */
export function stepSpec(
	step: Pick<CheckOptions, "run" | "image" | "user"> & {
		readonly role: "setup" | "check" | "agent";
		readonly command: readonly string[];
		readonly env?: Readonly<Record<string, string>>;
		readonly work: string;
		readonly home: string;
		readonly mounts?: readonly Mount[];
		readonly networks: readonly Attachment[];
		readonly wallSeconds: number;
	},
): ContainerSpec {
	return {
		run: step.run,
		role: step.role,
		image: step.image,
		command: step.command,
		user: step.user,
		// Nothing from the host's environment.
		env: { ...step.env, HOME },
		mounts: [
			{ host: step.work, container: WORKSPACE, readOnly: false },
			{ host: step.home, container: HOME, readOnly: false },
			...(step.mounts ?? []),
		],
		workdir: WORKSPACE,
		networks: step.networks,
		limits: { ...STEP_LIMITS, wallSeconds: step.wallSeconds },
	};
}

/** Removed if making it fails; after that, the caller removes it. */
export async function freshCopy(
	options: Pick<CheckOptions, "git" | "input" | "root">,
	prefix: string,
	snapshot: Snapshot,
	commit?: string,
): Promise<{ readonly dir: string; readonly work: string; readonly home: string }> {
	const dir = mkdtempSync(path.join(options.root, prefix));
	try {
		const work = path.join(dir, "work");
		const home = path.join(dir, "home");
		await checkout(options.git, options.input, work, commit);
		copySnapshot(snapshot, work, home);
		return { dir, work, home };
	} catch (error) {
		removeTree(dir);
		throw error;
	}
}

/** One container per command; stops at the first failure. */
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
		// No credential: the environment is HOME alone.
		const container = await docker.start(
			stepSpec({
				run: options.run,
				image: options.image,
				user: options.user,
				role: options.role,
				command: ["bash", "-eo", "pipefail", "-c", command],
				work: options.work,
				home: options.home,
				networks: options.networks,
				wallSeconds,
			}),
		);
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
	/** Setup changed tracked files. Paths are untrusted. */
	| { readonly result: "changed"; readonly paths: readonly string[]; readonly more: number };

/** Open network, no secrets. What it leaves is the snapshot; it must not change tracked files. */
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

/** No network, fresh copies: nothing an earlier step changed elsewhere reaches it. */
export async function verify(
	options: CheckOptions & { readonly snapshot: Snapshot; readonly commit?: string },
): Promise<VerifyResult> {
	const { dir, work, home } = await freshCopy(options, "verify-", options.snapshot, options.commit);
	try {
		const failure = await runCommands({ ...options, role: "check", work, home, networks: [] });
		return failure ? { result: "failed", ...failure } : { result: "passed" };
	} finally {
		removeTree(dir);
	}
}
