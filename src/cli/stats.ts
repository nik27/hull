import { type RunJson, SCHEMA } from "./json.ts";
import { duration, oneLine } from "./render.ts";

const OUTCOMES = ["delivered", "needs_you", "failed", "stopped"] as const;
/** The outcomes whose reasons are ranked. */
const RANKED = ["needs_you", "failed"] as const;

type Tokens = NonNullable<RunJson["tokens"]>;

/** `true` for a `YYYY-MM-DD` that names a real day. */
export function isDay(text: string): boolean {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
	const time = Date.parse(`${text}T00:00:00Z`);
	return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === text;
}

/** The middle value, or the mean of the two middle ones; `null` for none. */
export function median(values: readonly number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	const upper = sorted[middle] as number;
	return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] as number) + upper) / 2;
}

/** Nearest rank: the smallest value with at least `p` of the values at or below it. */
export function percentile(values: readonly number[], p: number): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] as number;
}

/** To whole micro-dollars, so a sum of dollars prints as the proxy metered it. */
const usd = (dollars: number): number => Math.round(dollars * 1_000_000) / 1_000_000;
const ratio = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);

function group(runs: readonly RunJson[]) {
	const outcomes = Object.fromEntries(
		OUTCOMES.map((outcome) => [outcome, runs.filter((run) => run.outcome === outcome).length]),
	) as Record<(typeof OUTCOMES)[number], number>;

	const counts = new Map<string, { outcome: string; reason: string; runs: number }>();
	for (const run of runs) {
		if (run.reason === null || !RANKED.some((outcome) => outcome === run.outcome)) continue;
		const key = `${run.outcome}\n${run.reason}`;
		const seen = counts.get(key) ?? { outcome: String(run.outcome), reason: run.reason, runs: 0 };
		counts.set(key, { ...seen, runs: seen.runs + 1 });
	}
	const reasons = [...counts.values()].sort(
		(a, b) =>
			b.runs - a.runs || a.outcome.localeCompare(b.outcome) || a.reason.localeCompare(b.reason),
	);

	// Metered at the proxy: api-key runs only, never the agent's own estimate.
	const metered = runs.filter((run) => run.auth === "api-key" && run.spentUsd !== null);
	const spent = metered.map((run) => run.spentUsd as number);
	const tokens: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	for (const run of metered) {
		if (run.tokens === null) continue;
		tokens.input += run.tokens.input;
		tokens.output += run.tokens.output;
		tokens.cacheRead += run.tokens.cacheRead;
		tokens.cacheWrite += run.tokens.cacheWrite;
	}

	// A run whose process died has no end, so no duration.
	const durations = runs.flatMap((run) =>
		run.endedAt === null ? [] : [Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt))],
	);

	// Runs from before 0.4 recorded no calls.
	const withCalls = runs.filter((run) => run.calls.length > 0);
	const callCount = withCalls.reduce((sum, run) => sum + run.calls.length, 0);
	const reviews = runs.flatMap((run) =>
		run.calls.filter((call) => call.kind === "review" && call.findings !== null),
	);
	const blocked = reviews.filter((call) => (call.blocking ?? 0) > 0).length;

	return {
		runs: runs.length,
		subscription: runs.filter((run) => run.auth === "subscription").length,
		outcomes,
		deliveredShare: ratio(outcomes.delivered, runs.length),
		reasons,
		cost: {
			runs: metered.length,
			totalUsd: usd(spent.reduce((sum, value) => sum + value, 0)),
			medianUsd: metered.length === 0 ? null : usd(median(spent) as number),
			p90Usd: percentile(spent, 0.9),
		},
		tokens: metered.length === 0 ? null : tokens,
		duration: {
			runs: durations.length,
			medianMs: median(durations),
			p90Ms: percentile(durations, 0.9),
		},
		calls: { runs: withCalls.length, perRun: ratio(callCount, withCalls.length) },
		review: { calls: reviews.length, blocked, blockedShare: ratio(blocked, reviews.length) },
	};
}

export type Group = ReturnType<typeof group>;

function grouped(runs: readonly RunJson[], by: (run: RunJson) => string) {
	const named = new Map<string, RunJson[]>();
	for (const run of runs) named.set(by(run), [...(named.get(by(run)) ?? []), run]);
	return [...named.entries()]
		.map(([name, members]) => ({ name, ...group(members) }))
		.sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
}

export interface StatsOptions {
	/** `YYYY-MM-DD`, UTC: runs started that day or later. */
	readonly since?: string | undefined;
	/** Records the store could not read; they have no start to filter on. */
	readonly unreadable: number;
}

/**
 * Over ended runs, as `--json` maps them: overall, by pipeline and by model. A run whose process
 * died reads as failed (`settled`); running runs are counted and left out.
 */
export function runStats(all: readonly RunJson[], options: StatsOptions) {
	const from = options.since === undefined ? undefined : Date.parse(`${options.since}T00:00:00Z`);
	const runs = all.filter((run) => from === undefined || Date.parse(run.startedAt) >= from);
	const ended = runs.filter((run) => run.state === "ended");
	return {
		schema: SCHEMA,
		since: options.since ?? null,
		running: runs.length - ended.length,
		unreadable: options.unreadable,
		all: group(ended),
		pipelines: grouped(ended, (run) => run.pipeline),
		models: grouped(ended, (run) => run.model),
	};
}

export type Stats = ReturnType<typeof runStats>;

const percent = (share: number | null): string =>
	share === null ? "—" : `${Math.round(share * 100)}%`;
const money = (value: number | null): string => (value === null ? "—" : `$${value.toFixed(2)}`);
const time = (ms: number | null): string => (ms === null ? "—" : duration(ms));
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function groupLines(title: string, stats: Group): string[] {
	const { outcomes, cost, tokens, calls, review } = stats;
	const lines = [
		`${title}  ${plural(stats.runs, "run")} · delivered ${outcomes.delivered} (${percent(stats.deliveredShare)}) · needs_you ${outcomes.needs_you} · failed ${outcomes.failed} · stopped ${outcomes.stopped}`,
	];
	if (stats.subscription > 0) {
		lines.push(`  ${plural(stats.subscription, "subscription run")}, not in cost`);
	}
	if (cost.runs > 0) {
		lines.push(
			`  cost      ${money(cost.totalUsd)} over ${plural(cost.runs, "run")} · median ${money(cost.medianUsd)} · p90 ${money(cost.p90Usd)}`,
		);
	}
	if (tokens !== null) {
		lines.push(
			`  tokens    in ${tokens.input}, out ${tokens.output}, cache read ${tokens.cacheRead}, cache write ${tokens.cacheWrite}`,
		);
	}
	if (stats.duration.runs > 0) {
		lines.push(
			`  duration  median ${time(stats.duration.medianMs)} · p90 ${time(stats.duration.p90Ms)}`,
		);
	}
	if (calls.perRun !== null) {
		lines.push(`  calls     ${calls.perRun.toFixed(1)} per run, over ${plural(calls.runs, "run")}`);
	}
	if (review.calls > 0) {
		lines.push(
			`  review    blocked ${review.blocked} of ${plural(review.calls, "review")} (${percent(review.blockedShare)})`,
		);
	}
	for (const { outcome, reason, runs } of stats.reasons) {
		lines.push(`  ${String(runs).padStart(4)}  ${outcome}: ${oneLine(reason)}`);
	}
	return lines;
}

/** `hull stats`. */
export function renderStats(stats: Stats): string {
	const since = stats.since === null ? "" : ` since ${stats.since}`;
	const left = [
		stats.running > 0 ? `${plural(stats.running, "running run")} left out` : "",
		stats.unreadable > 0 ? `${plural(stats.unreadable, "unreadable run")} left out` : "",
	].filter(Boolean);
	const head = `${plural(stats.all.runs, "run")} ended${since}${left.length > 0 ? ` · ${left.join(" · ")}` : ""}`;
	if (stats.all.runs === 0) return `${head}\n`;
	const sections = [
		groupLines("all", stats.all),
		...stats.pipelines.map((one) => groupLines(`pipeline ${oneLine(one.name)}`, one)),
		...stats.models.map((one) => groupLines(`model ${oneLine(one.name)}`, one)),
	];
	return `${[head, ...sections.map((lines) => lines.join("\n"))].join("\n\n")}\n`;
}
