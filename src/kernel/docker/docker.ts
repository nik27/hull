import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { envFile, RUN_LABEL, runArgs } from "./args.ts";
import { type DockerEnv, type DockerRunner, dockerRunner, must } from "./cli.ts";
import { assertEngine } from "./engine.ts";
import { removeContainers, removeLabelled, removeLeftovers } from "./leftovers.ts";
import { createNetwork } from "./networks.ts";
import { ownerOf } from "./owner.ts";
import {
	type ContainerSpec,
	checkSpec,
	type Network,
	type NetworkKind,
	type RunId,
} from "./spec.ts";

export interface ContainerExit {
	readonly code: number;
	/** Only the wall limit; a command exiting with the same code is not timed out. */
	readonly timedOut: boolean;
}

export interface Container {
	readonly id: string;
	readonly stdin: Writable;
	readonly stdout: Readable;
	readonly stderr: Readable;
	/** Never rejects. A container that could not be started exits non-zero. */
	readonly exit: Promise<ContainerExit>;
	/** Resolves once the container is gone. Safe to call twice. */
	kill(): Promise<void>;
}

export interface Docker {
	createNetwork(run: RunId, kind: NetworkKind): Promise<Network>;
	start(spec: ContainerSpec): Promise<Container>;
	/** The run's containers and networks, and nothing else. */
	removeRun(run: RunId): Promise<void>;
	/** Removes what dead owners left. Returns the removed names. */
	sweep(): Promise<string[]>;
	/** For commands other than `run` and `build`, on the pinned daemon. */
	runner(): Promise<DockerRunner>;
	/**
	 * Keeps the CLI's config: buildx is found through it, and a private base needs its credentials.
	 * No container runs this way.
	 */
	builder(): Promise<DockerRunner>;
}

/** Missing, and only root could create it. */
const NO_CONFIG = "/var/empty/hull";
/** `timeout`'s exit codes after TERM and after KILL. */
const WALL_CODES = new Set([124, 137]);
const KILL_GRACE_MS = 5_000;

interface Daemon {
	readonly env: DockerEnv;
	readonly docker: DockerRunner;
	readonly builder: DockerRunner;
}

/** A read descriptor of a private, already unlinked file. */
function unlinkedFile(text: string): number {
	const dir = mkdtempSync(path.join(tmpdir(), "hull-env-"));
	try {
		const file = path.join(dir, "env");
		writeFileSync(file, text, { mode: 0o600 });
		return openSync(file, "r");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The wall limit holds even if this process dies. */
export function docker(options: {
	readonly env: DockerEnv;
	/** Replaces the CLI for every command but `run`. */
	readonly docker?: DockerRunner;
	readonly owner?: string;
}): Docker {
	const owner = options.owner ?? ownerOf(process.pid);

	let found: Promise<Daemon> | undefined;
	/** Pinned at first use, whatever the context becomes later. */
	const daemon = () => {
		found ??= locate().catch((error: unknown) => {
			found = undefined;
			throw error;
		});
		return found;
	};
	async function locate(): Promise<Daemon> {
		const first = options.docker ?? dockerRunner(options.env);
		const host = await must(first, [
			"context",
			"inspect",
			"--format",
			"{{.Endpoints.docker.Host}}",
		]);
		// The CLI's config can hold proxies, credentials included, that it adds to every container.
		const env = { ...options.env, DOCKER_HOST: host, DOCKER_CONFIG: NO_CONFIG };
		// BuildKit, or a clear error: the legacy builder knows no stages or TARGETARCH.
		const build = { ...options.env, DOCKER_HOST: host, DOCKER_BUILDKIT: "1" };
		return {
			env,
			docker: options.docker ?? dockerRunner(env),
			builder: options.docker ?? dockerRunner(build),
		};
	}
	let checked = false;
	/** Checks the Engine before creating; removing works on any. */
	async function engine(): Promise<Daemon> {
		const found = await daemon();
		if (!checked) await assertEngine(found.docker);
		checked = true;
		return found;
	}

	function launch(spec: ContainerSpec, { env, docker: runner }: Daemon): Container {
		const name = `hull-${randomUUID()}`;
		const started = performance.now();
		const fd = unlinkedFile(envFile(spec));
		let child: ReturnType<typeof spawn>;
		try {
			// A group of its own: a Ctrl-C to the host's group would reach the container.
			child = spawn("docker", runArgs(spec, name, owner), {
				env: { ...env },
				stdio: ["pipe", "pipe", "pipe", fd],
				detached: true,
			});
		} finally {
			closeSync(fd);
		}
		const [stdin, stdout, stderr] = [child.stdin, child.stdout, child.stderr] as [
			Writable,
			Readable,
			Readable,
		];
		stdin.on("error", () => {});
		let killed = false;
		const exit = new Promise<ContainerExit>((resolve) => {
			let over = false;
			const settle = async (code: number | null) => {
				if (over) return;
				over = true;
				// A client that died or lost the daemon says nothing about its container.
				if (code === null || code === 125) await removeContainers(runner, [name]).catch(() => {});
				const late = performance.now() - started >= spec.limits.wallSeconds * 1000;
				const ended = code ?? 137;
				resolve({ code: ended, timedOut: !killed && late && WALL_CODES.has(ended) });
			};
			child.on("error", () => settle(127));
			child.on("close", settle);
		});
		async function kill() {
			killed = true;
			await runner(["kill", name], { timeoutMs: KILL_GRACE_MS }).catch(() => undefined);
			// A client nobody reads from can block; without it the container is removed by name.
			const timer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
			await exit;
			clearTimeout(timer);
			// `--rm` removes it only after its client has seen it end.
			await removeContainers(runner, [name]);
		}
		return { id: name, stdin, stdout, stderr, exit, kill };
	}

	return {
		async createNetwork(run, kind) {
			return createNetwork((await engine()).docker, run, kind, owner);
		},
		async start(spec) {
			checkSpec(spec);
			return launch(spec, await engine());
		},
		async removeRun(run) {
			await removeLabelled((await daemon()).docker, RUN_LABEL, run);
		},
		async sweep() {
			return removeLeftovers((await daemon()).docker);
		},
		async runner() {
			return (await daemon()).docker;
		},
		async builder() {
			return (await daemon()).builder;
		},
	};
}
