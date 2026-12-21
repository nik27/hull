import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	FIELDS,
	jsonLine,
	jsonStream,
	runJson,
	SCHEMA,
	type Shape,
	showJson,
} from "../../src/cli/json.ts";
import type { CallRecord, RunEvent, RunRecord } from "../../src/kernel/store.ts";
import { record } from "./support/record.ts";
import { conforms, widens } from "./support/schema.ts";

const tokens = { input: 28, output: 11781, cacheRead: 250044, cacheWrite: 50623 };

const agentCall: CallRecord = {
	n: 1,
	kind: "agent",
	attempt: 1,
	model: "claude-sonnet-5-5",
	effort: "high",
	startedAt: "2026-12-08T19:21:40.000Z",
	endedAt: "2026-12-08T19:23:11.196Z",
	spent: 240_000,
	tokens,
	infraRetries: 1,
	turns: 31,
	estimatedUsd: 0.25,
	ended: "commit",
};

const reviewCall: CallRecord = {
	n: 2,
	kind: "review",
	attempt: 1,
	model: "claude-sonnet-5-5",
	startedAt: "2026-12-08T19:23:20.000Z",
	endedAt: "2026-12-08T19:23:33.316Z",
	spent: 30_000,
	tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
	infraRetries: 0,
	ended: "findings",
	findings: 2,
	blocking: 1,
};

/** Every optional field set, untrusted text marked so the tests can find it. */
const full = (text = (name: string) => name): RunRecord =>
	record({
		state: "ended",
		outcome: "needs_you",
		reason: "verify_red",
		detail: text("detail"),
		endedAt: "2026-12-08T19:23:43.982Z",
		task: text("task"),
		context: text("context"),
		pipeline: "bugfix",
		base: "0123456789abcdef",
		effort: "high",
		spent: 270_000,
		tokens,
		calls: [agentCall, reviewCall],
		commit: "fedcba9876543210",
		branch: "hull/20261208-101500-ab12",
		report: {
			status: "done",
			summary: text("summary"),
			assumptions: [text("assumption")],
			problem: "not_a_file",
		},
		changed: [text("src/a.ts")],
		changedMore: 3,
		failed: {
			step: "verify",
			command: text("pnpm test"),
			code: 1,
			timedOut: false,
			stdoutTail: text("stdout"),
			stderrTail: text("stderr"),
		},
		review: {
			commit: "fedcba9876543210",
			findings: [
				{
					severity: "blocking",
					title: text("title"),
					detail: text("finding"),
					path: text("src/a.ts"),
					line: 4,
				},
				{ severity: "non_blocking", title: text("title"), detail: text("finding") },
			],
		},
		delivery: {
			to: "github",
			at: "2026-12-08T19:24:00.000Z",
			base: "main",
			url: "https://github.com/o/r/pull/7",
			number: 7,
			draft: true,
			error: text("pr error"),
		},
	});

/** A 0.3 record: no calls, no tokens. */
const old = (): RunRecord =>
	record({ state: "ended", outcome: "failed", reason: "setup_failed", spent: 0 });

const subscription = (): RunRecord =>
	record({
		auth: "subscription",
		capUsd: 0,
		calls: [
			{ ...agentCall, spent: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
		],
	});

const events = (text = (name: string) => name): RunEvent[] => [
	{ at: "2026-12-08T19:21:36.000Z", step: "input", text: text("repo at HEAD") },
	{ at: "2026-12-08T19:21:40.000Z", step: "agent", text: text("claude-sonnet-5-5"), call: 1 },
];

function streamOf(start: RunRecord, ended: RunRecord, seen: readonly RunEvent[]) {
	const lines: Record<string, unknown>[] = [];
	const stream = jsonStream((text) => lines.push(JSON.parse(text)), start);
	stream.started();
	for (const event of seen) stream.event(event);
	for (const call of ended.calls ?? []) stream.call(call);
	stream.spend(100_000, tokens);
	stream.spend(ended.spent, ended.tokens);
	stream.end(ended);
	return lines;
}

const lineShape = (type: string): Shape => FIELDS.lines[type as keyof typeof FIELDS.lines] as Shape;

describe("the run object", () => {
	it("matches the field list exactly, for a full, a 0.3 and a subscription record", () => {
		for (const made of [full(), old(), subscription()]) {
			expect(conforms(runJson(made), FIELDS.run)).toEqual([]);
			expect(conforms(showJson(made, events()), FIELDS.show)).toEqual([]);
			for (const line of streamOf(made, made, events())) {
				expect(conforms(line, lineShape(String(line.type)))).toEqual([]);
			}
		}
	});

	it("is in dollars and milliseconds, with nulls for what a run lacks", () => {
		const run = runJson(full());
		expect(run).toMatchObject({
			schema: 1,
			outcome: "needs_you",
			pipeline: "bugfix",
			auth: "api-key",
			capUsd: 5,
			spentUsd: 0.27,
			tokens,
			review: { commit: "fedcba9876543210", findings: 2, blocking: 1 },
			delivery: { number: 7, draft: true, failed: true },
		});
		expect(run.calls).toEqual([
			expect.objectContaining({ n: 1, ms: 91196, spentUsd: 0.24, turns: 31, ended: "commit" }),
			expect.objectContaining({ n: 2, ms: 13316, spentUsd: 0.03, findings: 2, blocking: 1 }),
		]);
		expect(runJson(old())).toMatchObject({
			calls: [],
			tokens: null,
			pipeline: "default",
			review: null,
			delivery: null,
			untrusted: { report: null, changed: null, failed: null, findings: [] },
		});
	});

	it("has no dollar figure for a subscription run, only the stream's estimate", () => {
		const run = runJson(subscription());
		expect(run).toMatchObject({ auth: "subscription", capUsd: null, spentUsd: null, tokens: null });
		expect(run.calls[0]).toMatchObject({ spentUsd: null, tokens: null, estimatedUsd: 0.25 });
		const lines: string[] = [];
		const stream = jsonStream((text) => lines.push(text), subscription());
		stream.spend(10, tokens);
		expect(lines).toEqual([]);
	});

	it("keeps every untrusted string under `untrusted`, in every output", () => {
		const mark = (name: string) => `UNTRUSTED ${name}`;
		const marked = full(mark);
		const outputs: unknown[] = [
			runJson(marked),
			showJson(marked, events(mark)),
			...streamOf(marked, marked, events(mark)),
		];
		const outside: string[] = [];
		const walk = (value: unknown, at: string): void => {
			if (typeof value === "string" && value.includes("UNTRUSTED")) outside.push(at);
			if (typeof value !== "object" || value === null) return;
			for (const [key, item] of Object.entries(value)) {
				if (key !== "untrusted") walk(item, `${at}.${key}`);
			}
		};
		for (const [index, output] of outputs.entries()) walk(output, `#${index}`);
		expect(outside).toEqual([]);
		// And it is all there, under the key.
		expect(JSON.stringify(outputs).match(/UNTRUSTED/g)?.length).toBeGreaterThan(40);
	});

	it("strips control and escape characters, keeping line breaks", () => {
		const run = runJson(
			record({ task: "fix\u001b[31m it\nnow\u0007", model: "m\u001b]8;;x\u0007" }),
		);
		expect(run.untrusted.task).toBe("fix it\nnow");
		expect(run.model).toBe("m");
	});

	it("writes a spend line only when the spend or tokens change", () => {
		const lines = streamOf(full(), full(), []).filter((line) => line.type === "spend");
		const again: unknown[] = [];
		const stream = jsonStream((text) => again.push(JSON.parse(text)), full());
		stream.spend(5, tokens);
		stream.spend(5, tokens);
		stream.spend(5, undefined);
		expect(lines).toHaveLength(2);
		expect(again).toEqual([{ schema: 1, type: "spend", spentUsd: 0.000005, tokens }]);
	});
});

describe("jsonLine", () => {
	it("escapes the line and paragraph separators a line reader would split on", () => {
		const value = { text: "a\u2028b\u2029c\nd" };
		const line = jsonLine(value);
		expect(line).toBe('{"text":"a\\u2028b\\u2029c\\nd"}\n');
		expect(line.slice(0, -1)).not.toMatch(/[\n\u2028\u2029]/);
		expect(JSON.parse(line)).toEqual(value);
	});

	it("is how every stream line is written", () => {
		const lines: string[] = [];
		jsonStream((text) => lines.push(text), record()).event({
			at: "2026-12-08T10:00:00.000Z",
			step: "agent",
			text: "x\u2028y",
		});
		expect(lines).toEqual([
			jsonLine({
				schema: 1,
				type: "event",
				at: "2026-12-08T10:00:00.000Z",
				step: "agent",
				call: null,
				untrusted: { text: "x\u2028y" },
			}),
		]);
	});
});

describe("the schema tripwire", () => {
	const frozen = (n: number): Shape =>
		JSON.parse(readFileSync(new URL(`./schema/${n}.json`, import.meta.url), "utf8"));
	const raise = (broken: string[]) =>
		broken.length === 0
			? []
			: [
					`raise SCHEMA in src/cli/json.ts and freeze test/unit/schema/${SCHEMA + 1}.json`,
					...broken,
				];

	it(`keeps every field of schema ${SCHEMA}, with its type`, () => {
		expect(raise(widens(FIELDS, frozen(SCHEMA)))).toEqual([]);
	});

	it("fails on a removed or retyped field, and passes an added one", () => {
		const base = frozen(SCHEMA) as { run: Record<string, Shape> };
		const { spentUsd: _, ...removed } = base.run;
		expect(widens({ ...base, run: removed }, base)).toEqual(["$.run.spentUsd: removed"]);
		expect(widens({ ...base, run: { ...base.run, spentUsd: "string|null" } }, base)).toEqual([
			"$.run.spentUsd: number|null became string|null",
		]);
		expect(widens({ ...base, run: { ...base.run, tokens: TOKENS_NOT_NULL } }, base)).toEqual([
			"$.run.tokens: object|null became object",
		]);
		expect(widens({ ...base, run: { ...base.run, added: "string" } }, base)).toEqual([]);
	});
});

const TOKENS_NOT_NULL: Shape = {
	input: "number",
	output: "number",
	cacheRead: "number",
	cacheWrite: "number",
};
