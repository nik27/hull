import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { type CliDeps, cli } from "../../src/cli/cli.ts";
import { FIELDS, runJson } from "../../src/cli/json.ts";
import { isDay, median, percentile, renderStats, runStats } from "../../src/cli/stats.ts";
import {
	type CallRecord,
	createRun,
	type RunRecord,
	runsDir,
	type Tokens,
} from "../../src/kernel/store.ts";
import { record } from "./support/record.ts";
import { tempDir } from "./support/repo.ts";
import { conforms } from "./support/schema.ts";

const home = tempDir("hull-stats-");
const MARK = "UNTRUSTED-MARK";
const zero: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const call = (n: number, part: Partial<CallRecord> = {}): CallRecord => ({
	n,
	kind: "agent",
	attempt: n,
	model: "claude-sonnet-5-5",
	startedAt: "2026-12-01T10:00:01.000Z",
	endedAt: "2026-12-01T10:00:30.000Z",
	spent: 0,
	tokens: zero,
	infraRetries: 0,
	ended: "commit",
	...part,
});

const review = (n: number, findings: number, blocking: number): CallRecord =>
	call(n, { kind: "review", attempt: 1, ended: "findings", findings, blocking });

/** An ended api-key run that lasted `seconds`; untrusted fields carry the mark. */
function ended(id: string, day: string, seconds: number, part: Partial<RunRecord>): RunRecord {
	const startedAt = `${day}T10:00:00.000Z`;
	return record({
		id,
		state: "ended",
		startedAt,
		endedAt: new Date(Date.parse(startedAt) + seconds * 1000).toISOString(),
		task: `${MARK} task`,
		detail: `${MARK} detail`,
		changed: [`${MARK}.ts`],
		...part,
	});
}

/**
 * Counted by hand below: six ended runs (one of them a dead owner's), one running, two unreadable.
 */
function fixtureStore(): void {
	const runs: RunRecord[] = [
		ended("20261201-100000-000a", "2026-12-01", 60, {
			outcome: "delivered",
			spent: 200_000,
			tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 },
			calls: [call(1, { spent: 150_000 }), review(2, 1, 0)],
		}),
		ended("20261202-100000-000b", "2026-12-02", 120, {
			outcome: "needs_you",
			reason: "verify_red",
			spent: 500_000,
			tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
			calls: [call(1), call(2), call(3)],
		}),
		ended("20261203-100000-000c", "2026-12-03", 300, {
			outcome: "needs_you",
			reason: "review_blocking",
			pipeline: "bugfix",
			model: "claude-opus-5-5",
			spent: 900_000,
			tokens: { input: 100, output: 200, cacheRead: 300, cacheWrite: 400 },
			calls: [call(1), review(2, 3, 2), call(3), review(4, 1, 1)],
		}),
		ended("20261204-100000-000d", "2026-12-04", 30, {
			outcome: "delivered",
			auth: "subscription",
			capUsd: 0,
			calls: [call(1, { estimatedUsd: 0.5, turns: 12 })],
		}),
		// From 0.3: no calls, no tokens.
		ended("20261120-100000-000e", "2026-11-20", 10, { outcome: "failed", reason: "setup_failed" }),
		// Its process died: failed, with no end time.
		record({
			id: "20261205-100000-000f",
			owner: "456.abc",
			startedAt: "2026-12-05T10:00:00.000Z",
			task: MARK,
			spent: 100_000,
			tokens: { input: 5, output: 5, cacheRead: 5, cacheWrite: 5 },
			calls: [call(1, { spent: 100_000, ended: "error" })],
		}),
		// Still running.
		record({ id: "20261206-100000-0010", startedAt: "2026-12-06T10:00:00.000Z", task: MARK }),
	];
	for (const run of runs) createRun(home(), run);
	const dir = (id: string) => path.join(runsDir(home()), id);
	mkdirSync(dir("20261207-100000-0011"));
	writeFileSync(path.join(dir("20261207-100000-0011"), "run.json"), "{");
	const { tokens: _, ...noTokens } = call(1);
	const broken = createRun(home(), record({ id: "20261207-100000-0012" }));
	writeFileSync(
		path.join(broken.dir, "run.json"),
		JSON.stringify({ ...record({ id: "20261207-100000-0012" }), calls: [noTokens] }),
	);
}

let out: string;
let err: string;
beforeEach(() => {
	out = "";
	err = "";
});

const deps = {
	get env() {
		return { HULL_HOME: home() };
	},
	out: (text: string) => {
		out += text;
	},
	err: (text: string) => {
		err += text;
	},
	startOf: (pid: number) => (pid === 123 ? "abc" : undefined),
	node: { version: "v26.13.1", path: "/opt/node/bin/node" },
} as unknown as CliDeps;

const statsOf = async (...args: string[]) => {
	expect(await cli(["stats", "--json", ...args], deps)).toBe(0);
	return JSON.parse(out);
};

describe("definitions", () => {
	it("takes the middle value, or the mean of the two middle ones", () => {
		expect(median([])).toBeNull();
		expect(median([5])).toBe(5);
		expect(median([9, 1, 5])).toBe(5);
		expect(median([1, 3, 10, 2])).toBe(2.5);
	});

	it("takes p90 by nearest rank", () => {
		expect(percentile([], 0.9)).toBeNull();
		expect(percentile([7], 0.9)).toBe(7);
		expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
		expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 0.9)).toBe(10);
	});

	it("knows a day", () => {
		expect(isDay("2026-12-01")).toBe(true);
		for (const bad of ["2026-02-31", "2026-12-1", "2026-12-01T00:00:00Z", "yesterday"]) {
			expect(isDay(bad)).toBe(false);
		}
	});

	it("gives a group without api-key runs no cost, not a zero cost", () => {
		const only = runJson(
			record({
				state: "ended",
				outcome: "delivered",
				auth: "subscription",
				capUsd: 0,
				calls: [call(1, { estimatedUsd: 3 })],
			}),
		);
		const { all } = runStats([only], { unreadable: 0 });
		expect(all.subscription).toBe(1);
		expect(all.cost).toEqual({ runs: 0, totalUsd: 0, medianUsd: null, p90Usd: null });
		expect(all.tokens).toBeNull();
		// It has no end time.
		expect(all.duration).toEqual({ runs: 0, medianMs: null, p90Ms: null });
	});

	it("is empty, with nulls, over no runs", () => {
		const stats = runStats([], { unreadable: 3 });
		expect(stats.all.deliveredShare).toBeNull();
		expect(stats.all.calls.perRun).toBeNull();
		expect(stats.all.review.blockedShare).toBeNull();
		expect(conforms(stats, FIELDS.stats)).toEqual([]);
		expect(renderStats(stats)).toBe("0 runs ended · 3 unreadable runs left out\n");
	});
});

describe("hull stats over a fixture store", () => {
	it("matches a hand count", async () => {
		fixtureStore();
		const stats = await statsOf();
		expect(stats).toMatchObject({ schema: 1, since: null, running: 1, unreadable: 2 });
		expect(stats.all).toEqual({
			runs: 6,
			subscription: 1,
			outcomes: { delivered: 2, needs_you: 2, failed: 2, stopped: 0 },
			deliveredShare: 2 / 6,
			reasons: [
				{ outcome: "failed", reason: "owner_gone", runs: 1 },
				{ outcome: "failed", reason: "setup_failed", runs: 1 },
				{ outcome: "needs_you", reason: "review_blocking", runs: 1 },
				{ outcome: "needs_you", reason: "verify_red", runs: 1 },
			],
			// $0.20, $0.50, $0.90, $0 (0.3) and $0.10 (the dead owner's); never the $0.50 estimate.
			cost: { runs: 5, totalUsd: 1.7, medianUsd: 0.2, p90Usd: 0.9 },
			tokens: { input: 116, output: 227, cacheRead: 338, cacheWrite: 449 },
			// 10 s, 30 s, 60 s, 120 s, 300 s; the dead owner's has no end.
			duration: { runs: 5, medianMs: 60_000, p90Ms: 300_000 },
			// 2 + 3 + 4 + 1 + 1 calls over the five runs that have any.
			calls: { runs: 5, perRun: 2.2 },
			review: { calls: 3, blocked: 2, blockedShare: 2 / 3 },
		});
		expect(
			stats.pipelines.map((one: { name: string; runs: number }) => [one.name, one.runs]),
		).toEqual([
			["default", 5],
			["bugfix", 1],
		]);
		expect(stats.models.map((one: { name: string; runs: number }) => [one.name, one.runs])).toEqual(
			[
				["claude-sonnet-5-5", 5],
				["claude-opus-5-5", 1],
			],
		);
		expect(stats.pipelines[1]).toMatchObject({
			cost: { runs: 1, totalUsd: 0.9, medianUsd: 0.9, p90Usd: 0.9 },
			calls: { runs: 1, perRun: 4 },
			review: { calls: 2, blocked: 2, blockedShare: 1 },
		});
		expect(conforms(stats, FIELDS.stats)).toEqual([]);
		expect(out).not.toContain(MARK);
		expect(out).not.toContain("untrusted");
		expect(out).not.toContain("estimated");
	});

	it("counts from a day on", async () => {
		fixtureStore();
		const stats = await statsOf("--since", "2026-12-03");
		expect(stats).toMatchObject({ since: "2026-12-03", running: 1, unreadable: 2 });
		expect(stats.all.runs).toBe(3);
		expect(stats.all.outcomes).toEqual({ delivered: 1, needs_you: 1, failed: 1, stopped: 0 });
		expect(stats.all.cost).toEqual({ runs: 2, totalUsd: 1, medianUsd: 0.5, p90Usd: 0.9 });
	});

	it("prints the same numbers for a person", async () => {
		fixtureStore();
		expect(await cli(["stats"], deps)).toBe(0);
		expect(out).toMatch(
			/^6 runs ended · 1 running run left out · 2 unreadable runs left out\n\nall {2}6 runs · delivered 2 \(33%\) · needs_you 2 · failed 2 · stopped 0\n/,
		);
		expect(out).toContain("  1 subscription run, not in cost\n");
		expect(out).toContain("  cost      $1.70 over 5 runs · median $0.20 · p90 $0.90\n");
		expect(out).toContain("  tokens    in 116, out 227, cache read 338, cache write 449\n");
		expect(out).toContain("  duration  median 1m 0s · p90 5m 0s\n");
		expect(out).toContain("  calls     2.2 per run, over 5 runs\n");
		expect(out).toContain("  review    blocked 2 of 3 reviews (67%)\n");
		expect(out).toContain("     1  failed: owner_gone\n");
		expect(out).toContain("\n\npipeline bugfix  1 run · ");
		expect(out).toContain("\n\nmodel claude-opus-5-5  1 run · ");
		expect(out).not.toContain(MARK);
	});

	it("refuses a --since that is not a day, and arguments", async () => {
		expect(await cli(["stats", "--since", "2026-13-01"], deps)).toBe(1);
		expect(err).toContain("hull: --since takes a day, as YYYY-MM-DD (UTC)\nusage:");
		expect(await cli(["stats", "all"], deps)).toBe(1);
		expect(out).toBe("");
	});
});

describe("hull show over malformed records", () => {
	it("refuses a record with a call without tokens, or an unparsable call date", async () => {
		const files = createRun(home(), record({ state: "ended", outcome: "delivered" }));
		const { tokens: _, ...noTokens } = call(1);
		for (const calls of [[noTokens], [call(1, { endedAt: "later" })]]) {
			writeFileSync(path.join(files.dir, "run.json"), JSON.stringify({ ...record(), calls }));
			for (const args of [[], ["--json"], ["--follow", "--json"]]) {
				err = "";
				expect(await cli(["show", record().id, ...args], deps)).toBe(1);
				expect(err).toBe(`no run ${record().id}\n`);
			}
		}
		expect(out).toBe("");
	});

	it("follows past an event whose time does not parse", async () => {
		const files = createRun(home(), record({ state: "ended", outcome: "delivered" }));
		writeFileSync(
			path.join(files.dir, "events.ndjson"),
			'{"at":"soon","step":"agent","text":"a"}\n{"at":"2026-12-08T10:15:02.000Z","step":"end","text":"delivered"}\n',
		);
		expect(await cli(["show", record().id, "--follow", "--json"], deps)).toBe(0);
		const types = out
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line).type);
		expect(types).toEqual(["started", "event", "end"]);
	});
});

describe("hull ls over unreadable records", () => {
	it("leaves them out and says how many, with or without --json", async () => {
		fixtureStore();
		expect(await cli(["ls"], deps)).toBe(0);
		expect(out.split("\n").filter(Boolean)).toHaveLength(7);
		expect(err).toBe("2 unreadable runs left out\n");
		out = "";
		err = "";
		expect(await cli(["ls", "--json"], deps)).toBe(0);
		expect(JSON.parse(out)).toHaveLength(7);
		expect(err).toBe("2 unreadable runs left out\n");
	});
});
