import { setTimeout as sleep } from "node:timers/promises";
import { type AgentRun, runAgent } from "./agent.ts";
import { BranchMoved, moveBranch, writeBranch } from "./branch.ts";
import { type BriefInput, brief, type RepoInstruction, reviewBrief } from "./brief.ts";
import { checkChange, lockedChange } from "./check-files.ts";
import { type CheckOptions, type CommandFailure, verify } from "./checks.ts";
import {
	AGENT_TOOLS,
	type Effort,
	type ModelAccess,
	REVIEW_TOOLS,
	type StreamReport,
} from "./claude.ts";
import type { RepoConfig } from "./config.ts";
import { dependencyChange } from "./deps.ts";
import type { Docker } from "./docker/docker.ts";
import { createRunNetworks, type RunNetworks } from "./docker/peer.ts";
import type { Git } from "./git.ts";
import { leakedPath } from "./leak.ts";
import { type RunProxy, startProxy, startTunnel } from "./model-proxy.ts";
import { type Decision, decide, type Facts } from "./outcome.ts";
import type {
	AgentCall,
	AgentResult,
	CheckResult,
	KernelState,
	ReviewResult,
	RunContext,
} from "./pipeline.ts";
import { RunEnded } from "./pipeline.ts";
import type { UsageLine } from "./proxy/server.ts";
import { BUILT_IN_REFUSED, refusedPath } from "./refused.ts";
import type { Report } from "./report.ts";
import { changedPaths, makeResult, patchOf } from "./result.ts";
import { readReview, weigh } from "./review.ts";
import { removeTree, type Snapshot } from "./snapshot.ts";
import type { CallEnded, CallRecord, CommandFailed, RunFiles, RunRecord, Tokens } from "./store.ts";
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
/** Micro-dollars kept for the reviewer until the first review. */
const REVIEW_RESERVE = 1_000_000;
const MAX_DETAIL = 500;
/** Running spend is written at most this often while a call runs. */
export const SPEND_EVERY_MS = 250;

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

export function tokensOf(lines: readonly UsageLine[]): Tokens {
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
		/** What a call may spend while `reserve` stays untouched. */
		left: (reserve = 0) => Math.max(0, cap - reserve - spent),
		capped: (reserve = 0) => spent >= cap - reserve,
		/** A call's proxy, once stopped. */
		add(call: Pick<RunProxy, "spent" | "usage">): void {
			spent += call.spent();
			usage.push(...call.usage());
		},
		tokens: () => tokensOf(usage),
	};
}

const addTokens = (a: Tokens, b: Tokens): Tokens => ({
	input: a.input + b.input,
	output: a.output + b.output,
	cacheRead: a.cacheRead + b.cacheRead,
	cacheWrite: a.cacheWrite + b.cacheWrite,
});

/**
 * Running spend while a call runs: the first offer is written at once, later ones at most every
 * `everyMs`, the newest winning. It never goes down, and a write that throws is dropped.
 */
export function liveSpend(write: (spent: number, tokens: Tokens) => void, everyMs: number) {
	let floor = 0;
	let pending: { readonly spent: number; readonly tokens: Tokens } | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const tick = () => {
		timer = undefined;
		if (pending === undefined) return;
		const { spent, tokens } = pending;
		pending = undefined;
		try {
			write(spent, tokens);
		} catch {}
		timer = setTimeout(tick, everyMs);
		timer.unref?.();
	};
	return {
		offer(spent: number, tokens: Tokens): void {
			if (spent < floor) return;
			floor = spent;
			pending = { spent, tokens };
			if (timer === undefined) tick();
		},
		/** The call's own write follows: nothing pending is written after it. */
		settle(spent: number): void {
			clearTimeout(timer);
			timer = undefined;
			pending = undefined;
			floor = Math.max(floor, spent);
		},
	};
}

/** The reviewer's share of a run's cap: $1, or a fifth of a smaller cap. */
export const reviewReserve = (cap: number): number => Math.min(REVIEW_RESERVE, Math.floor(cap / 5));

type Ran = {
	readonly exit: Pick<AgentRun["exit"], "timedOut" | "code">;
	readonly stream: Pick<StreamReport, "result">;
};

/** How the agent's container ended, as `decide` takes it. */
export const agentEnded = (ran: Ran): NonNullable<Facts["agent"]> =>
	ran.exit.timedOut
		? "timeout"
		: ran.stream.result === "turn_cap"
			? "turn_cap"
			: ran.exit.code !== 0 || ran.stream.result !== "ok"
				? "failed"
				: "ok";

/**
 * What an agent call amounts to before its result commit. A call stopped at its own lowered cap (the
 * run's, less `reserve`) is capped, not failed.
 */
export function agentFacts(
	ran: Ran & { readonly report: Pick<Report, "status"> },
	spend: {
		readonly auth: RunAuth["kind"];
		readonly ledger: Pick<ReturnType<typeof spendLedger>, "capped">;
		readonly reserve: number;
	},
): Facts {
	return {
		spendCapped: spend.auth === "api-key" && spend.ledger.capped(spend.reserve),
		agent: agentEnded(ran),
		report: ran.report.status,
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

/** What a call starts. Tests give their own; a run uses the real ones. */
export interface CallRuntime {
	readonly startProxy: typeof startProxy;
	readonly startTunnel: typeof startTunnel;
	readonly runAgent: typeof runAgent;
	readonly createRunNetworks: typeof createRunNetworks;
}

const RUNTIME: CallRuntime = { startProxy, startTunnel, runAgent, createRunNetworks };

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
	/** `call`: the agent or review call it happened in. */
	readonly say: (step: string, text: string, call?: number) => void;
	/** Throws once the run is stopped. */
	readonly stopped: () => void;
	/** Each finished call, once it is in the record. What it throws is dropped. */
	readonly onCall?: (call: CallRecord) => void;
	/** Each running-spend write, and each call's final one. What it throws is dropped. */
	readonly onSpend?: (spent: number, tokens: Tokens) => void;
	readonly spendEveryMs?: number;
	readonly runtime?: Partial<CallRuntime>;
}

/** A call while it runs. */
interface OpenCall {
	readonly n: number;
	readonly kind: CallRecord["kind"];
	readonly attempt: number;
	readonly model: string;
	readonly effort?: Effort;
	readonly startedAt: string;
	spent: number;
	readonly usage: UsageLine[];
	infraRetries: number;
	turns?: number;
	estimatedUsd?: number;
}

type Finished = {
	readonly ended: CallEnded;
	readonly findings?: number;
	readonly blocking?: number;
};

/** One container's worth of agent: what it is told and may use. */
interface CallSpec {
	readonly prompt: () => string;
	readonly tools: readonly string[];
	readonly model: string;
	readonly effort?: Effort;
	/** Micro-dollars the call must leave unspent. */
	readonly reserve: number;
}

/** A result commit's facts, as the record keeps them. */
interface Head {
	readonly commit: string;
	readonly changed: readonly string[];
	readonly report: Report;
}

type Attempt =
	| { readonly kind: "ran"; readonly ran: AgentRun; readonly usageLimit: boolean }
	| { readonly kind: "end"; readonly ending: Decision };

/** What one agent call is told: the record's task and context, and the call's own parts. */
export function agentBriefInput(
	record: Pick<RunRecord, "task" | "context">,
	call: AgentCall,
	instructions: readonly RepoInstruction[],
	refused: readonly string[],
): BriefInput {
	return {
		task: record.task,
		...(record.context !== undefined && { context: record.context }),
		...(call.instruction !== undefined && { instruction: call.instruction }),
		instructions,
		refused,
		builtIn: BUILT_IN_REFUSED,
		...(call.feedback !== undefined && { feedback: call.feedback }),
		...(call.findings !== undefined && { findings: call.findings }),
	};
}

/** The kernel side of `RunContext`: every guard of a result is here, none in a pipeline. */
export function createContext(options: ContextOptions): {
	readonly ctx: RunContext;
	readonly state: () => KernelState & { readonly failed?: CommandFailed };
	/** Back to the last verified commit, if the head is not it. For an ending other than delivered. */
	readonly restore: () => Promise<void>;
} {
	const { docker, git, files, auth, config, step, stopped } = options;
	const runtime = { ...RUNTIME, ...options.runtime };
	const { input, snapshot } = step;
	const record = files.record();
	const cap = Math.round(record.capUsd * 1_000_000);
	const ledger = spendLedger(cap, record.spent);
	const infraBudget = { left: INFRA_RETRIES_PER_RUN };
	let calls = 0;
	const kinds = { agent: 0, review: 0 };
	let open: OpenCall | undefined;
	/** Events during a call carry its number. */
	const say = (step: string, text: string) => options.say(step, text, open?.n);
	const quietly = (hook: () => void) => {
		try {
			hook();
		} catch {}
	};
	const writeSpend = (spent: number, tokens: Tokens) => {
		files.update({ spent, tokens });
		quietly(() => options.onSpend?.(spent, tokens));
	};
	const spending = liveSpend(writeSpend, options.spendEveryMs ?? SPEND_EVERY_MS);
	let reviewed = false;
	let networks: RunNetworks | undefined;
	let state: KernelState & { failed?: CommandFailed } = {};
	/** The head's facts, and those of the last commit a check passed. */
	let head: Head | undefined;
	let verified: Head | undefined;
	/** api-key mode keeps the reviewer's share from the agent until the first review. */
	const agentReserve = () => (auth.kind === "api-key" && !reviewed ? reviewReserve(cap) : 0);

	const end = (ending: Decision): { readonly kind: "ended"; readonly ending: Decision } => {
		state = { ...state, ended: ending };
		return { kind: "ended", ending };
	};

	async function attempt(call: CallSpec): Promise<Attempt | Infra> {
		if (auth.kind === "api-key" && ledger.capped(call.reserve)) {
			return { kind: "end", ending: { outcome: "needs_you", reason: "spend_cap" } };
		}
		const left = options.deadline - Date.now();
		const wallSeconds = callWallSeconds(left, options.wallMs, options.agentWallSeconds);
		if (wallSeconds === undefined) {
			return { kind: "end", ending: { outcome: "failed", reason: "run_wall" } };
		}
		networks ??= await runtime.createRunNetworks(docker, record.id);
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
		/** Lines after the proxy's own count would be counted twice. */
		let counted = false;
		if (auth.kind === "api-key") {
			const capUsd = ledger.left(call.reserve) / 1e6;
			const live: UsageLine[] = [];
			proxy = await runtime.startProxy(docker, {
				...peer,
				key: auth.key,
				capUsd,
				onUsage(line) {
					if (counted) return;
					live.push(line);
					// Settled only: a request in flight is not spent yet.
					spending.offer(ledger.spent() + line.spent, addTokens(ledger.tokens(), tokensOf(live)));
				},
			});
			access = { kind: "proxy", baseUrl: proxy.baseUrl, token: proxy.token };
			stopPeer = proxy.stop;
			peerDied = proxy.died;
		} else {
			const tunnel = await runtime.startTunnel(docker, peer);
			access = { kind: "tunnel", proxyUrl: tunnel.proxyUrl, oauthToken: auth.token };
			stopPeer = tunnel.stop;
			peerDied = tunnel.died;
		}
		let ran: AgentRun;
		try {
			stopped();
			ran = await runtime.runAgent({
				...step,
				networks,
				access,
				prompt: call.prompt(),
				tools: call.tools,
				model: call.model,
				...(call.effort !== undefined && { effort: call.effort }),
				wallSeconds,
				...(state.head !== undefined && { commit: state.head }),
			});
		} finally {
			await stopPeer().catch(() => {});
			if (proxy !== undefined) {
				counted = true;
				const metered = { spent: proxy.spent(), usage: proxy.usage() };
				ledger.add({ spent: () => metered.spent, usage: () => metered.usage });
				if (open !== undefined) {
					open.spent += metered.spent;
					open.usage.push(...metered.usage);
				}
				spending.settle(ledger.spent());
				writeSpend(ledger.spent(), ledger.tokens());
			}
		}
		if (open !== undefined) {
			const { turns, costUsd } = ran.stream;
			if (turns !== undefined) open.turns = (open.turns ?? 0) + turns;
			if (costUsd !== undefined) open.estimatedUsd = (open.estimatedUsd ?? 0) + costUsd;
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
	async function result(
		ran: AgentRun,
		usageLimit: boolean,
		reserve: number,
		locked: readonly string[],
	): Promise<AgentResult> {
		const { report } = ran;
		files.update({ report });
		if (usageLimit) {
			return end({
				outcome: "needs_you",
				reason: "usage_limit",
				detail: detailOf(ran.stream.text),
			});
		}
		const facts = agentFacts(ran, { auth: auth.kind, ledger, reserve });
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
		const parent = state.head ?? input.commit;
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
		head = { commit, changed, report };
		stopped();

		say("checks", `${changed.length} paths changed`);
		const checked = decide({
			...facts,
			refused: await refusedPath(git, input, commit, changed, config.refused),
			deps: await dependencyChange(git, input, commit, changed),
			checks:
				(await lockedChange(git, input, parent, commit, locked)) ??
				(await checkChange(git, input, commit, changed, config.verify)),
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

	/** Counts the call and names it in the events. */
	function startCall(kind: "agent" | "review", call: { model?: string; effort?: Effort }) {
		if (calls >= MAX_AGENT_CALLS)
			throw new Error(`a run makes at most ${MAX_AGENT_CALLS} agent calls`);
		// Each call is metered on its own; the head, the checks and the review assume one at a time.
		if (open !== undefined) {
			throw new Error(
				`call ${open.n} is still running: a pipeline awaits each ctx.agent() and ctx.review() before the next`,
			);
		}
		calls++;
		kinds[kind]++;
		const effort = call.effort ?? (record.effort as Effort | undefined);
		const model = call.model ?? record.model;
		open = {
			n: calls,
			kind,
			attempt: kinds[kind],
			model,
			...(effort !== undefined && { effort }),
			startedAt: new Date().toISOString(),
			spent: 0,
			usage: [],
			infraRetries: 0,
		};
		const named = `${model}${effort ? ` (${effort})` : ""}`;
		say(kind, kind === "agent" && calls === 1 ? named : `call ${calls}: ${named}`);
		return { model, ...(effort !== undefined && { effort }) };
	}

	/** Into the record, whatever ended the call. */
	function finishCall(finished: Finished): void {
		const call = open;
		open = undefined;
		if (call === undefined) return;
		const entry: CallRecord = {
			n: call.n,
			kind: call.kind,
			attempt: call.attempt,
			model: call.model,
			...(call.effort !== undefined && { effort: call.effort }),
			startedAt: call.startedAt,
			endedAt: new Date().toISOString(),
			spent: call.spent,
			tokens: tokensOf(call.usage),
			infraRetries: call.infraRetries,
			...(call.turns !== undefined && { turns: call.turns }),
			...(call.estimatedUsd !== undefined && { estimatedUsd: call.estimatedUsd }),
			...finished,
		};
		files.update({ calls: [...(files.record().calls ?? []), entry] });
		quietly(() => options.onCall?.(entry));
	}

	/** A call from start to its entry. A stop, or the run's wall, makes a throw `stopped`. */
	async function metered<T>(
		kind: CallRecord["kind"],
		call: { model?: string; effort?: Effort },
		body: (model: { model: string; effort?: Effort }) => Promise<T>,
		finished: (got: T) => Finished,
	): Promise<T> {
		const model = startCall(kind, call);
		let got: T;
		let ending: Finished;
		try {
			got = await body(model);
			ending = finished(got);
		} catch (error) {
			try {
				finishCall({ ended: options.signal.aborted ? "stopped" : "error" });
			} catch {
				// The call's own error is the one to report, not a failed write of its entry.
			}
			throw error;
		}
		finishCall(ending);
		return got;
	}

	const retried = (spec: CallSpec) =>
		retryInfra(
			() => attempt(spec),
			infraBudget,
			async (status) => {
				const seconds = Math.round(options.infraBackoffMs / 1000);
				say("infra", `${status}; trying again in ${seconds}s`);
				await sleep(options.infraBackoffMs, undefined, { signal: options.signal });
				// Counted once the wait is over: a stop during it ran nothing again.
				if (open !== undefined) open.infraRetries++;
			},
		);

	/** The reviewer's findings, weighed against what the change touches. Nothing of its work is kept. */
	async function readFindings(ran: AgentRun, usageLimit: boolean, at: Head): Promise<ReviewResult> {
		if (usageLimit) {
			return end({
				outcome: "needs_you",
				reason: "usage_limit",
				detail: detailOf(ran.stream.text),
			});
		}
		if (auth.kind === "api-key" && ledger.capped()) {
			return end({ outcome: "needs_you", reason: "spend_cap" });
		}
		const ended = agentEnded(ran);
		if (ended !== "ok") {
			const why = {
				timeout: "the reviewer timed out",
				turn_cap: "the reviewer reached its turn cap",
				failed: "the reviewer failed",
			}[ended];
			say("review", why);
			return { kind: "none", commit: at.commit, why };
		}
		const review = await readReview(ran.out);
		if (review.kind === "none") {
			const why =
				review.why === "missing"
					? "the reviewer wrote no review"
					: `the review was ${review.why.replaceAll("_", " ")}`;
			say("review", why);
			return { kind: "none", commit: at.commit, why };
		}
		const findings = weigh(review.findings, at.changed);
		const blocking = findings.filter((finding) => finding.severity === "blocking");
		files.update({ review: { commit: at.commit, findings } });
		say("review", `${findings.length} findings, ${blocking.length} blocking`);
		return { kind: "findings", commit: at.commit, findings, blocking };
	}

	const ctx: RunContext = {
		task: record.task,
		...(record.context !== undefined && { context: record.context }),
		signal: options.signal,
		spend: ledger.spent,
		event: (step, text) => say(step, text),
		async agent(call: AgentCall = {}) {
			if (state.ended !== undefined) throw new RunEnded();
			return metered(
				"agent",
				call,
				async (model): Promise<AgentResult> => {
					const reserve = agentReserve();
					const got = await retried({
						...model,
						tools: AGENT_TOOLS,
						reserve,
						prompt: () =>
							brief(agentBriefInput(record, call, options.instructions, config.refused)),
					});
					if (got.kind === "exhausted") {
						const detail = `infra failures: ${got.statuses.join(", ")}`;
						return end({ outcome: "failed", reason: "agent_failed", detail });
					}
					if (got.kind === "end") return end(got.ending);
					try {
						return await result(got.ran, got.usageLimit, reserve, call.locked ?? []);
					} finally {
						removeTree(got.ran.dir);
					}
				},
				(got) => ({ ended: got.kind }),
			);
		},
		async review(call = {}) {
			if (state.ended !== undefined) throw new RunEnded();
			const at = head;
			if (at === undefined || state.head !== at.commit || state.passed !== at.commit) {
				throw new Error("a review takes a head that passed the last check");
			}
			return metered(
				"review",
				call,
				async (model): Promise<ReviewResult> => {
					const patch = await patchOf(git, input, at.commit);
					// The reserve was the reviewer's; it is spent or freed now.
					reviewed = true;
					const got = await retried({
						...model,
						tools: REVIEW_TOOLS,
						reserve: 0,
						prompt: () =>
							reviewBrief({
								task: record.task,
								...(record.context !== undefined && { context: record.context }),
								instructions: options.instructions,
								changed: at.changed,
								patch,
							}),
					});
					if (got.kind === "exhausted") {
						const detail = `infra failures: ${got.statuses.join(", ")}`;
						return end({ outcome: "failed", reason: "agent_failed", detail });
					}
					if (got.kind === "end") return end(got.ending);
					try {
						return await readFindings(got.ran, got.usageLimit, at);
					} finally {
						removeTree(got.ran.dir);
					}
				},
				(got) =>
					got.kind === "findings"
						? { ended: "findings", findings: got.findings.length, blocking: got.blocking.length }
						: { ended: got.kind },
			);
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
			if (head?.commit === commit) verified = head;
			return { passed: true, commit };
		},
	};

	async function restore(): Promise<void> {
		const to = verified;
		const from = state.head;
		if (to === undefined || from === undefined) return;
		// A later call that made no commit still wrote its report over the head's.
		if (from === to.commit) {
			files.update({ report: to.report });
			return;
		}
		try {
			await moveBranch(git, { source: record.repo, input, run: record.id, from, to: to.commit });
		} catch (error) {
			// Moved by someone else: hull leaves it where they put it.
			if (error instanceof BranchMoved) return;
			throw error;
		}
		state = { ...state, head: to.commit, passed: to.commit, report: to.report.status };
		head = to;
		files.update({
			commit: to.commit,
			changed: to.changed.slice(0, MAX_CHANGED),
			changedMore: Math.max(0, to.changed.length - MAX_CHANGED),
			report: to.report,
		});
		say("branch", `back to the last verified commit, ${to.commit.slice(0, 12)}`);
	}

	return { ctx, state: () => state, restore };
}
