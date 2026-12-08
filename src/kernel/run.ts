import { mkdirSync } from "node:fs";
import path from "node:path";
import { AGENT_WALL_SECONDS, type AgentRun, runAgent } from "./agent.ts";
import { writeBranch } from "./branch.ts";
import { brief, repoInstructions } from "./brief.ts";
import { type CommandFailure, setup, verify } from "./checks.ts";
import type { Effort } from "./claude.ts";
import { ConfigError, readConfig } from "./config.ts";
import { dependencyChange } from "./deps.ts";
import type { Docker } from "./docker/docker.ts";
import { createRunNetworks } from "./docker/peer.ts";
import type { Git } from "./git.ts";
import { agentImage, proxyImage } from "./image.ts";
import { startProxy } from "./model-proxy.ts";
import { type Decision, decide, type Facts, verifyCounts } from "./outcome.ts";
import type { UsageLine } from "./proxy/server.ts";
import { BUILT_IN_REFUSED, refusedPath } from "./refused.ts";
import { changedPaths, makeResult, ResultRefusal } from "./result.ts";
import { removeTree } from "./snapshot.ts";
import {
	type CommandFailed,
	type RunEvent,
	type RunFiles,
	type RunRecord,
	SCRATCH_DIR,
	type Tokens,
} from "./store.ts";
import { headBytes } from "./text.ts";
import { InputRefusal, takeInput } from "./workspace.ts";

/** Dollars the agent may spend in one run. */
export const SPEND_CAP_USD = 5;
export const RUN_WALL_MS = 60 * 60_000;
export const DEFAULT_MODEL = "claude-sonnet-5-5";
/** The most changed paths a record keeps. */
const MAX_CHANGED = 200;
const MAX_DETAIL = 500;

export interface TaskOptions {
	readonly docker: Docker;
	readonly git: Git;
	/** The run's files, made by `createRun`: the task, repository, model and cap are read there. */
	readonly files: RunFiles;
	readonly key: string;
	readonly user: { readonly uid: number; readonly gid: number };
	/** Aborted by `stop` or Ctrl-C. The run then ends `stopped`. */
	readonly signal?: AbortSignal;
	readonly wallMs?: number;
	readonly agentWallSeconds?: number;
	/** Images by id, built when not given. */
	readonly images?: { readonly agent: string; readonly proxy: string };
	readonly onEvent?: (event: RunEvent) => void;
}

/** How a run ended, and what it leaves in the record. */
type Ending = Decision & Partial<Pick<RunRecord, "failed">>;

class Aborted extends Error {}

function tokensOf(lines: readonly UsageLine[]): Tokens {
	const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	for (const { usage } of lines) {
		if (usage === null) continue;
		sum.input += usage.input;
		sum.output += usage.output;
		sum.cacheRead += usage.cacheRead;
		sum.cacheWrite += usage.cacheWrite5m + usage.cacheWrite1h;
	}
	return sum;
}

function commandFailed(
	step: CommandFailed["step"],
	commands: readonly string[],
	failure: CommandFailure,
): CommandFailed {
	return {
		step,
		command: commands[failure.index] ?? "",
		code: failure.code,
		timedOut: failure.timedOut,
		stdoutTail: failure.stdoutTail,
		stderrTail: failure.stderrTail,
	};
}

const detailOf = (text: string): string => headBytes(text.trim(), MAX_DETAIL);

/** How an error that ended the run reads in its record. */
function failureOf(error: unknown): Ending {
	if (error instanceof InputRefusal) {
		const detail = error.detail === undefined ? error.reason : `${error.reason}: ${error.detail}`;
		return { outcome: "failed", reason: "input_refused", detail: detailOf(detail) };
	}
	if (error instanceof ConfigError) {
		return { outcome: "failed", reason: "config", detail: detailOf(error.message) };
	}
	if (error instanceof ResultRefusal) {
		const detail = error.detail === undefined ? error.reason : `${error.reason}: ${error.detail}`;
		return { outcome: "failed", reason: "result_refused", detail: detailOf(detail) };
	}
	const message = error instanceof Error ? error.message : String(error);
	return { outcome: "failed", reason: "error", detail: detailOf(message) };
}

/**
 * Runs a task to its outcome: input, setup, the agent, the result commit and `hull/<id>`, then its
 * checks and verify. What the run made in Docker and on disk is removed however it ends. Never
 * rejects; the outcome is in the record it returns.
 */
export async function runTask(options: TaskOptions): Promise<RunRecord> {
	const { docker, files } = options;
	const run = files.record().id;
	const wall = AbortSignal.timeout(options.wallMs ?? RUN_WALL_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, wall]) : wall;
	const removeRun = () => docker.removeRun(run).catch(() => {});
	// What runs in a container ends now; the step waiting on it returns, and the run stops after it.
	const onAbort = () => void removeRun();
	signal.addEventListener("abort", onAbort, { once: true });
	const check = () => {
		if (signal.aborted) throw new Aborted();
	};
	// Nothing starts once the run is stopped, and what started as it stopped is ended at once.
	const guarded: Docker = {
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
		removeRun: (id) => docker.removeRun(id),
		sweep: () => docker.sweep(),
		runner: () => docker.runner(),
		builder: () => docker.builder(),
	};
	const scratch = path.join(files.dir, SCRATCH_DIR);
	let ending: Ending;
	try {
		mkdirSync(scratch, { mode: 0o700 });
		ending = await steps({ ...options, docker: guarded }, scratch, check);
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
	// The event first: `show --follow` stops at the record's end, and then reads the events once more.
	options.onEvent?.(files.event("end", [ending.outcome, ending.reason].filter(Boolean).join(": ")));
	return files.update({ state: "ended", endedAt: new Date().toISOString(), ...ending });
}

async function steps(options: TaskOptions, scratch: string, check: () => void): Promise<Ending> {
	const { docker, git, files } = options;
	const record = files.record();
	const run = record.id;
	const say = (step: string, text: string) => options.onEvent?.(files.event(step, text));

	say("input", `${record.repo} at ${record.ref}`);
	await docker.sweep();
	const input = await takeInput(git, {
		source: record.repo,
		ref: record.ref,
		hostGit: path.join(scratch, "host.git"),
	});
	files.update({ base: input.commit });
	const config = await readConfig(git, input);
	check();

	say("image", "building the agent image");
	let images = options.images;
	if (images === undefined) {
		const builder = await docker.builder();
		images = { agent: await agentImage(builder, config.image), proxy: await proxyImage(builder) };
	}
	check();

	say("setup", `${config.setup.length} commands`);
	const root = path.join(scratch, "run");
	mkdirSync(root);
	const base = { docker, git, run, image: images.agent, input, user: options.user, root };
	const done = await setup({ ...base, commands: config.setup });
	check();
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
	const { snapshot } = done;

	say("agent", `${record.model}${record.effort ? ` (${record.effort})` : ""}`);
	const agentWall = options.agentWallSeconds ?? AGENT_WALL_SECONDS;
	const networks = await createRunNetworks(docker, run);
	check();
	const proxy = await startProxy(docker, {
		run,
		image: images.proxy,
		networks,
		key: options.key,
		capUsd: record.capUsd,
		// The agent's wall, and time to start it.
		wallSeconds: agentWall + 120,
	});
	let ran: AgentRun;
	try {
		check();
		const prompt = brief({
			task: record.task,
			instructions: await repoInstructions(git, input),
			refused: config.refused,
			builtIn: BUILT_IN_REFUSED,
		});
		ran = await runAgent({
			...base,
			snapshot,
			networks,
			proxy,
			prompt,
			model: record.model,
			...(record.effort !== undefined && { effort: record.effort as Effort }),
			wallSeconds: agentWall,
		});
	} finally {
		const usage = await proxy.stop().catch(() => proxy.usage());
		files.update({ spent: proxy.spent(), tokens: tokensOf(usage) });
	}
	try {
		check();
		// The proxy refuses only once the meter reached the cap. An upstream 402 is the account's.
		const spendCapped = proxy.spent() >= Math.round(record.capUsd * 1_000_000);
		const agentEnded = ran.exit.timedOut
			? "timeout"
			: ran.exit.code !== 0 || ran.stream.result !== "ok"
				? "failed"
				: "ok";
		const facts: Facts = { spendCapped, agent: agentEnded, report: ran.report.status };
		files.update({ report: ran.report });
		const early = decide(facts);
		if (early.outcome === "failed") {
			return { ...early, detail: detailOf(ran.stream.text || ran.stderrTail) };
		}
		return await finish(options, { input, config, snapshot, base, ran, facts, say, check });
	} finally {
		removeTree(ran.dir);
	}
}

async function finish(
	options: TaskOptions,
	at: {
		readonly input: Awaited<ReturnType<typeof takeInput>>;
		readonly config: Awaited<ReturnType<typeof readConfig>>;
		readonly snapshot: Parameters<typeof verify>[0]["snapshot"];
		readonly base: Omit<Parameters<typeof verify>[0], "snapshot" | "commands">;
		readonly ran: AgentRun;
		readonly facts: Facts;
		readonly say: (step: string, text: string) => void;
		readonly check: () => void;
	},
): Promise<Ending> {
	const { git, files } = options;
	const { input, config, snapshot, base, say, check } = at;
	const record = files.record();

	say("result", "making the result commit");
	const result = await makeResult(git, {
		input,
		snapshot,
		work: at.ran.work,
		title: record.task,
		at: new Date(),
	});
	check();
	if (result.kind === "no_change") return decide({ ...at.facts, noChange: true });
	const { commit } = result;
	const changed = await changedPaths(git, input, commit);
	files.update({
		commit,
		changed: changed.slice(0, MAX_CHANGED),
		changedMore: Math.max(0, changed.length - MAX_CHANGED),
	});
	// Now, before any check: a run stopped or failed from here on still leaves its commit. It reads
	// as unverified unless the run is delivered.
	const ref = await writeBranch(git, { source: record.repo, input, run: record.id, commit });
	const branch = ref.replace(/^refs\/heads\//, "");
	files.update({ branch });
	say("branch", branch);
	check();

	say("checks", `${changed.length} paths changed`);
	let facts: Facts = {
		...at.facts,
		refused: await refusedPath(git, input, commit, changed, config.refused),
		deps: await dependencyChange(git, input, commit, changed),
	};
	let failed: CommandFailed | undefined;
	if (verifyCounts(facts)) {
		say("verify", `${config.verify.length} commands`);
		const checked = await verify({ ...base, snapshot, commit, commands: config.verify });
		check();
		if (checked.result === "failed") failed = commandFailed("verify", config.verify, checked);
		facts = { ...facts, verifyFailed: failed !== undefined };
	}
	return { ...decide(facts), ...(failed !== undefined && { failed }) };
}
