import path from "node:path";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { EFFORTS, type Effort, MAX_TURNS } from "../kernel/claude.ts";
import type { Docker } from "../kernel/docker/docker.ts";
import { ownerOf, type StartOf } from "../kernel/docker/owner.ts";
import { gitRunner } from "../kernel/git.ts";
import { type SecretMatcher, secretMatcher } from "../kernel/leak.ts";
import { exitCode } from "../kernel/outcome.ts";
import { PRICES } from "../kernel/proxy/prices.ts";
import {
	DEFAULT_MODEL,
	RUN_WALL_MS,
	type RunAuth,
	SPEND_CAP_USD,
	type TaskOptions,
} from "../kernel/run.ts";
import {
	createRun,
	hullHome,
	listRuns,
	newRunId,
	type RunRecord,
	readEvents,
	readRecord,
	settled,
} from "../kernel/store.ts";
import {
	branchText,
	dollars,
	oneLine,
	renderEvent,
	renderList,
	renderRun,
	status,
} from "./render.ts";

export const USAGE = `usage:
  hull run "<task>" [--repo <path>] [--ref <ref>] [--model <id>] [--effort <level>]
           [--auth api-key|subscription]
  hull ls
  hull show <id> [--follow]
  hull stop <id>
  hull doctor
`;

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
	});
	const task = one(positionals, "task, in quotes");
	if (task.trim() === "") throw new UsageError("the task is blank");
	const { model, effort } = values;
	if (!PRICES.has(model)) {
		throw new UsageError(`unknown model; known: ${[...PRICES.keys()].join(", ")}`);
	}
	if (effort !== undefined && !EFFORTS.includes(effort as Effort)) {
		throw new UsageError(`unknown effort; known: ${EFFORTS.join(", ")}`);
	}
	let auth: RunAuth;
	let secret: SecretMatcher | undefined;
	if (values.auth === "api-key") {
		const key = deps.env.ANTHROPIC_API_KEY;
		if (key === undefined || key.trim() === "") {
			deps.err("hull run needs ANTHROPIC_API_KEY; it reaches only the run's model proxy\n");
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

	const files = createNew(hullHome(deps.env), secret, (id) => ({
		id,
		state: "running",
		owner: ownerOf(deps.pid, deps.startOf),
		startedAt: new Date().toISOString(),
		task,
		repo: path.resolve(deps.cwd, values.repo),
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
		deps.out(
			`run ${id} · subscription · no dollar cap; wall ${wall} min, ${MAX_TURNS} turns per call\n`,
		);
		deps.err(
			"warning: the tunnel cannot see inside TLS, so the agent can call the API itself with your token (any endpoint, server-side tools included). Use it only on code and tasks you trust.\n",
		);
	} else {
		deps.out(`run ${id} · cap ${dollars(SPEND_CAP_USD * 1_000_000)}\n`);
	}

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
			signal: controller.signal,
			onEvent: (event) => deps.out(renderEvent(event)),
		});
	} finally {
		unlisten();
	}
	deps.out(`\n${status(record)}`);
	if (record.detail !== undefined) deps.out(`: ${oneLine(record.detail).slice(0, 200)}`);
	deps.out(
		record.auth === "subscription"
			? "\nsubscription, not metered"
			: `\nspent ${dollars(record.spent)}`,
	);
	const branch = branchText(record);
	if (branch !== undefined) deps.out(` · branch ${branch}`);
	deps.out(`\nhull show ${id}\n`);
	return exitCode(record.outcome);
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
	const { positionals } = parse(args, {});
	if (positionals.length > 0) throw new UsageError("ls takes no arguments");
	const records = listRuns(hullHome(deps.env)).map((record) => settled(record, deps.startOf));
	deps.out(renderList(records));
	return 0;
}

function found(deps: CliDeps, id: string): RunRecord | undefined {
	const record = readRecord(hullHome(deps.env), id);
	if (record === undefined) deps.err(`no run ${oneLine(id)}\n`);
	return record && settled(record, deps.startOf);
}

async function show(args: readonly string[], deps: CliDeps): Promise<number> {
	const { values, positionals } = parse(args, { follow: { type: "boolean", default: false } });
	const id = one(positionals, "run id");
	let record = found(deps, id);
	if (record === undefined) return 1;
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
	try {
		switch (command) {
			case "run":
				return await run(rest, deps);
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
