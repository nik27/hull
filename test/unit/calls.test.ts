import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRun } from "../../src/kernel/agent.ts";
import type { StreamReport } from "../../src/kernel/claude.ts";
import {
	type CallRuntime,
	type ContextOptions,
	createContext,
	liveSpend,
} from "../../src/kernel/context.ts";
import type { Docker } from "../../src/kernel/docker/docker.ts";
import type { RunNetworks } from "../../src/kernel/docker/peer.ts";
import type { Git } from "../../src/kernel/git.ts";
import { type RunProxy, spentOf } from "../../src/kernel/model-proxy.ts";
import type { ReserveLine, UsageLine } from "../../src/kernel/proxy/server.ts";
import { type CallRecord, createRun, type RunEvent, type Tokens } from "../../src/kernel/store.ts";
import { record } from "./support/record.ts";
import { tempDir } from "./support/repo.ts";

const dir = tempDir("hull-calls-");

const untouchable = <T extends object>(name: string) =>
	new Proxy({} as T, {
		get: () => () => {
			throw new Error(`${name} was used`);
		},
	});

/** What one agent container does while its proxy meters it. */
interface Step {
	/** Reserve before each request, in micro-dollars. */
	readonly reserve?: number;
	/** Each request's settled cost, in micro-dollars. */
	readonly requests?: readonly number[];
	readonly stream?: Partial<StreamReport>;
	/** Thrown after the requests, as a stop or a crash would. */
	readonly throws?: () => Error;
}

type UsageFn = ((line: UsageLine) => void) | undefined;

/** A proxy whose lines a step writes, as the real one gets them from its container. */
function fakeProxy(onUsage: UsageFn) {
	const lines: (UsageLine | ReserveLine)[] = [];
	let spent = 0;
	const proxy: RunProxy & { request(cost: number, reserve?: number): void } = {
		baseUrl: "http://peer",
		token: "t",
		spent: () => spentOf(lines),
		died: () => false,
		usage: () => lines.filter((line): line is UsageLine => line.type === "usage"),
		statuses: () => [],
		stop: async () => proxy.usage(),
		request(cost, reserve) {
			if (reserve !== undefined) lines.push({ type: "reserve", cost: reserve } as ReserveLine);
			spent += cost;
			const line: UsageLine = {
				type: "usage",
				model: "m",
				usage: {
					input: cost / 10,
					output: 1,
					cacheRead: 2,
					cacheWrite5m: 3,
					cacheWrite1h: 0,
				} as UsageLine["usage"],
				cost,
				estimated: false,
				spent,
			};
			lines.push(line);
			onUsage?.(line);
		},
	};
	return proxy;
}

function runtime(steps: Step[], signal?: AbortController) {
	let proxy: ReturnType<typeof fakeProxy> | undefined;
	const fake: CallRuntime = {
		createRunNetworks: (async () => ({ peerIp: "10.0.0.2" }) as unknown as RunNetworks) as never,
		startTunnel: (async () => {
			throw new Error("no tunnel in api-key runs");
		}) as never,
		startProxy: (async (_docker: Docker, options: { onUsage?: (line: UsageLine) => void }) => {
			proxy = fakeProxy(options.onUsage);
			return proxy;
		}) as never,
		runAgent: (async () => {
			const step = steps.shift();
			if (step === undefined || proxy === undefined) throw new Error("no step left");
			for (const cost of step.requests ?? []) proxy.request(cost, step.reserve);
			if (step.throws !== undefined) {
				signal?.abort();
				throw step.throws();
			}
			const ran = mkdtempSync(path.join(tmpdir(), "hull-call-"));
			return {
				dir: ran,
				work: ran,
				out: ran,
				exit: { code: 0, timedOut: false },
				stream: { result: "error", text: "it broke", ...step.stream },
				stderrTail: "",
				report: { status: "done", summary: "", assumptions: [] },
			} as unknown as AgentRun;
		}) as never,
	};
	return fake;
}

function context(part: Partial<ContextOptions> & { steps: Step[]; capUsd?: number }) {
	const controller = new AbortController();
	const files = createRun(path.join(dir(), "home"), record({ capUsd: part.capUsd ?? 5, spent: 0 }));
	const events: { step: string; call?: number }[] = [];
	const calls: CallRecord[] = [];
	const spends: number[] = [];
	const options = {
		docker: untouchable<Docker>("docker"),
		git: untouchable<Git>("git") as unknown as Git,
		files,
		auth: { kind: "api-key", key: "k" },
		config: { setup: [], verify: ["true"], refused: [] },
		step: {} as ContextOptions["step"],
		peerImage: "p",
		instructions: [],
		signal: controller.signal,
		deadline: Date.now() + 60 * 60_000,
		wallMs: 60 * 60_000,
		agentWallSeconds: 40 * 60,
		infraBackoffMs: 0,
		say: (step: string, _text: string, call?: number) =>
			events.push({ step, ...(call !== undefined && { call }) }),
		stopped: () => {
			if (controller.signal.aborted) throw new Error("stopped");
		},
		onCall: (call: CallRecord) => calls.push(call),
		onSpend: (spent: number) => spends.push(spent),
		runtime: runtime(part.steps, controller),
		...part,
	} as ContextOptions;
	return { ...createContext(options), files, events, calls, spends };
}

const sum = (calls: readonly CallRecord[]) => calls.reduce((total, call) => total + call.spent, 0);
const tokenSum = (calls: readonly CallRecord[]): Tokens =>
	calls.reduce(
		(total, call) => ({
			input: total.input + call.tokens.input,
			output: total.output + call.tokens.output,
			cacheRead: total.cacheRead + call.tokens.cacheRead,
			cacheWrite: total.cacheWrite + call.tokens.cacheWrite,
		}),
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	);

/** The calls' spend and tokens are the run's. */
function expectSums(files: ReturnType<typeof context>["files"]) {
	const run = files.record();
	const calls = run.calls ?? [];
	expect(sum(calls)).toBe(run.spent);
	expect(tokenSum(calls)).toEqual(run.tokens ?? tokenSum([]));
}

describe("call records", () => {
	it("sums every proxy of a call that ran again after an infra failure", async () => {
		const { ctx, files, calls, events } = context({
			steps: [
				{ requests: [100_000, 50_000], stream: { apiStatus: 500 } },
				{ requests: [200_000], stream: { turns: 7, costUsd: 0.4 } },
			],
		});
		await expect(ctx.agent()).resolves.toMatchObject({ kind: "ended" });
		const entry = files.record().calls?.[0];
		expect(entry).toMatchObject({
			n: 1,
			kind: "agent",
			attempt: 1,
			spent: 350_000,
			infraRetries: 1,
			turns: 7,
			estimatedUsd: 0.4,
			ended: "ended",
		});
		expect(entry?.tokens).toEqual({ input: 35_000, output: 3, cacheRead: 6, cacheWrite: 9 });
		expect(files.record().spent).toBe(350_000);
		expectSums(files);
		expect(calls).toEqual(files.record().calls);
		// The call's own events carry its number.
		expect(events.filter((event) => event.call === 1).map((event) => event.step)).toContain(
			"infra",
		);
	});

	it("records a call that ended before any proxy, spending nothing", async () => {
		const { ctx, files } = context({ capUsd: 0, steps: [] });
		await ctx.agent();
		expect(files.record().calls).toEqual([
			expect.objectContaining({ n: 1, kind: "agent", spent: 0, infraRetries: 0, ended: "ended" }),
		]);
		expectSums(files);
	});

	it("records a call that spent up to the cap and then ended spend_cap before its retry", async () => {
		// The agent keeps a fifth of a $0.30 cap for the reviewer, so $0.24 is all it may spend.
		const { ctx, files } = context({
			capUsd: 0.3,
			steps: [{ requests: [250_000], stream: { apiStatus: 500 } }],
		});
		await expect(ctx.agent()).resolves.toEqual({
			kind: "ended",
			ending: { outcome: "needs_you", reason: "spend_cap" },
		});
		expect(files.record().calls).toEqual([
			expect.objectContaining({ spent: 250_000, ended: "ended" }),
		]);
		expect(files.record().spent).toBe(250_000);
		expectSums(files);
	});

	it("records a call stopped mid-run, with what it spent before the stop", async () => {
		const { ctx, files } = context({
			steps: [{ requests: [120_000], throws: () => new Error("stopped") }],
		});
		await expect(ctx.agent()).rejects.toThrow("stopped");
		expect(files.record().calls).toEqual([
			expect.objectContaining({ spent: 120_000, ended: "stopped" }),
		]);
		expect(files.record().spent).toBe(120_000);
		expectSums(files);
	});

	it("refuses a call started while another runs, and meters the first as before", async () => {
		const { ctx, files } = context({ steps: [{ requests: [100_000] }] });
		const [first, second] = await Promise.allSettled([ctx.agent(), ctx.agent()]);
		expect(first.status).toBe("fulfilled");
		expect(second).toEqual({
			status: "rejected",
			reason: new Error(
				"call 1 is still running: a pipeline awaits each ctx.agent() and ctx.review() before the next",
			),
		});
		expect(files.record().calls).toEqual([expect.objectContaining({ n: 1, spent: 100_000 })]);
		expectSums(files);
	});

	it("records a call that threw for another reason as an error", async () => {
		const { ctx, files } = context({ steps: [] });
		await expect(ctx.agent()).rejects.toThrow("no step left");
		expect(files.record().calls).toEqual([expect.objectContaining({ ended: "error", spent: 0 })]);
		expectSums(files);
	});

	it("counts no infra retry for a stop during the wait before it", async () => {
		const stop = new AbortController();
		const { ctx, files } = context({
			signal: stop.signal,
			infraBackoffMs: 60_000,
			say: (step: string) => {
				if (step === "infra") stop.abort();
			},
			steps: [{ requests: [10_000], stream: { apiStatus: 500 } }],
		});
		await expect(ctx.agent()).rejects.toThrow();
		expect(files.record().calls).toEqual([
			expect.objectContaining({ infraRetries: 0, ended: "stopped", spent: 10_000 }),
		]);
		expectSums(files);
	});

	it("reports the call's own error when writing its entry fails too", async () => {
		const { ctx, files } = context({ steps: [] });
		const update = files.update.bind(files);
		vi.spyOn(files, "update").mockImplementation((patch) => {
			if ("calls" in patch) throw new Error("disk full");
			return update(patch);
		});
		await expect(ctx.agent()).rejects.toThrow("no step left");
	});

	it("counts calls of each kind on their own, and every call's spend stays in the run's", async () => {
		const { ctx, files } = context({
			steps: [{ requests: [10_000], stream: { apiStatus: 500 } }, { requests: [20_000] }],
		});
		await ctx.agent();
		const [entry] = files.record().calls ?? [];
		expect(entry).toMatchObject({ kind: "agent", attempt: 1, spent: 30_000 });
		expect(Date.parse(entry?.endedAt ?? "")).toBeGreaterThanOrEqual(
			Date.parse(entry?.startedAt ?? ""),
		);
		expectSums(files);
	});
});

describe("running spend", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("follows settled usage while a call runs, never the open reserve, and ends on the ledger", async () => {
		const { ctx, files, spends } = context({
			spendEveryMs: 60_000,
			steps: [{ reserve: 2_000_000, requests: [100_000, 150_000] }],
		});
		await ctx.agent();
		// The first line is written at once, the second coalesced away, then the call's own.
		expect(spends).toEqual([100_000, 250_000]);
		expect(Math.max(...spends)).toBeLessThan(2_000_000);
		expect(files.record().spent).toBe(250_000);
		expectSums(files);
	});

	it("writes the newest offer at most once per interval, never lower, and drops a failing write", () => {
		vi.useFakeTimers();
		const written: number[] = [];
		const live = liveSpend((spent) => {
			if (spent === 30) throw new Error("disk full");
			written.push(spent);
		}, 250);
		const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		live.offer(10, none);
		live.offer(20, none);
		live.offer(15, none);
		expect(written).toEqual([10]);
		vi.advanceTimersByTime(250);
		expect(written).toEqual([10, 20]);
		live.offer(30, none);
		vi.advanceTimersByTime(250);
		live.offer(40, none);
		vi.advanceTimersByTime(250);
		expect(written).toEqual([10, 20, 40]);
		live.offer(50, none);
		live.offer(60, none);
		live.settle(70);
		vi.advanceTimersByTime(1000);
		expect(written).toEqual([10, 20, 40]);
		live.offer(65, none);
		expect(written).toEqual([10, 20, 40]);
	});
});

describe("event call numbers", () => {
	it("stores the call an event happened in", () => {
		const files = createRun(path.join(dir(), "home"), record({}));
		const event: RunEvent = files.event("agent", "m", new Date(0), 3);
		expect(event).toEqual({ at: new Date(0).toISOString(), step: "agent", text: "m", call: 3 });
		expect(files.event("verify", "1 commands")).not.toHaveProperty("call");
	});
});
