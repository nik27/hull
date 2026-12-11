import type { Finding } from "../kernel/review.ts";
import type { CallRecord, RunEvent, RunRecord, Tokens } from "../kernel/store.ts";
import { safeText } from "../kernel/text.ts";

/**
 * Raised on any removal, rename or retype of a field; adding one leaves it. A tripwire, not a
 * promise: hull prints only the current number.
 */
export const SCHEMA = 1;

/**
 * Every field `--json` prints, with its type: a leaf is `|`-joined JSON types, `[shape]` an array,
 * `{ $nullable: shape }` a shape or `null`. The output must match it exactly.
 */
export type Shape =
	| string
	| readonly [Shape]
	| { readonly $nullable: Shape }
	| { readonly [key: string]: Shape };

const TOKENS = {
	input: "number",
	output: "number",
	cacheRead: "number",
	cacheWrite: "number",
} as const;

const CALL = {
	n: "number",
	kind: "string",
	attempt: "number",
	model: "string",
	effort: "string|null",
	startedAt: "string",
	endedAt: "string",
	ms: "number",
	spentUsd: "number|null",
	tokens: { $nullable: TOKENS },
	infraRetries: "number",
	turns: "number|null",
	estimatedUsd: "number|null",
	ended: "string",
	findings: "number|null",
	blocking: "number|null",
} as const;

const EVENT = {
	at: "string",
	step: "string",
	call: "number|null",
	untrusted: { text: "string" },
} as const;

const RUN = {
	schema: "number",
	id: "string",
	state: "string",
	outcome: "string|null",
	reason: "string|null",
	pipeline: "string",
	model: "string",
	effort: "string|null",
	auth: "string",
	repo: "string",
	ref: "string",
	base: "string|null",
	startedAt: "string",
	endedAt: "string|null",
	capUsd: "number|null",
	spentUsd: "number|null",
	tokens: { $nullable: TOKENS },
	commit: "string|null",
	branch: "string|null",
	changedMore: "number|null",
	review: { $nullable: { commit: "string", findings: "number", blocking: "number" } },
	delivery: {
		$nullable: {
			to: "string",
			at: "string",
			base: "string|null",
			url: "string|null",
			number: "number|null",
			draft: "boolean|null",
			failed: "boolean",
		},
	},
	calls: [CALL],
	untrusted: {
		task: "string",
		context: "string|null",
		detail: "string|null",
		report: {
			$nullable: {
				status: "string",
				summary: "string",
				assumptions: ["string"],
				problem: "string|null",
			},
		},
		changed: { $nullable: ["string"] },
		failed: {
			$nullable: {
				step: "string",
				command: "string",
				code: "number",
				timedOut: "boolean",
				stdoutTail: "string",
				stderrTail: "string",
			},
		},
		findings: [
			{
				severity: "string",
				title: "string",
				detail: "string",
				path: "string|null",
				line: "number|null",
			},
		],
		deliveryError: "string|null",
	},
} as const;

const GROUP = {
	runs: "number",
	subscription: "number",
	outcomes: { delivered: "number", needs_you: "number", failed: "number", stopped: "number" },
	deliveredShare: "number|null",
	reasons: [{ outcome: "string", reason: "string", runs: "number" }],
	cost: { runs: "number", totalUsd: "number", medianUsd: "number|null", p90Usd: "number|null" },
	tokens: { $nullable: TOKENS },
	duration: { runs: "number", medianMs: "number|null", p90Ms: "number|null" },
	calls: { runs: "number", perRun: "number|null" },
	review: { calls: "number", blocked: "number", blockedShare: "number|null" },
} as const;

const STATS = {
	schema: "number",
	since: "string|null",
	running: "number",
	unreadable: "number",
	all: GROUP,
	pipelines: [{ name: "string", ...GROUP }],
	models: [{ name: "string", ...GROUP }],
} as const;

const line = (type: Record<string, Shape>) => ({ schema: "number", type: "string", ...type });

/** The contract, as `test/unit/schema/<SCHEMA>.json` freezes it. */
export const FIELDS = {
	run: RUN,
	show: { ...RUN, events: [EVENT] },
	stats: STATS,
	lines: {
		started: line({
			id: "string",
			startedAt: "string",
			capUsd: "number|null",
			model: "string",
			effort: "string|null",
			auth: "string",
			pipeline: "string",
		}),
		event: line(EVENT),
		call: line({ call: CALL }),
		spend: line({ spentUsd: "number", tokens: TOKENS }),
		end: line({ run: RUN }),
	},
} as const satisfies Record<string, Shape>;

const usd = (micro: number): number => micro / 1_000_000;
const or = <T>(value: T | undefined): T | null => value ?? null;
const metered = (record: RunRecord): boolean => record.auth !== "subscription";

/** Every string without control, escape or direction characters; newlines kept. */
function cleaned<T>(value: T): T {
	if (typeof value === "string") return safeText(value) as T;
	if (Array.isArray(value)) return value.map(cleaned) as T;
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, cleaned(item)]),
		) as T;
	}
	return value;
}

const tokensOf = (tokens: Tokens) => ({
	input: tokens.input,
	output: tokens.output,
	cacheRead: tokens.cacheRead,
	cacheWrite: tokens.cacheWrite,
});

function callJson(call: CallRecord, isMetered: boolean) {
	return {
		n: call.n,
		kind: call.kind,
		attempt: call.attempt,
		model: call.model,
		effort: or(call.effort),
		startedAt: call.startedAt,
		endedAt: call.endedAt,
		ms: Math.max(0, Date.parse(call.endedAt) - Date.parse(call.startedAt)),
		spentUsd: isMetered ? usd(call.spent) : null,
		tokens: isMetered ? tokensOf(call.tokens) : null,
		infraRetries: call.infraRetries,
		turns: or(call.turns),
		estimatedUsd: or(call.estimatedUsd),
		ended: call.ended,
		findings: or(call.findings),
		blocking: or(call.blocking),
	};
}

const findingJson = (finding: Finding) => ({
	severity: finding.severity,
	title: finding.title,
	detail: finding.detail,
	path: or(finding.path),
	line: or(finding.line),
});

function runObject(record: RunRecord) {
	const isMetered = metered(record);
	const { review, delivery, report, failed } = record;
	return {
		schema: SCHEMA,
		id: record.id,
		state: record.state,
		outcome: or(record.outcome),
		reason: or(record.reason),
		pipeline: record.pipeline ?? "default",
		model: record.model,
		effort: or(record.effort),
		auth: isMetered ? "api-key" : "subscription",
		repo: record.repo,
		ref: record.ref,
		base: or(record.base),
		startedAt: record.startedAt,
		endedAt: or(record.endedAt),
		capUsd: isMetered ? record.capUsd : null,
		spentUsd: isMetered ? usd(record.spent) : null,
		tokens: isMetered && record.tokens !== undefined ? tokensOf(record.tokens) : null,
		commit: or(record.commit),
		branch: or(record.branch),
		changedMore: or(record.changedMore),
		review:
			review === undefined
				? null
				: {
						commit: review.commit,
						findings: review.findings.length,
						blocking: review.findings.filter((finding) => finding.severity === "blocking").length,
					},
		delivery:
			delivery === undefined
				? null
				: {
						to: delivery.to,
						at: delivery.at,
						base: or(delivery.base),
						url: or(delivery.url),
						number: or(delivery.number),
						draft: or(delivery.draft),
						failed: delivery.error !== undefined,
					},
		// A record from before 0.4, or a hand-edited one, may have none.
		calls: (Array.isArray(record.calls) ? record.calls : []).map((call) =>
			callJson(call, isMetered),
		),
		untrusted: {
			task: record.task,
			context: or(record.context),
			detail: or(record.detail),
			report:
				report === undefined
					? null
					: {
							status: report.status,
							summary: report.summary,
							assumptions: [...report.assumptions],
							problem: or(report.problem),
						},
			changed: record.changed === undefined ? null : [...record.changed],
			failed:
				failed === undefined
					? null
					: {
							step: failed.step,
							command: failed.command,
							code: failed.code,
							timedOut: failed.timedOut,
							stdoutTail: failed.stdoutTail,
							stderrTail: failed.stderrTail,
						},
			findings: (review?.findings ?? []).map(findingJson),
			deliveryError: or(delivery?.error),
		},
	};
}

const eventObject = (event: RunEvent) => ({
	at: event.at,
	step: event.step,
	call: or(event.call),
	untrusted: { text: event.text },
});

/** One run, as `ls --json` lists it and `end` carries it. */
export const runJson = (record: RunRecord) => cleaned(runObject(record));

export type RunJson = ReturnType<typeof runJson>;

/** `show --json`: the run and its events. */
export const showJson = (record: RunRecord, events: readonly RunEvent[]) =>
	cleaned({ ...runObject(record), events: events.map(eventObject) });

/**
 * One JSON line as `--json` prints it. U+2028 and U+2029 are escaped: JSON allows them raw, but
 * line readers such as Node's `readline` split on them, which would cut a line in two.
 */
export const jsonLine = (value: unknown): string =>
	`${JSON.stringify(value).replace(/[\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16)}`)}\n`;

export type StreamLine = Record<string, unknown> & { readonly type: string };

/**
 * The NDJSON stream, one line per call to `write`. `run --json` and `show --follow --json` both
 * print it; a `spend` line is written only when the spend or tokens changed.
 */
export function jsonStream(write: (text: string) => void, record: RunRecord) {
	const isMetered = metered(record);
	let lastSpend = "";
	const emit = (type: string, body: Record<string, unknown>) =>
		write(jsonLine(cleaned({ schema: SCHEMA, type, ...body })));
	return {
		started(): void {
			const run = runObject(record);
			emit("started", {
				id: run.id,
				startedAt: run.startedAt,
				capUsd: run.capUsd,
				model: run.model,
				effort: run.effort,
				auth: run.auth,
				pipeline: run.pipeline,
			});
		},
		event(event: RunEvent): void {
			emit("event", eventObject(event));
		},
		call(call: CallRecord): void {
			emit("call", { call: callJson(call, isMetered) });
		},
		/** Micro-dollars. Nothing for a subscription run, which has nothing metered. */
		spend(spent: number, tokens: Tokens | undefined): void {
			if (!isMetered) return;
			const body = {
				spentUsd: usd(spent),
				tokens: tokens === undefined ? null : tokensOf(tokens),
			};
			const key = JSON.stringify(body);
			if (key === lastSpend || body.tokens === null) return;
			lastSpend = key;
			emit("spend", body);
		},
		end(ended: RunRecord): void {
			emit("end", { run: runObject(ended) });
		},
	};
}
