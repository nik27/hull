import path from "node:path";
import { describe, expect, it } from "vitest";
import { brief } from "../../src/kernel/brief.ts";
import {
	agentBriefInput,
	agentFacts,
	type ContextOptions,
	createContext,
	reviewReserve,
	spendLedger,
} from "../../src/kernel/context.ts";
import type { Docker } from "../../src/kernel/docker/docker.ts";
import type { Git } from "../../src/kernel/git.ts";
import { decide } from "../../src/kernel/outcome.ts";
import { RunEnded } from "../../src/kernel/pipeline.ts";
import type { UsageLine } from "../../src/kernel/proxy/server.ts";
import { createRun } from "../../src/kernel/store.ts";
import { record } from "./support/record.ts";
import { tempDir } from "./support/repo.ts";

const dir = tempDir("hull-context-");

/** Any Docker or git call fails the test: these paths must start nothing. */
const untouchable = <T extends object>(name: string) =>
	new Proxy({} as T, {
		get: () => () => {
			throw new Error(`${name} was used`);
		},
	});

function context(part: Partial<ContextOptions> & { capUsd?: number; spent?: number }) {
	const files = createRun(
		path.join(dir(), "home"),
		record({ capUsd: part.capUsd ?? 5, spent: part.spent ?? 0 }),
	);
	const events: string[] = [];
	const options = {
		docker: untouchable<Docker>("docker"),
		git: untouchable<Git>("git") as unknown as Git,
		files,
		auth: { kind: "api-key", key: "k" },
		config: { setup: [], verify: ["true"], refused: [] },
		step: {} as ContextOptions["step"],
		peerImage: "p",
		instructions: [],
		signal: new AbortController().signal,
		deadline: Date.now() + 60 * 60_000,
		wallMs: 60 * 60_000,
		agentWallSeconds: 40 * 60,
		infraBackoffMs: 0,
		say: (step: string) => events.push(step),
		stopped: () => {},
		...part,
	} as ContextOptions;
	return { ...createContext(options), events };
}

describe("createContext", () => {
	it("ends spend_cap without starting anything once the run's cap is spent", async () => {
		const { ctx, state } = context({ capUsd: 1, spent: 1_000_000 });
		const got = await ctx.agent();
		expect(got).toEqual({ kind: "ended", ending: { outcome: "needs_you", reason: "spend_cap" } });
		expect(state().ended).toMatchObject({ reason: "spend_cap" });
		expect(ctx.spend()).toBe(1_000_000);
	});

	it("ends run_wall without starting anything when under a minute would be left", async () => {
		const { ctx } = context({ deadline: Date.now() + 10 * 60_000 + 30_000 });
		await expect(ctx.agent()).resolves.toEqual({
			kind: "ended",
			ending: { outcome: "failed", reason: "run_wall" },
		});
	});

	it("refuses agent() and check() after the kernel ended the run", async () => {
		const { ctx } = context({ capUsd: 0 });
		await ctx.agent();
		await expect(ctx.agent()).rejects.toThrow(RunEnded);
		await expect(ctx.check()).rejects.toThrow(RunEnded);
	});

	it("has nothing to check before a result commit", async () => {
		const { ctx } = context({});
		await expect(ctx.check()).rejects.toThrow(/no result commit/);
	});

	it("keeps the reviewer's reserve from the agent: spend_cap with only the reserve left", async () => {
		const { ctx, state } = context({ capUsd: 5, spent: 4_000_000 });
		await expect(ctx.agent()).resolves.toEqual({
			kind: "ended",
			ending: { outcome: "needs_you", reason: "spend_cap" },
		});
		expect(state().ended).toMatchObject({ reason: "spend_cap" });
	});

	it("reviews only a head that passed the last check", async () => {
		const { ctx } = context({});
		await expect(ctx.review()).rejects.toThrow(/passed the last check/);
	});

	it("refuses review() after the kernel ended the run", async () => {
		const { ctx } = context({ capUsd: 0 });
		await ctx.agent();
		await expect(ctx.review()).rejects.toThrow(RunEnded);
	});

	it("restores nothing when no commit was verified", async () => {
		const { restore } = context({});
		await expect(restore()).resolves.toBeUndefined();
	});
});

describe("agentBriefInput", () => {
	const instructions = [{ name: "CLAUDE.md", text: "Use tabs." }];

	it("gives the call's instruction and the run's context to the brief", () => {
		const input = agentBriefInput(
			record({ context: "issue text" }),
			{ instruction: "Write a failing test." },
			instructions,
			["infra/**"],
		);
		expect(input).toMatchObject({
			task: "add a test",
			context: "issue text",
			instruction: "Write a failing test.",
			instructions,
			refused: ["infra/**"],
		});
		const prompt = brief(input, new Uint8Array(16));
		expect(prompt).toContain("BEGIN step>>>\nWrite a failing test.\n");
		expect(prompt).toContain("BEGIN context>>>\nissue text\n");
	});

	it("leaves both out when neither is given", () => {
		const input = agentBriefInput(record(), {}, [], []);
		expect(input).not.toHaveProperty("instruction");
		expect(input).not.toHaveProperty("context");
	});
});

describe("agentFacts", () => {
	const ran = (code: number) => ({
		exit: { timedOut: false, code },
		stream: { result: code === 0 ? ("ok" as const) : ("error" as const) },
		report: { status: "done" as const },
	});

	it("takes an agent stopped at its lowered cap as spend_cap, not a failure", () => {
		// Cap $5, $4 spent: the agent, keeping the $1 reserve, has reached its cap.
		const ledger = spendLedger(5_000_000, 4_000_000);
		const stopped = agentFacts(ran(1), { auth: "api-key", ledger, reserve: 1_000_000 });
		expect(stopped).toMatchObject({ spendCapped: true, agent: "failed" });
		expect(decide(stopped)).toEqual({ outcome: "needs_you", reason: "spend_cap" });
	});

	it("is not capped once the reserve is released, nor in subscription mode", () => {
		const ledger = spendLedger(5_000_000, 4_000_000);
		const after = agentFacts(ran(1), { auth: "api-key", ledger, reserve: 0 });
		expect(decide(after)).toEqual({ outcome: "failed", reason: "agent_failed" });
		const subscription = agentFacts(ran(0), { auth: "subscription", ledger, reserve: 1_000_000 });
		expect(subscription).toMatchObject({ spendCapped: false, agent: "ok" });
	});
});

describe("spendLedger", () => {
	const usage = (input: number, output: number, cost: number): UsageLine => ({
		type: "usage",
		model: "claude-sonnet-5-5",
		usage: { input, output, cacheRead: 1, cacheWrite5m: 2, cacheWrite1h: 0 },
		cost,
		estimated: false,
		spent: cost,
	});
	const call = (spent: number, lines: UsageLine[]) => ({ spent: () => spent, usage: () => lines });

	it("caps each call at what the run has left, and sums spend and tokens over calls", () => {
		const ledger = spendLedger(5_000_000, 0);
		expect(ledger.left()).toBe(5_000_000);
		ledger.add(call(3_000_000, [usage(10, 4, 3_000_000)]));
		// The second call's proxy gets $2, not $5.
		expect(ledger.left()).toBe(2_000_000);
		expect(ledger.capped()).toBe(false);
		ledger.add(call(2_100_000, [usage(5, 1, 2_100_000)]));
		expect(ledger.spent()).toBe(5_100_000);
		expect(ledger.left()).toBe(0);
		expect(ledger.capped()).toBe(true);
		expect(ledger.tokens()).toEqual({ input: 15, output: 5, cacheRead: 2, cacheWrite: 4 });
	});

	it("leaves a reserve out of what a call may spend", () => {
		const ledger = spendLedger(5_000_000, 3_500_000);
		expect(ledger.left(1_000_000)).toBe(500_000);
		expect(ledger.capped(1_000_000)).toBe(false);
		ledger.add(call(600_000, []));
		expect(ledger.left(1_000_000)).toBe(0);
		// The agent stopped at its lowered cap is capped; the reviewer may still spend.
		expect(ledger.capped(1_000_000)).toBe(true);
		expect(ledger.capped()).toBe(false);
		expect(ledger.left()).toBe(900_000);
	});

	it("reserves $1 for the reviewer, or a fifth of a smaller cap", () => {
		expect(reviewReserve(5_000_000)).toBe(1_000_000);
		expect(reviewReserve(20_000_000)).toBe(1_000_000);
		expect(reviewReserve(1_000_000)).toBe(200_000);
		expect(reviewReserve(0)).toBe(0);
	});

	it("starts from what the record has spent", () => {
		expect(spendLedger(5_000_000, 4_500_000).left()).toBe(500_000);
	});
});
