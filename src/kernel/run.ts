import { mkdirSync } from "node:fs";
import path from "node:path";
import { defaultPipeline } from "../modules/default.ts";
import { AGENT_WALL_SECONDS } from "./agent.ts";
import { repoInstructions } from "./brief.ts";
import { setup } from "./checks.ts";
import { ConfigError, readConfig } from "./config.ts";
import {
	commandFailed,
	createContext,
	detailOf,
	INFRA_BACKOFF_MS,
	type RunAuth,
} from "./context.ts";
import type { Docker } from "./docker/docker.ts";
import type { Git } from "./git.ts";
import { agentImage, proxyImage } from "./image.ts";
import type { Decision } from "./outcome.ts";
import { type Pipeline, runPipeline } from "./pipeline.ts";
import { ResultRefusal } from "./result.ts";
import { removeTree } from "./snapshot.ts";
import {
	type CallRecord,
	type RunEvent,
	type RunFiles,
	type RunRecord,
	SCRATCH_DIR,
	type Tokens,
} from "./store.ts";
import { InputRefusal, takeInput } from "./workspace.ts";

export type { RunAuth };

/** Dollars the agent may spend in one run. */
export const SPEND_CAP_USD = 5;
export const RUN_WALL_MS = 60 * 60_000;
export const DEFAULT_MODEL = "claude-sonnet-5-5";

export interface TaskOptions {
	readonly docker: Docker;
	readonly git: Git;
	/** From `createRun`; task, repository, model and cap are read from its record. */
	/** Made with the subscription token as its secret, when there is one. */
	readonly files: RunFiles;
	readonly auth: RunAuth;
	readonly user: { readonly uid: number; readonly gid: number };
	/** `stop` or Ctrl-C; the run then ends `stopped`. */
	readonly signal?: AbortSignal;
	readonly wallMs?: number;
	/** Most one agent call may take. */
	readonly agentWallSeconds?: number;
	/** Before an agent call that failed on the API or its peer runs again. */
	readonly infraBackoffMs?: number;
	/** The default pipeline when not given. */
	readonly pipeline?: Pipeline;
	/** Image ids; built when not given. */
	readonly images?: { readonly agent: string; readonly proxy: string };
	readonly onEvent?: (event: RunEvent) => void;
	/** Each agent or review call, once its entry is in the record. */
	readonly onCall?: (call: CallRecord) => void;
	/** The run's spend while calls run, and after each; api-key runs only. */
	readonly onSpend?: (spent: number, tokens: Tokens) => void;
}

type Ending = Decision & Partial<Pick<RunRecord, "failed">>;

class Aborted extends Error {}

function failureOf(error: unknown): Ending {
	if (error instanceof InputRefusal) {
		return { outcome: "failed", reason: "input_refused", detail: detailOf(error.summary) };
	}
	if (error instanceof ConfigError) {
		return { outcome: "failed", reason: "config", detail: detailOf(error.message) };
	}
	if (error instanceof ResultRefusal) {
		return { outcome: "failed", reason: "result_refused", detail: detailOf(error.summary) };
	}
	const message = error instanceof Error ? error.message : String(error);
	return { outcome: "failed", reason: "error", detail: detailOf(message) };
}

/** Never rejects: the outcome is in the record. Docker and disk leftovers are always removed. */
export async function runTask(options: TaskOptions): Promise<RunRecord> {
	const { docker, files } = options;
	const run = files.record().id;
	const wallMs = options.wallMs ?? RUN_WALL_MS;
	const deadline = Date.now() + wallMs;
	const wall = AbortSignal.timeout(wallMs);
	const signal = options.signal ? AbortSignal.any([options.signal, wall]) : wall;
	const removeRun = () => docker.removeRun(run).catch(() => {});
	// Containers end now; the waiting step returns, and the run stops after it.
	const onAbort = () => void removeRun();
	signal.addEventListener("abort", onAbort, { once: true });
	const check = () => {
		if (signal.aborted) throw new Aborted();
	};
	// Nothing starts once stopped; anything that started during the stop is ended at once.
	const guarded: Docker = {
		...docker,
		async createNetwork(id, kind) {
			check();
			return docker.createNetwork(id, kind);
		},
		async start(spec) {
			check();
			const container = await docker.start(spec);
			if (signal.aborted) {
				await container.kill();
				throw new Aborted();
			}
			return container;
		},
	};
	const scratch = path.join(files.dir, SCRATCH_DIR);
	let ending: Ending;
	try {
		const { auth } = options;
		if (auth.kind === "subscription" && files.secret?.inText(auth.token) !== true) {
			throw new Error("a subscription run's store must redact its token");
		}
		mkdirSync(scratch, { mode: 0o700 });
		ending = await steps(
			{ ...options, docker: guarded },
			scratch,
			{ signal, deadline, wallMs },
			check,
		);
	} catch (error) {
		ending = options.signal?.aborted
			? { outcome: "stopped" }
			: wall.aborted
				? { outcome: "failed", reason: "run_wall" }
				: failureOf(error);
	} finally {
		signal.removeEventListener("abort", onAbort);
		await removeRun();
		try {
			removeTree(scratch);
		} catch {}
	}
	// A secret in anything written ends the run here, whatever else happened.
	ending = files.clean(ending);
	if (files.leaked() && ending.reason !== "token_leak") {
		ending = {
			outcome: "needs_you",
			reason: "token_leak",
			detail: "the run's output held the token",
		};
	}
	// Event first: `show --follow` stops at the record's end, then reads events once more.
	options.onEvent?.(files.event("end", [ending.outcome, ending.reason].filter(Boolean).join(": ")));
	return files.update({ state: "ended", endedAt: new Date().toISOString(), ...ending });
}

async function steps(
	options: TaskOptions,
	scratch: string,
	at: { readonly signal: AbortSignal; readonly deadline: number; readonly wallMs: number },
	stopped: () => void,
): Promise<Ending> {
	const { docker, git, files } = options;
	const record = files.record();
	const run = record.id;
	const say = (step: string, text: string, call?: number) =>
		options.onEvent?.(files.event(step, text, undefined, call));

	say("input", `${record.repo} at ${record.ref}`);
	await docker.sweep();
	const input = await takeInput(git, {
		source: record.repo,
		ref: record.ref,
		hostGit: path.join(scratch, "host.git"),
	});
	files.update({ base: input.commit });
	const config = await readConfig(git, input);
	stopped();

	say("image", "building the agent image");
	let images = options.images;
	if (images === undefined) {
		const builder = await docker.builder();
		images = { agent: await agentImage(builder, config.image), proxy: await proxyImage(builder) };
	}
	stopped();

	say("setup", `${config.setup.length} commands`);
	const root = path.join(scratch, "run");
	mkdirSync(root);
	const base = { docker, git, run, image: images.agent, input, user: options.user, root };
	const done = await setup({ ...base, commands: config.setup });
	stopped();
	if (done.result === "failed") {
		const failed = commandFailed("setup", config.setup, done);
		return { outcome: "failed", reason: "setup_failed", failed };
	}
	if (done.result === "changed") {
		const more = done.more > 0 ? ` and ${done.more} more` : "";
		return {
			outcome: "failed",
			reason: "setup_changed",
			detail: `${done.paths.join(", ")}${more}`,
		};
	}

	const { ctx, state, restore } = createContext({
		docker,
		git,
		files,
		auth: options.auth,
		config,
		step: { ...base, snapshot: done.snapshot },
		peerImage: images.proxy,
		instructions: await repoInstructions(git, input),
		...at,
		agentWallSeconds: options.agentWallSeconds ?? AGENT_WALL_SECONDS,
		infraBackoffMs: options.infraBackoffMs ?? INFRA_BACKOFF_MS,
		say,
		stopped,
		...(options.onCall !== undefined && { onCall: options.onCall }),
		...(options.onSpend !== undefined && { onSpend: options.onSpend }),
	});
	let settled: Decision | undefined;
	try {
		settled = await runPipeline(ctx, options.pipeline ?? defaultPipeline, state);
	} finally {
		// A run that verified a commit never ends on an unverified one.
		if (settled === undefined) await restore().catch(() => {});
		else if (settled.outcome !== "delivered") await restore();
	}
	const { failed } = state();
	const red = settled.reason === "verify_red" || settled.reason === "review_blocking";
	return red && failed !== undefined ? { ...settled, failed } : settled;
}
