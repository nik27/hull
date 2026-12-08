import { EventEmitter } from "node:events";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { type CliDeps, cli } from "../../src/cli/cli.ts";
import type { Docker } from "../../src/kernel/docker/docker.ts";
import type { TaskOptions } from "../../src/kernel/run.ts";
import {
	createRun,
	listRuns,
	type RunFiles,
	type RunRecord,
	runsDir,
} from "../../src/kernel/store.ts";
import { record } from "./support/record.ts";
import { tempDir } from "./support/repo.ts";

const KEY = "sk-ant-api03-not-a-real-key";
const home = tempDir("hull-cli-");
let out: string;
let err: string;
let tasks: TaskOptions[];
let killed: Array<[number, string]>;
let signals: EventEmitter;
let sleeps: Array<() => void>;

beforeEach(() => {
	out = "";
	err = "";
	tasks = [];
	killed = [];
	signals = new EventEmitter();
	sleeps = [];
});

/** The run ends as `ending` says; process 123 started at `abc`. */
function deps(
	ending: (options: TaskOptions) => Promise<Partial<RunRecord>>,
	more: Partial<CliDeps> = {},
): CliDeps {
	return {
		env: { HULL_HOME: home(), ANTHROPIC_API_KEY: KEY },
		cwd: "/work",
		out: (text) => {
			out += text;
		},
		err: (text) => {
			err += text;
		},
		docker: () => ({}) as Docker,
		async runTask(options) {
			tasks.push(options);
			options.onEvent?.(options.files.event("setup", "1 commands"));
			const change = await ending(options);
			return options.files.update({ state: "ended", ...change });
		},
		signals,
		startOf: (pid) => (pid === 123 ? "abc" : undefined),
		kill: (pid, signal) => killed.push([pid, signal]),
		sleep: async () => {
			sleeps.shift()?.();
		},
		now: () => 0,
		pid: 123,
		user: { uid: 501, gid: 20 },
		doctor: () => 0,
		...more,
	};
}

const ends = (change: Partial<RunRecord>) => deps(async () => change);

describe("hull run", () => {
	it.each<[Partial<RunRecord>, number]>([
		[{ outcome: "delivered", branch: "hull/x" }, 0],
		[{ outcome: "needs_you", reason: "verify_red", branch: "hull/x" }, 2],
		[{ outcome: "failed", reason: "setup_failed" }, 1],
		[{ outcome: "stopped" }, 1],
	])("exits by outcome: %o", async (change, code) => {
		expect(await cli(["run", "add a test", "--repo", "repo"], ends(change))).toBe(code);
		expect(out).toMatch(/^run \d{8}-\d{6}-[0-9a-f]{4} · cap \$5\.00\n/);
		expect(out).toContain("setup   1 commands\n");
		const [task] = tasks;
		expect(task?.auth).toEqual({ kind: "api-key", key: KEY });
		expect(task?.files.record()).toMatchObject({
			task: "add a test",
			repo: "/work/repo",
			ref: "HEAD",
			model: "claude-sonnet-5-5",
			owner: "123.abc",
			capUsd: 5,
		});
	});

	it("says what a branch that is not delivered is", async () => {
		await cli(
			["run", "t"],
			ends({ outcome: "needs_you", reason: "refused_path", detail: "CLAUDE.md", branch: "hull/x" }),
		);
		expect(out).toContain(
			"\nneeds_you: refused_path: CLAUDE.md\nspent $0.00 · branch hull/x (unverified)\n",
		);
	});

	it("keeps the key out of the run's files", async () => {
		await cli(
			["run", "t", "--model", "claude-opus-5-5", "--effort", "high"],
			ends({ outcome: "delivered" }),
		);
		const [run] = listRuns(home());
		expect(run).toMatchObject({ model: "claude-opus-5-5", effort: "high" });
		const dir = path.join(runsDir(home()), run?.id ?? "");
		for (const file of ["run.json", "events.ndjson"]) {
			expect(readFileSync(path.join(dir, file), "utf8")).not.toContain(KEY);
		}
	});

	it("runs on a subscription token with its caps and the gap stated, and keeps it out of the files", async () => {
		const token = "sk-ant-oat01-not-a-real-subscription-token";
		const given = deps(async (options) => {
			options.files.event("agent", `echoed ${token}`);
			return { outcome: "needs_you", reason: "token_leak", detail: token };
		});
		const code = await cli(["run", "t", "--auth", "subscription"], {
			...given,
			env: { HULL_HOME: home(), CLAUDE_CODE_OAUTH_TOKEN: token },
		});
		expect(code).toBe(2);
		expect(tasks[0]?.auth).toEqual({ kind: "subscription", token });
		expect(out).toMatch(/· subscription · no dollar cap; wall 60 min, 200 turns per call\n/);
		expect(err).toMatch(
			/^warning: the tunnel cannot see inside TLS, so the agent can call the API itself/,
		);
		expect(out).toContain("\nsubscription, not metered");
		expect(out + err).not.toContain(token);
		const [run] = listRuns(home());
		expect(run).toMatchObject({ auth: "subscription", capUsd: 0, detail: "[redacted]" });
		const dir = path.join(runsDir(home()), run?.id ?? "");
		for (const file of ["run.json", "events.ndjson"]) {
			expect(readFileSync(path.join(dir, file), "utf8")).not.toContain(token);
		}
	});

	it.each<[string, string[], Partial<CliDeps["env"]>, RegExp]>([
		["no key", ["run", "t"], { ANTHROPIC_API_KEY: undefined }, /needs ANTHROPIC_API_KEY/],
		["a blank key", ["run", "t"], { ANTHROPIC_API_KEY: " " }, /needs ANTHROPIC_API_KEY/],
		["an unknown flag", ["run", "t", "--cap", "9"], {}, /Unknown option '--cap'/],
		["an unknown model", ["run", "t", "--model", "claude-x"], {}, /unknown model; known: claude-/],
		["an unknown effort", ["run", "t", "--effort", "huge"], {}, /unknown effort; known: low/],
		["an unknown auth", ["run", "t", "--auth", "oauth"], {}, /unknown auth; known: api-key/],
		[
			"a subscription run with no token",
			["run", "t", "--auth", "subscription"],
			{},
			/needs CLAUDE_CODE_OAUTH_TOKEN/,
		],
		[
			"a subscription token too short to scan for",
			["run", "t", "--auth", "subscription"],
			{ CLAUDE_CODE_OAUTH_TOKEN: "short" },
			/needs CLAUDE_CODE_OAUTH_TOKEN/,
		],
		["no task", ["run"], {}, /give one task/],
		["two tasks", ["run", "a", "b"], {}, /give one task/],
		["a blank task", ["run", " "], {}, /the task is blank/],
	])("refuses %s before any work", async (_, args, env, message) => {
		const given = ends({ outcome: "delivered" });
		expect(await cli(args, { ...given, env: { ...given.env, ...env } })).toBe(1);
		expect(err).toMatch(message);
		expect(tasks).toEqual([]);
		expect(existsSync(runsDir(home()))).toBe(false);
	});

	it.each(["SIGINT", "SIGTERM"] as const)(
		"aborts the run on %s, and takes a repeat for the same one",
		async (signal) => {
			let clock = 0;
			const code = await cli(
				["run", "t"],
				deps(
					async (options) => {
						signals.emit(signal);
						expect(options.signal?.aborted).toBe(true);
						// A terminal's Ctrl-C, passed on again by pnpm.
						clock = 999;
						signals.emit(signal);
						expect(killed).toEqual([]);
						expect(signals.listenerCount(signal)).toBe(1);
						return { outcome: "stopped" };
					},
					{ now: () => clock },
				),
			);
			expect(code).toBe(1);
			expect(err).toContain("stopping");
		},
	);

	it("quits at once on a later signal, through its default", async () => {
		let clock = 0;
		await cli(
			["run", "t"],
			deps(
				async () => {
					signals.emit("SIGINT");
					clock = 1000;
					signals.emit("SIGINT");
					expect(killed).toEqual([[123, "SIGINT"]]);
					expect(signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM")).toBe(0);
					return { outcome: "stopped" };
				},
				{ now: () => clock },
			),
		);
	});

	it("stops listening once the run ends", async () => {
		await cli(["run", "t"], ends({ outcome: "delivered" }));
		expect(signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM")).toBe(0);
	});
});

/** Owned by process 123, as `hull run` makes it. */
const made = (part: Partial<RunRecord> = {}): RunFiles => createRun(home(), record(part));

describe("hull ls and show", () => {
	it("lists runs, a dead owner's as failed", async () => {
		made({ id: "20261208-101500-ab12" });
		made({ id: "20261209-101500-ab12", owner: "456.abc" });
		expect(await cli(["ls"], ends({}))).toBe(0);
		expect(out).toMatch(
			/^20261209-101500-ab12 {2}failed: owner_gone.*\n20261208-101500-ab12 {2}running/,
		);
	});

	it("shows a run, and refuses an unknown or malformed id", async () => {
		made({ state: "ended", outcome: "delivered", branch: "hull/20261208-101500-ab12" });
		expect(await cli(["show", "20261208-101500-ab12"], ends({}))).toBe(0);
		expect(out).toContain("outcome   delivered\n");
		expect(await cli(["show", "20261208-101500-0000"], ends({}))).toBe(1);
		expect(await cli(["show", "../../etc"], ends({}))).toBe(1);
		expect(err).toContain("no run ../../etc");
	});

	it("follows events until the run ends", async () => {
		const files = made();
		files.event("input", "repo at HEAD", new Date("2026-12-08T10:15:01Z"));
		sleeps.push(
			() => files.event("agent", "claude-sonnet-5-5", new Date("2026-12-08T10:15:02Z")),
			() => {
				files.event("end", "delivered", new Date("2026-12-08T10:15:03Z"));
				files.update({ state: "ended", outcome: "delivered" });
			},
		);
		expect(await cli(["show", "20261208-101500-ab12", "--follow"], ends({}))).toBe(0);
		expect(out).toMatch(
			/^10:15:01 {2}input {3}repo at HEAD\n10:15:02 {2}agent {3}claude-sonnet-5-5\n10:15:03 {2}end {5}delivered\n\nrun /,
		);
		expect(out).toContain("outcome   delivered\n");
	});

	it("stops following a run whose record is gone", async () => {
		const files = made();
		sleeps.push(() => rmSync(path.join(files.dir, "run.json")));
		expect(await cli(["show", "20261208-101500-ab12", "--follow"], ends({}))).toBe(1);
		expect(err).toContain("no run 20261208-101500-ab12");
	});
});

describe("hull stop", () => {
	it("signals the run's own process and waits for the run to end", async () => {
		const files = made();
		sleeps.push(() => files.update({ state: "ended", outcome: "stopped" }));
		expect(await cli(["stop", "20261208-101500-ab12"], ends({}))).toBe(0);
		expect(killed).toEqual([[123, "SIGTERM"]]);
		expect(out).toBe("stopping 20261208-101500-ab12\nstopped\n");
	});

	it("signals no process that took a dead run's pid", async () => {
		made({ owner: "123.old" });
		expect(await cli(["stop", "20261208-101500-ab12"], ends({}))).toBe(1);
		expect(killed).toEqual([]);
		expect(err).toContain("already ended: failed: owner_gone");
	});

	it("waits on a run that ended as it was signalled", async () => {
		const files = made();
		sleeps.push(() => files.update({ state: "ended", outcome: "delivered" }));
		const gone = () => {
			throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
		};
		expect(await cli(["stop", "20261208-101500-ab12"], { ...ends({}), kill: gone })).toBe(0);
		expect(out).toContain("delivered\n");
	});

	it("signals no ended run", async () => {
		made({ state: "ended", outcome: "delivered" });
		expect(await cli(["stop", "20261208-101500-ab12"], ends({}))).toBe(1);
		expect(killed).toEqual([]);
	});
});

describe("usage", () => {
	it("shows the commands for no command or an unknown one", async () => {
		expect(await cli([], ends({}))).toBe(1);
		expect(await cli(["go"], ends({}))).toBe(1);
		expect(err).toContain('hull run "<task>"');
	});
});
