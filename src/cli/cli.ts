import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { MAX_PART } from "../kernel/brief.ts";
import { EFFORTS, type Effort, MAX_TURNS } from "../kernel/claude.ts";
import { checkDelivery, deliverRun, type GitHubAccess, NotDeliverable } from "../kernel/deliver.ts";
import type { Docker } from "../kernel/docker/docker.ts";
import { ownerIsDead, ownerOf, type StartOf } from "../kernel/docker/owner.ts";
import { type Git, gitRunner } from "../kernel/git.ts";
import { DeliveryError, type GitHubSite, githubToken, RETRY } from "../kernel/github.ts";
import { type SecretMatcher, secretMatcher } from "../kernel/leak.ts";
import { exitCode } from "../kernel/outcome.ts";
import type { Delivery, Pipeline } from "../kernel/pipeline.ts";
import { PRICES } from "../kernel/proxy/prices.ts";
import {
	DEFAULT_MODEL,
	RUN_WALL_MS,
	type RunAuth,
	SPEND_CAP_USD,
	type TaskOptions,
} from "../kernel/run.ts";
import {
	type CallRecord,
	createRun,
	hullHome,
	newRunId,
	type RunRecord,
	readEvents,
	readRecord,
	scanRuns,
	settled,
	sweepScratch,
	type Tokens,
} from "../kernel/store.ts";
import { deliveries, pipelines } from "../modules/index.ts";
import { jsonLine, jsonStream, runJson, showJson } from "./json.ts";
import { NODE_RANGE, supportedNode } from "./node.ts";
import {
	branchText,
	dollars,
	oneLine,
	renderEvent,
	renderList,
	renderRun,
	status,
} from "./render.ts";
import { isDay, renderStats, runStats } from "./stats.ts";

export const USAGE = `usage:
  hull run "<task>" [--repo <path>] [--ref <ref>] [--model <id>] [--effort <level>]
           [--auth api-key|subscription] [--pipeline <name>] [--context <file>]
           [--deliver branch|github] [--base <branch>] [--json]
  hull deliver <id> [--base <branch>]
  hull ls [--json]
  hull stats [--since <YYYY-MM-DD>] [--json]
  hull show <id> [--follow] [--json]
  hull stop <id>
  hull doctor
  hull --version
  hull --help
`;

const DEFAULT_PIPELINE = "default";

const STOP_SIGNALS = ["SIGINT", "SIGTERM"] as const;
/**
 * Repeats this soon are the same Ctrl-C: the terminal signals the whole group and pnpm forwards it.
 * A later one quits at once.
 */
const REPEAT_MS = 1_000;
const POLL_MS = 500;
const STOP_WAIT_MS = 120_000;

export interface Signals {
	on(signal: (typeof STOP_SIGNALS)[number], listener: () => void): unknown;
	off(signal: (typeof STOP_SIGNALS)[number], listener: () => void): unknown;
}

export interface CliDeps {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly cwd: string;
	readonly out: (text: string) => void;
	readonly err: (text: string) => void;
	readonly docker: () => Docker;
	readonly runTask: (options: TaskOptions) => Promise<RunRecord>;
	readonly signals: Signals;
	readonly startOf: StartOf;
	readonly kill: (pid: number, signal: NodeJS.Signals) => void;
	readonly sleep: (ms: number) => Promise<void>;
	/** Milliseconds, any origin. */
	readonly now: () => number;
	readonly pid: number;
	readonly user: { readonly uid: number; readonly gid: number };
	readonly doctor: () => number;
	readonly github: GitHubSite;
	/** Hull's own version, from package.json; read only when asked for. */
	readonly version: () => string;
	/** The Node running hull. */
	readonly node: { readonly version: string; readonly path: string };
}

class UsageError extends Error {}

function parse<const O extends ParseArgsOptionsConfig>(args: readonly string[], options: O) {
	try {
		return parseArgs({ args: [...args], options, allowPositionals: true, strict: true });
	} catch (error) {
		throw new UsageError((error as Error).message);
	}
}

function one(positionals: readonly string[], what: string): string {
	const [value] = positionals;
	if (positionals.length !== 1 || value === undefined) throw new UsageError(`give one ${what}`);
	return value;
}

async function run(args: readonly string[], deps: CliDeps): Promise<number> {
	const { values, positionals } = parse(args, {
		repo: { type: "string", default: "." },
		ref: { type: "string", default: "HEAD" },
		model: { type: "string", default: DEFAULT_MODEL },
		effort: { type: "string" },
		auth: { type: "string", default: "api-key" },
		deliver: { type: "string", default: "branch" },
		base: { type: "string" },
		pipeline: { type: "string", default: DEFAULT_PIPELINE },
		context: { type: "string" },
		json: { type: "boolean", default: false },
	});
	// With --json, stdout carries the stream only; everything for a person goes to stderr.
	const say = values.json ? deps.err : deps.out;
	const task = one(positionals, "task, in quotes");
	const pipeline = pipelineNamed(values.pipeline);
	const delivery = deliveryNamed(values.deliver);
	if (values.base !== undefined && delivery.pullRequest === undefined) {
		throw new UsageError("--base is for a delivery that opens a pull request");
	}
	if (task.trim() === "") throw new UsageError("the task is blank");
	const { model, effort } = values;
	if (!PRICES.has(model)) {
		throw new UsageError(`unknown model; known: ${[...PRICES.keys()].join(", ")}`);
	}
	if (effort !== undefined && !EFFORTS.includes(effort as Effort)) {
		throw new UsageError(`unknown effort; known: ${EFFORTS.join(", ")}`);
	}
	let context: string | undefined;
	if (values.context !== undefined) {
		try {
			context = readContext(path.resolve(deps.cwd, values.context));
		} catch (error) {
			if (!(error instanceof ContextRefused)) throw error;
			deps.err(`hull run --context: ${error.message}\n`);
			return 1;
		}
	}
	let auth: RunAuth;
	let secret: SecretMatcher | undefined;
	if (values.auth === "api-key") {
		const key = deps.env.ANTHROPIC_API_KEY;
		if (key === undefined || key.trim() === "") {
			deps.err("hull run needs ANTHROPIC_API_KEY; it reaches only the run's model proxy\n");
			return 1;
		}
		if (/\s/.test(key)) {
			deps.err(
				"hull run: ANTHROPIC_API_KEY holds whitespace, such as a trailing newline; set it without any\n",
			);
			return 1;
		}
		auth = { kind: "api-key", key };
	} else if (values.auth === "subscription") {
		const token = deps.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ?? "";
		if (token.length < 16) {
			deps.err(
				"hull run --auth subscription needs CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`)\n",
			);
			return 1;
		}
		auth = { kind: "subscription", token };
		secret = secretMatcher(token);
	} else {
		throw new UsageError("unknown auth; known: api-key, subscription");
	}
	const subscription = auth.kind === "subscription";
	const repo = path.resolve(deps.cwd, values.repo);
	let access: GitHubAccess | undefined;
	let base = values.base;
	if (delivery.pullRequest !== undefined) {
		access = githubAccess(deps);
		if (access === undefined) return 1;
		try {
			const source = { repo, ref: values.ref, ...(base !== undefined && { base }) };
			base = (await checkDelivery(access, source)).base;
		} catch (error) {
			if (!(error instanceof NotDeliverable || error instanceof DeliveryError)) throw error;
			const said = secretMatcher(access.token).redact(error.message);
			deps.err(`hull run --deliver ${delivery.name}: ${said}\n`);
			return 1;
		}
	}

	// What a killed run left, before this one starts.
	sweepScratch(hullHome(deps.env), (owner) => ownerIsDead(owner, deps.startOf));
	const files = createNew(hullHome(deps.env), secret, (id) => ({
		id,
		state: "running",
		owner: ownerOf(deps.pid, deps.startOf),
		startedAt: new Date().toISOString(),
		task,
		...(context !== undefined && { context }),
		...(values.pipeline !== DEFAULT_PIPELINE && { pipeline: values.pipeline }),
		repo,
		ref: values.ref,
		model,
		...(effort !== undefined && { effort }),
		...(subscription && { auth: "subscription" as const }),
		capUsd: subscription ? 0 : SPEND_CAP_USD,
		spent: 0,
	}));
	const { id } = files.record();
	if (subscription) {
		const wall = RUN_WALL_MS / 60_000;
		say(
			`run ${id} · subscription · no dollar cap; wall ${wall} min, ${MAX_TURNS} turns per call\n`,
		);
		deps.err(
			"warning: the tunnel cannot see inside TLS, so the agent can call the API itself with your token (any endpoint, server-side tools included). Use it only on code and tasks you trust.\n",
		);
	} else {
		say(`run ${id} · cap ${dollars(SPEND_CAP_USD * 1_000_000)}\n`);
	}

	const stream = values.json ? jsonStream(deps.out, files.record()) : undefined;
	stream?.started();

	const controller = new AbortController();
	let first: number | undefined;
	const listeners = STOP_SIGNALS.map((signal) => {
		const listener = () => {
			const now = deps.now();
			if (first === undefined) {
				first = now;
				deps.err("stopping: removing the run's containers (Ctrl-C again to quit now)\n");
				controller.abort();
			} else if (now - first >= REPEAT_MS) {
				// Its default ends the process. The next run sweeps what this one left.
				unlisten();
				deps.kill(deps.pid, signal);
			}
		};
		return [signal, listener] as const;
	});
	const unlisten = () => {
		for (const [signal, listener] of listeners) deps.signals.off(signal, listener);
	};
	for (const [signal, listener] of listeners) deps.signals.on(signal, listener);
	let record: RunRecord;
	try {
		record = await deps.runTask({
			docker: deps.docker(),
			git: gitRunner(),
			files,
			auth,
			user: deps.user,
			pipeline,
			signal: controller.signal,
			onEvent: (event) => {
				stream?.event(event);
				say(renderEvent(event));
			},
			...(stream !== undefined && {
				onCall: (call: CallRecord) => stream.call(call),
				onSpend: (spent: number, tokens: Tokens) => stream.spend(spent, tokens),
			}),
		});
	} finally {
		unlisten();
	}
	say(`\n${status(record)}`);
	if (record.detail !== undefined) say(`: ${oneLine(record.detail).slice(0, 200)}`);
	say(
		record.auth === "subscription"
			? "\nsubscription, not metered"
			: `\nspent ${dollars(record.spent)}`,
	);
	const branch = branchText(record);
	if (branch !== undefined) say(` · branch ${branch}`);
	say(`\nhull show ${id}\n`);
	let code = exitCode(record.outcome);
	if (access !== undefined && record.outcome === "delivered") {
		const secrets = secret === undefined ? [] : [secret];
		code = await pullRequest(deps, say, {
			...access,
			id,
			delivery,
			secrets,
			...(base !== undefined && { base }),
		});
	}
	// Last, after the pull request, so it carries the delivery.
	stream?.end(readRecord(hullHome(deps.env), id) ?? record);
	return code;
}

function pipelineNamed(name: string): Pipeline {
	const pipeline = Object.hasOwn(pipelines, name) ? pipelines[name] : undefined;
	if (pipeline === undefined) {
		throw new UsageError(`unknown pipeline; known: ${Object.keys(pipelines).join(", ")}`);
	}
	return pipeline;
}

class ContextRefused extends Error {}

/**
 * A regular UTF-8 file of at most 32 KiB, not blank. Opened without blocking, so a FIFO is refused
 * rather than waited on.
 */
function readContext(file: string): string {
	let fd: number;
	try {
		fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
		throw new ContextRefused(`cannot open ${oneLine(file)} (${code})`);
	}
	try {
		if (!fstatSync(fd).isFile()) throw new ContextRefused("not a regular file");
		const bytes = Buffer.alloc(MAX_PART + 1);
		let size = 0;
		for (let read = 1; read > 0 && size < bytes.length; size += read) {
			read = readSync(fd, bytes, size, bytes.length - size, null);
		}
		if (size > MAX_PART) throw new ContextRefused(`larger than ${MAX_PART} bytes`);
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
		} catch {
			throw new ContextRefused("not valid UTF-8");
		}
		if (text.trim() === "") throw new ContextRefused("the file is blank");
		return text;
	} finally {
		closeSync(fd);
	}
}

function deliveryNamed(name: string): Delivery {
	const delivery = Object.hasOwn(deliveries, name) ? deliveries[name] : undefined;
	if (delivery === undefined) {
		throw new UsageError(`unknown delivery; known: ${Object.keys(deliveries).join(", ")}`);
	}
	return delivery;
}

function githubAccess(deps: CliDeps, git: Git = gitRunner()): GitHubAccess | undefined {
	const token = githubToken(deps.env);
	if (token === undefined || token.length < 16) {
		deps.err("a pull request needs GH_TOKEN or GITHUB_TOKEN (`GH_TOKEN=$(gh auth token)` works)\n");
		return undefined;
	}
	return { git, site: deps.github, token, retry: { ...RETRY, sleep: deps.sleep } };
}

/** Exit 0 with the PR, 2 when it failed: the run stays delivered and `hull deliver` tries again. */
async function pullRequest(
	deps: CliDeps,
	say: (text: string) => void,
	options: GitHubAccess & {
		readonly id: string;
		readonly delivery: Delivery;
		readonly base?: string;
		readonly secrets: readonly SecretMatcher[];
	},
): Promise<number> {
	let record: RunRecord;
	try {
		record = await deliverRun({ ...options, home: hullHome(deps.env) });
	} catch (error) {
		if (!(error instanceof NotDeliverable)) throw error;
		deps.err(`${error.message}\n`);
		return 1;
	}
	const { delivery } = record;
	const pr =
		delivery?.url === undefined ? "" : `${delivery.url}${delivery.draft ? " (draft)" : ""}`;
	if (delivery?.error === undefined && pr !== "") {
		say(`pull request ${pr}\n`);
		return 0;
	}
	const before = pr === "" ? "" : `the pull request from before: ${pr}\n`;
	deps.err(
		`pull request failed: ${delivery?.error ?? "unknown"}\n${before}try again: hull deliver ${options.id}\n`,
	);
	return 2;
}

async function deliver(args: readonly string[], deps: CliDeps): Promise<number> {
	const { values, positionals } = parse(args, { base: { type: "string" } });
	const id = one(positionals, "run id");
	const record = found(deps, id);
	if (record === undefined) return 1;
	const delivery = deliveryNamed(record.delivery?.to ?? "github");
	const access = githubAccess(deps);
	if (access === undefined) return 1;
	const token = deps.env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ?? "";
	const secrets = token.length >= 16 ? [secretMatcher(token)] : [];
	const base = values.base;
	return pullRequest(deps, deps.out, {
		...access,
		id,
		delivery,
		secrets,
		...(base !== undefined && { base }),
	});
}

/** On an id clash within one second, draws again. */
function createNew(
	home: string,
	secret: SecretMatcher | undefined,
	record: (id: string) => RunRecord,
) {
	for (let attempt = 1; ; attempt++) {
		try {
			return createRun(home, record(newRunId()), secret);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt === 3) throw error;
		}
	}
}

function ls(args: readonly string[], deps: CliDeps): number {
	const { values, positionals } = parse(args, { json: { type: "boolean", default: false } });
	if (positionals.length > 0) throw new UsageError("ls takes no arguments");
	const scan = scanRuns(hullHome(deps.env));
	const records = scan.records.map((record) => settled(record, deps.startOf));
	deps.out(values.json ? jsonLine(records.map(runJson)) : renderList(records));
	if (scan.unreadable > 0) deps.err(`${unreadableText(scan.unreadable)} left out\n`);
	return 0;
}

const unreadableText = (n: number): string => `${n} unreadable ${n === 1 ? "run" : "runs"}`;

function stats(args: readonly string[], deps: CliDeps): number {
	const { values, positionals } = parse(args, {
		since: { type: "string" },
		json: { type: "boolean", default: false },
	});
	if (positionals.length > 0) throw new UsageError("stats takes no arguments");
	const { since } = values;
	if (since !== undefined && !isDay(since)) {
		throw new UsageError("--since takes a day, as YYYY-MM-DD (UTC)");
	}
	const scan = scanRuns(hullHome(deps.env));
	const runs = scan.records.map((record) => runJson(settled(record, deps.startOf)));
	const counted = runStats(runs, { since, unreadable: scan.unreadable });
	deps.out(values.json ? jsonLine(counted) : renderStats(counted));
	return 0;
}

function found(deps: CliDeps, id: string): RunRecord | undefined {
	const record = readRecord(hullHome(deps.env), id);
	if (record === undefined) deps.err(`no run ${oneLine(id)}\n`);
	return record && settled(record, deps.startOf);
}

async function show(args: readonly string[], deps: CliDeps): Promise<number> {
	const { values, positionals } = parse(args, {
		follow: { type: "boolean", default: false },
		json: { type: "boolean", default: false },
	});
	const id = one(positionals, "run id");
	let record = found(deps, id);
	if (record === undefined) return 1;
	if (values.json) {
		if (values.follow) return follow(deps, record);
		const { events } = readEvents(hullHome(deps.env), id, 0);
		deps.out(jsonLine(showJson(record, events)));
		return 0;
	}
	if (values.follow) {
		const home = hullHome(deps.env);
		for (let offset = 0; ; ) {
			const read = readEvents(home, id, offset);
			for (const event of read.events) deps.out(renderEvent(event));
			offset = read.next;
			if (record.state === "ended") break;
			await deps.sleep(POLL_MS);
			// Once ended, read events once more for the last ones.
			const again = found(deps, id);
			if (again === undefined) return 1;
			record = again;
		}
		deps.out("\n");
	}
	deps.out(renderRun(record));
	return 0;
}

/** The stream `run --json` prints, read from the store; joined mid-run, it replays what passed. */
async function follow(deps: CliDeps, start: RunRecord): Promise<number> {
	const home = hullHome(deps.env);
	const stream = jsonStream(deps.out, start);
	stream.started();
	let record = start;
	let calls = 0;
	for (let offset = 0; ; ) {
		const read = readEvents(home, record.id, offset);
		offset = read.next;
		const recorded = Array.isArray(record.calls) ? record.calls : [];
		const ended = recorded.slice(calls);
		calls = Math.max(calls, recorded.length);
		// In the order they happened, as `run --json` prints them.
		const lines = [
			...read.events.map((event) => ({ at: event.at, write: () => stream.event(event) })),
			...ended.map((call) => ({ at: call.endedAt, write: () => stream.call(call) })),
		].sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
		for (const line of lines) line.write();
		stream.spend(record.spent, record.tokens);
		if (record.state === "ended") break;
		await deps.sleep(POLL_MS);
		// Once ended, read events once more for the last ones.
		const again = found(deps, record.id);
		if (again === undefined) return 1;
		record = again;
	}
	stream.end(record);
	return 0;
}

async function stopRun(args: readonly string[], deps: CliDeps): Promise<number> {
	const { positionals } = parse(args, {});
	const id = one(positionals, "run id");
	const record = found(deps, id);
	if (record === undefined) return 1;
	if (record.state === "ended") {
		deps.err(`run ${id} already ended: ${status(record)}\n`);
		return 1;
	}
	// `settled` found its owner alive: this pid is still the run's process.
	const pid = Number(record.owner.split(".")[0]);
	try {
		deps.kill(pid, "SIGTERM");
	} catch (error) {
		// It ended since: the wait below reads how.
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
	deps.out(`stopping ${id}\n`);
	for (let waited = 0; waited < STOP_WAIT_MS; waited += POLL_MS) {
		await deps.sleep(POLL_MS);
		const now = found(deps, id);
		if (now === undefined || now.state === "ended") {
			deps.out(`${now === undefined ? "gone" : status(now)}\n`);
			return 0;
		}
	}
	deps.err(`run ${id} has not ended yet\n`);
	return 1;
}

export async function cli(args: readonly string[], deps: CliDeps): Promise<number> {
	const [command, ...rest] = args;
	// doctor reports the Node itself, so it still runs on one hull refuses.
	if (command !== "doctor" && !supportedNode(deps.node.version)) {
		deps.err(
			`hull: Node ${deps.node.version} (${deps.node.path}) is not supported; hull needs Node ${NODE_RANGE}\n`,
		);
		return 1;
	}
	try {
		switch (command) {
			case "--version":
				deps.out(`hull ${deps.version()}\n`);
				return 0;
			case "--help":
			case "-h":
				deps.out(USAGE);
				return 0;
			case "run":
				return await run(rest, deps);
			case "deliver":
				return await deliver(rest, deps);
			case "stats":
				return stats(rest, deps);
			case "ls":
				return ls(rest, deps);
			case "show":
				return await show(rest, deps);
			case "stop":
				return await stopRun(rest, deps);
			case "doctor":
				return deps.doctor();
			default:
				throw new UsageError(command === undefined ? "give a command" : "unknown command");
		}
	} catch (error) {
		if (!(error instanceof UsageError)) throw error;
		deps.err(`hull: ${error.message}\n${USAGE}`);
		return 1;
	}
}
