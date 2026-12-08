import { setTimeout as sleep } from "node:timers/promises";
import { type AgentRun, runAgent } from "./agent.ts";
import { BranchMoved, moveBranch, writeBranch } from "./branch.ts";
import { brief, type RepoInstruction } from "./brief.ts";
import { type CheckOptions, type CommandFailure, verify } from "./checks.ts";
import type { Effort, ModelAccess, StreamReport } from "./claude.ts";
import type { RepoConfig } from "./config.ts";
import { dependencyChange } from "./deps.ts";
import type { Docker } from "./docker/docker.ts";
import { createRunNetworks, type RunNetworks } from "./docker/peer.ts";
import type { Git } from "./git.ts";
import { leakedPath } from "./leak.ts";
import { type RunProxy, startProxy, startTunnel } from "./model-proxy.ts";
import { type Decision, decide, type Facts } from "./outcome.ts";
import type { AgentCall, AgentResult, CheckResult, KernelState, RunContext } from "./pipeline.ts";
import { RunEnded } from "./pipeline.ts";
import type { UsageLine } from "./proxy/server.ts";
import { BUILT_IN_REFUSED, refusedPath } from "./refused.ts";
import type { Report } from "./report.ts";
import { changedPaths, makeResult } from "./result.ts";
import { removeTree, type Snapshot } from "./snapshot.ts";
import type { CommandFailed, RunFiles, Tokens } from "./store.ts";
import { headBytes } from "./text.ts";

/** Calls a run may make, the reviewer and its fix round included. */
export const MAX_AGENT_CALLS = 6;
/** Retries of API or peer failures; they are not attempts. */
export const INFRA_RETRIES_PER_CALL = 2;
export const INFRA_RETRIES_PER_RUN = 3;
export const INFRA_BACKOFF_MS = 30_000;
/** Left for verify after a call, at most; a sixth of the run wall when that is less. */
const VERIFY_RESERVE_MS = 10 * 60_000;
/** No agent call starts with less. */
export const MIN_CALL_SECONDS = 60;
const MAX_CHANGED = 200;
const MAX_DETAIL = 500;

/** The key reaches only the proxy; the subscription token only the agent. */
export type RunAuth =
	| { readonly kind: "api-key"; readonly key: string }
	| { readonly kind: "subscription"; readonly token: string };

export const detailOf = (text: string): string => headBytes(text.trim(), MAX_DETAIL);

/** `undefined` when less than `MIN_CALL_SECONDS` would be left for the call. */
export function callWallSeconds(leftMs: number, wallMs: number, maxSeconds: number) {
	const reserve = Math.min(VERIFY_RESERVE_MS, wallMs / 6);
	const seconds = Math.floor((leftMs - reserve) / 1000);
	return seconds < MIN_CALL_SECONDS ? undefined : Math.min(maxSeconds, seconds);
}

/**
 * `infra`: the API or the peer failed, not the work, so the call may run again. A subscription
 * 429 is the plan's usage limit, which a retry would not lift.
 */
export function callKind(
	ran: {
		readonly peerDied: boolean;
		readonly timedOut: boolean;
		readonly stream: Pick<StreamReport, "result" | "apiStatus">;
	},
	auth: RunAuth["kind"],
): "work" | "infra" | "usage_limit" {
	if (ran.peerDied) return "infra";
	const status = ran.stream.apiStatus;
	if (ran.timedOut || ran.stream.result !== "error" || status === undefined) return "work";
	if (status === 429) return auth === "subscription" ? "usage_limit" : "infra";
	return status >= 500 ? "infra" : "work";
}

export interface Infra {
	readonly kind: "infra";
	/** What failed, for the detail. */
	readonly status: string;
}

/**
 * Runs `attempt` again after `pause` while it fails on infra, at most `INFRA_RETRIES_PER_CALL`
 * times and while `budget.left` (the run's) lasts.
 */
export async function retryInfra<T>(
	attempt: () => Promise<T | Infra>,
	budget: { left: number },
	pause: (status: string) => Promise<void>,
): Promise<T | { readonly kind: "exhausted"; readonly statuses: readonly string[] }> {
	const statuses: string[] = [];
	for (;;) {
		const got = await attempt();
		if (!isInfra(got)) return got;
		statuses.push(got.status);
		if (statuses.length > INFRA_RETRIES_PER_CALL || budget.left <= 0) {
			return { kind: "exhausted", statuses };
		}
		budget.left--;
		await pause(got.status);
	}
}

const isInfra = (value: unknown): value is Infra =>
	typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "infra";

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

/**
 * A run's spend across its calls, in micro-dollars. Each call's proxy is capped at what is left, so
 * the cap holds per run.
 */
export function spendLedger(cap: number, spent: number) {
	const usage: UsageLine[] = [];
	return {
		spent: () => spent,
		left: () => Math.max(0, cap - spent),
		capped: () => spent >= cap,
		/** A call's proxy, once stopped. */
		add(call: Pick<RunProxy, "spent" | "usage">): void {
			spent += call.spent();
			usage.push(...call.usage());
		},
		tokens: () => tokensOf(usage),
	};
}

export function commandFailed(
	step: CommandFailed["step"],
	commands: readonly string[],
	failure: CommandFailure,
): CommandFailed {
	// Field by field: the record does not keep a result's `result`.
	const { index, code, timedOut, stdoutTail, stderrTail } = failure;
	return { step, command: commands[index] ?? "", code, timedOut, stdoutTail, stderrTail };
}

export interface ContextOptions {
	readonly docker: Docker;
	readonly git: Git;
	readonly files: RunFiles;
	readonly auth: RunAuth;
	readonly config: RepoConfig;
	readonly step: Omit<CheckOptions, "commands"> & { readonly snapshot: Snapshot };
	/** Image id of the peer. */
	readonly peerImage: string;
	/** From the base commit. */
	readonly instructions: readonly RepoInstruction[];
	readonly signal: AbortSignal;
	/** Epoch ms the run wall falls at. */
	readonly deadline: number;
	readonly wallMs: number;
	/** Most a call may take. */
	readonly agentWallSeconds: number;
	readonly infraBackoffMs: number;
	readonly say: (step: string, text: string) => void;
	/** Throws once the run is stopped. */
	readonly stopped: () => void;
}

type Attempt =
	| { readonly kind: "ran"; readonly ran: AgentRun; readonly usageLimit: boolean }
	| { readonly kind: "end"; readonly ending: Decision };

/** The kernel side of `RunContext`: every guard of a result is here, none in a pipeline. */
export function createContext(options: ContextOptions): {
	readonly ctx: RunContext;
	readonly state: () => KernelState & { readonly failed?: CommandFailed };
} {
	const { docker, git, files, auth, config, step, say, stopped } = options;
	const { input, snapshot } = step;
	const record = files.record();
	const ledger = spendLedger(Math.round(record.capUsd * 1_000_000), record.spent);
	const infraBudget = { left: INFRA_RETRIES_PER_RUN };
	let calls = 0;
	let networks: RunNetworks | undefined;
	let state: KernelState & { failed?: CommandFailed } = {};

	const end = (ending: Decision): AgentResult => {
		state = { ...state, ended: ending };
		return { kind: "ended", ending };
	};

	async function attempt(call: AgentCall): Promise<Attempt | Infra> {
		if (auth.kind === "api-key" && ledger.capped()) {
			return { kind: "end", ending: { outcome: "needs_you", reason: "spend_cap" } };
		}
		const left = options.deadline - Date.now();
		const wallSeconds = callWallSeconds(left, options.wallMs, options.agentWallSeconds);
		if (wallSeconds === undefined) {
			return { kind: "end", ending: { outcome: "failed", reason: "run_wall" } };
		}
		networks ??= await createRunNetworks(docker, record.id);
		stopped();
		// Plus time to start it.
		const peer = {
			run: record.id,
			image: options.peerImage,
			networks,
			wallSeconds: wallSeconds + 120,
		};
		let proxy: RunProxy | undefined;
		let access: ModelAccess;
		let stopPeer: () => Promise<unknown>;
		let peerDied: () => boolean;
		if (auth.kind === "api-key") {
			proxy = await startProxy(docker, { ...peer, key: auth.key, capUsd: ledger.left() / 1e6 });
			access = { kind: "proxy", baseUrl: proxy.baseUrl, token: proxy.token };
			stopPeer = proxy.stop;
			peerDied = proxy.died;
		} else {
			const tunnel = await startTunnel(docker, peer);
			access = { kind: "tunnel", proxyUrl: tunnel.proxyUrl, oauthToken: auth.token };
			stopPeer = tunnel.stop;
			peerDied = tunnel.died;
		}
		let ran: AgentRun;
		try {
			stopped();
			const prompt = brief({
				task: record.task,
				instructions: options.instructions,
				refused: config.refused,
				builtIn: BUILT_IN_REFUSED,
				...(call.feedback !== undefined && { feedback: call.feedback }),
			});
			const effort = call.effort ?? (record.effort as Effort | undefined);
			ran = await runAgent({
				...step,
				networks,
				access,
				prompt,
				model: call.model ?? record.model,
				...(effort !== undefined && { effort }),
				wallSeconds,
				...(state.head !== undefined && { commit: state.head }),
			});
		} finally {
			await stopPeer().catch(() => {});
			if (proxy !== undefined) {
				ledger.add(proxy);
				files.update({ spent: ledger.spent(), tokens: ledger.tokens() });
			}
		}
		stopped();
		const kind = callKind(
			{ peerDied: peerDied(), timedOut: ran.exit.timedOut, stream: ran.stream },
			auth.kind,
		);
		if (kind === "infra") {
			removeTree(ran.dir);
			const status = peerDied() ? "the model peer exited" : `API ${ran.stream.apiStatus}`;
			return { kind: "infra", status };
		}
		return { kind: "ran", ran, usageLimit: kind === "usage_limit" };
	}

	/** Result commit, scans, branch and path checks: the kernel's, whatever the pipeline does. */
	async function result(ran: AgentRun, usageLimit: boolean): Promise<AgentResult> {
		const { report } = ran;
		files.update({ report });
		if (usageLimit) {
			return end({
				outcome: "needs_you",
				reason: "usage_limit",
				detail: detailOf(ran.stream.text),
			});
		}
		const agentEnded = ran.exit.timedOut
			? "timeout"
			: ran.stream.result === "turn_cap"
				? "turn_cap"
				: ran.exit.code !== 0 || ran.stream.result !== "ok"
					? "failed"
					: "ok";
		const facts: Facts = {
			spendCapped: auth.kind === "api-key" && ledger.capped(),
			agent: agentEnded,
			report: report.status,
		};
		const early = decide(facts);
		if (early.outcome === "failed") {
			return end({ ...early, detail: detailOf(ran.stream.text || ran.stderrTail) });
		}

		say("result", "making the result commit");
		const made = await makeResult(git, {
			input,
			snapshot,
			work: ran.work,
			title: record.task,
			at: new Date(),
			...(state.head !== undefined && { parent: state.head }),
		});
		stopped();
		if (made.kind === "no_change") {
			const decided = decide({ ...facts, noChange: true });
			// A cap stops the run; an unchanged tree is the pipeline's to judge.
			if (decided.reason !== "no_change") return end(decided);
			return { kind: "unchanged", report };
		}
		const { commit } = made;
		const changed = await changedPaths(git, input, commit);
		// Before anything reaches the repository: no branch, no objects.
		const matcher = files.secret;
		if (auth.kind === "subscription" && matcher !== undefined) {
			const leaked = await leakedPath(git, input, commit, changed, matcher);
			if (leaked !== undefined) {
				return end({ outcome: "needs_you", reason: "token_leak", detail: matcher.redact(leaked) });
			}
		}
		files.update({
			commit,
			changed: changed.slice(0, MAX_CHANGED),
			changedMore: Math.max(0, changed.length - MAX_CHANGED),
		});
		// Before any check, so a run stopped or failed from here still leaves its commit, unverified
		// unless delivered.
		const branched = await branch(commit, report.status);
		if (branched !== undefined) return branched;
		stopped();

		say("checks", `${changed.length} paths changed`);
		const checked = decide({
			...facts,
			refused: await refusedPath(git, input, commit, changed, config.refused),
			deps: await dependencyChange(git, input, commit, changed),
		});
		// A blocked report still gets verified; the kernel settles it.
		if (checked.outcome !== "delivered" && checked.reason !== "report_blocked") return end(checked);
		return { kind: "commit", commit, changed, report };
	}

	/** Creates `hull/<id>`, or moves it from the head hull left there. */
	async function branch(
		commit: string,
		report: Report["status"],
	): Promise<AgentResult | undefined> {
		const at = { source: record.repo, input, run: record.id };
		let name = state.branch;
		if (state.head === undefined) {
			const ref = await writeBranch(git, { ...at, commit });
			name = ref.replace(/^refs\/heads\//, "");
		} else {
			try {
				await moveBranch(git, { ...at, from: state.head, to: commit });
			} catch (error) {
				if (!(error instanceof BranchMoved)) throw error;
				return end({ outcome: "failed", reason: "branch_moved", detail: name ?? "" });
			}
		}
		const { passed: _, failed: __, ...kept } = state;
		state = {
			...kept,
			head: commit,
			...(name !== undefined && { branch: name }),
			report,
		};
		if (name !== undefined) files.update({ branch: name });
		say("branch", name ?? "");
		return undefined;
	}

	const ctx: RunContext = {
		task: record.task,
		signal: options.signal,
		spend: ledger.spent,
		event: (step, text) => say(step, text),
		async agent(call = {}) {
			if (state.ended !== undefined) throw new RunEnded();
			if (calls >= MAX_AGENT_CALLS)
				throw new Error(`a run makes at most ${MAX_AGENT_CALLS} agent calls`);
			calls++;
			const effort = call.effort ?? record.effort;
			const model = `${call.model ?? record.model}${effort ? ` (${effort})` : ""}`;
			say("agent", calls === 1 ? model : `call ${calls}: ${model}`);
			const got = await retryInfra(
				() => attempt(call),
				infraBudget,
				async (status) => {
					const seconds = Math.round(options.infraBackoffMs / 1000);
					say("infra", `${status}; trying again in ${seconds}s`);
					await sleep(options.infraBackoffMs, undefined, { signal: options.signal });
				},
			);
			if (got.kind === "exhausted") {
				const detail = `infra failures: ${got.statuses.join(", ")}`;
				return end({ outcome: "failed", reason: "agent_failed", detail });
			}
			if (got.kind === "end") return end(got.ending);
			try {
				return await result(got.ran, got.usageLimit);
			} finally {
				removeTree(got.ran.dir);
			}
		},
		async check(): Promise<CheckResult> {
			if (state.ended !== undefined) throw new RunEnded();
			const commit = state.head;
			if (commit === undefined) throw new Error("there is no result commit to check");
			say("verify", `${config.verify.length} commands`);
			const checked = await verify({ ...step, commit, commands: config.verify });
			stopped();
			if (checked.result === "failed") {
				const failed = commandFailed("verify", config.verify, checked);
				const { passed: _, ...kept } = state;
				state = { ...kept, failed };
				return { passed: false, commit, failed };
			}
			const { failed: _, ...kept } = state;
			state = { ...kept, passed: commit };
			return { passed: true, commit };
		},
	};
	return { ctx, state: () => state };
}
