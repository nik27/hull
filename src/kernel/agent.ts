import { mkdirSync } from "node:fs";
import path from "node:path";
import { freshCopy, MAX_TAIL, stepSpec, tailOf } from "./checks.ts";
import {
	AGENT_TOOLS,
	claudeInvocation,
	type Effort,
	type ModelAccess,
	type StreamReport,
	streamReader,
} from "./claude.ts";
import type { ContainerExit, Docker } from "./docker/docker.ts";
import { type RunNetworks, stepAttachments } from "./docker/peer.ts";
import type { RunId } from "./docker/spec.ts";
import type { Git } from "./git.ts";
import { OUT_DIR, type Report, readReport } from "./report.ts";
import { removeTree, type Snapshot } from "./snapshot.ts";
import type { Input } from "./workspace.ts";

export const AGENT_WALL_SECONDS = 40 * 60;

export interface AgentOptions {
	readonly docker: Docker;
	readonly git: Git;
	readonly run: RunId;
	/** Image id. */
	readonly image: string;
	readonly input: Input;
	readonly snapshot: Snapshot;
	readonly networks: RunNetworks;
	/** A run token worth nothing outside its proxy, or the subscription token through the tunnel. */
	readonly access: ModelAccess;
	readonly user: { readonly uid: number; readonly gid: number };
	readonly prompt: string;
	readonly model: string;
	readonly effort?: Effort;
	/** Absolute. */
	readonly root: string;
	readonly wallSeconds?: number;
	/** Where the work starts; the base when not given. */
	readonly commit?: string;
	/** `AGENT_TOOLS` when not given. */
	readonly tools?: readonly string[];
}

/** The caller removes `dir` (which holds `work`) with `removeTree`. */
export interface AgentRun {
	readonly dir: string;
	/** No container has it mounted any more. */
	readonly work: string;
	/** What it wrote to `/hull/out`; read only with `readOutFile`. */
	readonly out: string;
	readonly exit: ContainerExit;
	readonly stream: StreamReport;
	/** Untrusted. */
	readonly stderrTail: string;
	readonly report: Report;
}

/**
 * Sealed: reaches only the run's peer, and never holds the key. Its work is read
 * only after its container is gone.
 */
export async function runAgent(options: AgentOptions): Promise<AgentRun> {
	const { docker } = options;
	const { dir, work, home } = await freshCopy(options, "agent-", options.snapshot, options.commit);
	try {
		const out = path.join(dir, "out");
		mkdirSync(out, { mode: 0o700 });
		const invocation = claudeInvocation({
			prompt: options.prompt,
			model: options.model,
			...(options.effort !== undefined && { effort: options.effort }),
			tools: options.tools ?? AGENT_TOOLS,
			access: options.access,
		});
		const container = await docker.start(
			stepSpec({
				run: options.run,
				image: options.image,
				user: options.user,
				role: "agent",
				command: invocation.command,
				env: invocation.env,
				work,
				home,
				mounts: [{ host: out, container: OUT_DIR, readOnly: false }],
				networks: stepAttachments(options.networks),
				wallSeconds: options.wallSeconds ?? AGENT_WALL_SECONDS,
			}),
		);
		const reader = streamReader();
		container.stdout.on("data", (chunk: Buffer) => reader.push(chunk));
		const stderr = tailOf(container.stderr, MAX_TAIL);
		container.stdin.end(invocation.stdin);
		const exit = await container.exit;
		// Removed, not only ended, before anything it wrote is read.
		await container.kill();
		const report = await readReport(out);
		return { dir, work, out, exit, stream: reader.finish(), stderrTail: stderr(), report };
	} catch (error) {
		removeTree(dir);
		throw error;
	}
}
