import { mkdirSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { HOME, MAX_TAIL, STEP_LIMITS, tailOf, WORKSPACE } from "./checks.ts";
import {
	AGENT_TOOLS,
	claudeInvocation,
	type Effort,
	type StreamReport,
	streamReader,
} from "./claude.ts";
import type { ContainerExit, Docker } from "./docker/docker.ts";
import { type RunNetworks, stepAttachments } from "./docker/peer.ts";
import type { RunId } from "./docker/spec.ts";
import type { Git } from "./git.ts";
import { OUT_DIR, type Report, readReport } from "./report.ts";
import { copySnapshot, removeTree, type Snapshot } from "./snapshot.ts";
import { checkout, type Input } from "./workspace.ts";

export const AGENT_WALL_SECONDS = 40 * 60;

export interface AgentOptions {
	readonly docker: Docker;
	readonly git: Git;
	readonly run: RunId;
	/** The agent image, by id. */
	readonly image: string;
	readonly input: Input;
	readonly snapshot: Snapshot;
	readonly networks: RunNetworks;
	/** The run's proxy: its address and the token that is worth nothing elsewhere. */
	readonly proxy: { readonly baseUrl: string; readonly token: string };
	readonly user: { readonly uid: number; readonly gid: number };
	/** The brief. */
	readonly prompt: string;
	readonly model: string;
	readonly effort?: Effort;
	/** An absolute path of a directory for this run's copies. */
	readonly root: string;
	readonly wallSeconds?: number;
}

/** What the agent left. `dir` holds `work` and is the caller's to remove, with `removeTree`. */
export interface AgentRun {
	readonly dir: string;
	/** The agent's checkout. No container has it mounted any more. */
	readonly work: string;
	readonly exit: ContainerExit;
	readonly stream: StreamReport;
	/** Untrusted. */
	readonly stderrTail: string;
	readonly report: Report;
}

/**
 * Runs Claude Code on a fresh checkout of the input and its own copy of the snapshot, sealed: it
 * reaches the run's proxy and nothing else, and holds the run token, never the key. What it left
 * is read only after its container is gone.
 */
export async function runAgent(options: AgentOptions): Promise<AgentRun> {
	const { docker, git, input } = options;
	const dir = mkdtempSync(path.join(options.root, "agent-"));
	try {
		const work = path.join(dir, "work");
		const home = path.join(dir, "home");
		const out = path.join(dir, "out");
		await checkout(git, input, work);
		copySnapshot(options.snapshot, work, home);
		mkdirSync(out, { mode: 0o700 });
		const invocation = claudeInvocation({
			prompt: options.prompt,
			model: options.model,
			...(options.effort !== undefined && { effort: options.effort }),
			tools: AGENT_TOOLS,
			baseUrl: options.proxy.baseUrl,
			token: options.proxy.token,
		});
		const container = await docker.start({
			run: options.run,
			role: "agent",
			image: options.image,
			command: invocation.command,
			user: options.user,
			env: { ...invocation.env, HOME },
			mounts: [
				{ host: work, container: WORKSPACE, readOnly: false },
				{ host: home, container: HOME, readOnly: false },
				{ host: out, container: OUT_DIR, readOnly: false },
			],
			workdir: WORKSPACE,
			networks: stepAttachments(options.networks),
			limits: { ...STEP_LIMITS, wallSeconds: options.wallSeconds ?? AGENT_WALL_SECONDS },
		});
		const reader = streamReader();
		container.stdout.on("data", (chunk: Buffer) => reader.push(chunk));
		const stderr = tailOf(container.stderr, MAX_TAIL);
		container.stdin.end(invocation.stdin);
		const exit = await container.exit;
		// Gone, not only ended, before anything it wrote is read.
		await container.kill();
		const report = await readReport(out);
		return { dir, work, exit, stream: reader.finish(), stderrTail: stderr(), report };
	} catch (error) {
		removeTree(dir);
		throw error;
	}
}
