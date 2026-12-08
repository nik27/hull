import { mkdirSync } from "node:fs";
import path from "node:path";
import { AGENT_WALL_SECONDS, type AgentRun, runAgent } from "./agent.ts";
import { writeBranch } from "./branch.ts";
import { brief, repoInstructions } from "./brief.ts";
import { type CheckOptions, type CommandFailure, setup, verify } from "./checks.ts";
import type { Effort, ModelAccess } from "./claude.ts";
import { ConfigError, type RepoConfig, readConfig } from "./config.ts";
import { dependencyChange } from "./deps.ts";
import type { Docker } from "./docker/docker.ts";
import { createRunNetworks } from "./docker/peer.ts";
import type { Git } from "./git.ts";
import { agentImage, proxyImage } from "./image.ts";
import { leakedPath } from "./leak.ts";
import { type RunProxy, startProxy, startTunnel } from "./model-proxy.ts";
import { type Decision, decide, type Facts, verifyCounts } from "./outcome.ts";
import type { UsageLine } from "./proxy/server.ts";
import { BUILT_IN_REFUSED, refusedPath } from "./refused.ts";
import { changedPaths, makeResult, ResultRefusal } from "./result.ts";
import { removeTree, type Snapshot } from "./snapshot.ts";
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
const MAX_CHANGED = 200;
const MAX_DETAIL = 500;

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
	readonly agentWallSeconds?: number;
	/** Image ids; built when not given. */
	readonly images?: { readonly agent: string; readonly proxy: string };
	readonly onEvent?: (event: RunEvent) => void;
}

/** The key reaches only the proxy; the subscription token only the agent. */
export type RunAuth =
	| { readonly kind: "api-key"; readonly key: string }
	| { readonly kind: "subscription"; readonly token: string };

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
	// Field by field: the record does not keep a result's `result`.
	const { index, code, timedOut, stdoutTail, stderrTail } = failure;
	return { step, command: commands[index] ?? "", code, timedOut, stdoutTail, stderrTail };
}

const detailOf = (text: string): string => headBytes(text.trim(), MAX_DETAIL);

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
	const wall = AbortSignal.timeout(options.wallMs ?? RUN_WALL_MS);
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
	const step = { ...base, snapshot: done.snapshot };

	say("agent", `${record.model}${record.effort ? ` (${record.effort})` : ""}`);
	const agentWall = options.agentWallSeconds ?? AGENT_WALL_SECONDS;
	const networks = await createRunNetworks(docker, run);
	check();
	// Plus time to start it.
	const peer = { run, image: images.proxy, networks, wallSeconds: agentWall + 120 };
	const { auth } = options;
	let proxy: RunProxy | undefined;
	let access: ModelAccess;
	let stopPeer: () => Promise<unknown>;
	if (auth.kind === "api-key") {
		proxy = await startProxy(docker, { ...peer, key: auth.key, capUsd: record.capUsd });
		access = { kind: "proxy", baseUrl: proxy.baseUrl, token: proxy.token };
		stopPeer = proxy.stop;
	} else {
		const tunnel = await startTunnel(docker, peer);
		access = { kind: "tunnel", proxyUrl: tunnel.proxyUrl, oauthToken: auth.token };
		stopPeer = tunnel.stop;
	}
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
			...step,
			networks,
			access,
			prompt,
			model: record.model,
			...(record.effort !== undefined && { effort: record.effort as Effort }),
			wallSeconds: agentWall,
		});
	} finally {
		await stopPeer().catch(() => {});
		if (proxy !== undefined)
			files.update({ spent: proxy.spent(), tokens: tokensOf(proxy.usage()) });
	}
	try {
		check();
		// The proxy refuses only at the cap; an upstream 402 is the account's.
		const spendCapped =
			proxy !== undefined && proxy.spent() >= Math.round(record.capUsd * 1_000_000);
		const agentEnded = ran.exit.timedOut
			? "timeout"
			: ran.stream.result === "turn_cap"
				? "turn_cap"
				: ran.exit.code !== 0 || ran.stream.result !== "ok"
					? "failed"
					: "ok";
		const facts: Facts = { spendCapped, agent: agentEnded, report: ran.report.status };
		files.update({ report: ran.report });
		const early = decide(facts);
		if (early.outcome === "failed") {
			return { ...early, detail: detailOf(ran.stream.text || ran.stderrTail) };
		}
		return await finish(options, { config, step, ran, facts, say, check });
	} finally {
		removeTree(ran.dir);
	}
}

async function finish(
	options: TaskOptions,
	at: {
		readonly config: RepoConfig;
		readonly step: Omit<CheckOptions, "commands"> & { readonly snapshot: Snapshot };
		readonly ran: AgentRun;
		readonly facts: Facts;
		readonly say: (step: string, text: string) => void;
		readonly check: () => void;
	},
): Promise<Ending> {
	const { git, files } = options;
	const { config, step, say, check } = at;
	const { input, snapshot } = step;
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
	// Before anything reaches the repository: no branch, no objects.
	const matcher = files.secret;
	if (options.auth.kind === "subscription" && matcher !== undefined) {
		const leaked = await leakedPath(git, input, commit, changed, matcher);
		if (leaked !== undefined) {
			return { outcome: "needs_you", reason: "token_leak", detail: matcher.redact(leaked) };
		}
	}
	files.update({
		commit,
		changed: changed.slice(0, MAX_CHANGED),
		changedMore: Math.max(0, changed.length - MAX_CHANGED),
	});
	// Before any check, so a run stopped or failed from here still leaves its commit, unverified
	// unless delivered.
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
		const checked = await verify({ ...step, commit, commands: config.verify });
		check();
		if (checked.result === "failed") failed = commandFailed("verify", config.verify, checked);
		facts = { ...facts, verifyFailed: failed !== undefined };
	}
	return { ...decide(facts), ...(failed !== undefined && { failed }) };
}
