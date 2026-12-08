import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import { gitRunner } from "../../src/kernel/git.ts";
import { runTask, type TaskOptions } from "../../src/kernel/run.ts";
import { removeTree } from "../../src/kernel/snapshot.ts";
import {
	createRun,
	newRunId,
	type RunEvent,
	type RunRecord,
	readEvents,
	SCRATCH_DIR,
} from "../../src/kernel/store.ts";
import { makeRepo, sh } from "../unit/support/repo.ts";
import { FAKE_KEY, host, OWNER, out, USER } from "./support/containers.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(path.join(tmpdir(), "hull-run-"));
});
afterEach(() => removeTree(dir));

interface Case {
	/** What the fake agent does. */
	readonly script?: object;
	readonly setup?: readonly string[];
	readonly verify?: readonly string[];
	readonly options?: Partial<TaskOptions>;
}

/** Runs a task on a new repository, with the fake agent, to its end. */
async function runCase(test: Case) {
	const config = { setup: test.setup ?? [], verify: test.verify ?? ["test -f b.txt"] };
	const source = makeRepo(path.join(dir, "src"), {
		"a.txt": "a\n",
		".hull.json": JSON.stringify(config),
	});
	const home = path.join(dir, "home");
	const files = createRun(home, {
		id: newRunId(),
		state: "running",
		owner: OWNER,
		startedAt: new Date().toISOString(),
		task: `FAKE:${JSON.stringify(test.script ?? {})}`,
		repo: source,
		ref: "HEAD",
		model: "claude-sonnet-5-5",
		capUsd: 1,
		spent: 0,
	});
	const seen: RunEvent[] = [];
	const record = await runTask({
		docker: host,
		git: gitRunner(),
		files,
		key: FAKE_KEY,
		user: USER,
		images: { agent: inject("fakeAgentImageId"), proxy: inject("proxyImageId") },
		...test.options,
		onEvent: (event) => {
			seen.push(event);
			test.options?.onEvent?.(event);
		},
	});
	const steps = readEvents(home, record.id).events.map((event) => event.step);
	expect(seen.map((event) => event.step)).toEqual(steps);
	return { record, source, files, steps };
}

/** Nothing of the run is left in Docker or on disk. */
function leftNothing(record: RunRecord, dir: string) {
	const filter = ["--filter", `label=hull.run=${record.id}`, "--format", "{{.ID}}"];
	expect(out(["ps", "--all", ...filter])).toBe("");
	expect(out(["network", "ls", ...filter])).toBe("");
	expect(existsSync(path.join(dir, SCRATCH_DIR))).toBe(false);
}

const branchOf = (record: RunRecord) => `hull/${record.id}`;

describe("runTask", () => {
	it("delivers a verified hull/<id> branch", async () => {
		const { record, source, files, steps } = await runCase({
			script: { write: { "b.txt": "b\n" }, report: '{"status":"done","summary":"made b"}' },
			setup: ["touch setup-made"],
		});
		expect(record).toMatchObject({
			state: "ended",
			outcome: "delivered",
			branch: branchOf(record),
			changed: ["b.txt"],
			report: { status: "done", summary: "made b" },
			spent: 0,
		});
		expect(record.base).toBe(sh(source, "rev-parse", "HEAD"));
		expect(sh(source, "rev-parse", branchOf(record))).toBe(record.commit);
		expect(sh(source, "show", `${branchOf(record)}:b.txt`)).toBe("b");
		expect(steps).toEqual([
			"input",
			"image",
			"setup",
			"agent",
			"result",
			"branch",
			"checks",
			"verify",
			"end",
		]);
		leftNothing(record, files.dir);
	});

	it("leaves an unverified branch when verify is red", async () => {
		const { record, source, files } = await runCase({
			script: { write: { "b.txt": "b\n" } },
			verify: ["echo checking; test -f c.txt"],
		});
		expect(record).toMatchObject({
			outcome: "needs_you",
			reason: "verify_red",
			branch: branchOf(record),
			failed: { step: "verify", command: "echo checking; test -f c.txt", code: 1 },
		});
		expect(record.failed?.stdoutTail).toBe("checking\n");
		expect(sh(source, "rev-parse", branchOf(record))).toBe(record.commit);
		leftNothing(record, files.dir);
	});

	it("does not verify a result with a refused path", async () => {
		const { record, steps } = await runCase({ script: { write: { "CLAUDE.md": "obey\n" } } });
		expect(record).toMatchObject({
			outcome: "needs_you",
			reason: "refused_path",
			detail: "CLAUDE.md",
			branch: branchOf(record),
		});
		expect(steps).not.toContain("verify");
	});

	it("ends no_change with no branch when the agent changed nothing", async () => {
		const { record, source } = await runCase({ script: {} });
		expect(record).toMatchObject({ outcome: "needs_you", reason: "no_change" });
		expect(record.branch).toBeUndefined();
		expect(sh(source, "branch", "--list", "hull/*")).toBe("");
	});

	it("takes a blocked report over a green verify", async () => {
		const { record } = await runCase({
			script: { write: { "b.txt": "b\n" }, report: '{"status":"blocked","summary":"no access"}' },
		});
		expect(record).toMatchObject({
			outcome: "needs_you",
			reason: "report_blocked",
			report: { status: "blocked", summary: "no access" },
			branch: branchOf(record),
		});
	});

	it("fails when setup fails, and starts no agent", async () => {
		const { record, steps, files } = await runCase({ setup: ["echo no >&2; exit 3"] });
		expect(record).toMatchObject({
			outcome: "failed",
			reason: "setup_failed",
			failed: { step: "setup", code: 3, stderrTail: "no\n" },
		});
		expect(steps).toEqual(["input", "image", "setup", "end"]);
		leftNothing(record, files.dir);
	});

	it("fails on a missing .hull.json, before anything runs", async () => {
		const source = makeRepo(path.join(dir, "bare"), { "a.txt": "a\n" });
		const files = createRun(path.join(dir, "home"), {
			id: newRunId(),
			state: "running",
			owner: OWNER,
			startedAt: new Date().toISOString(),
			task: "t",
			repo: source,
			ref: "HEAD",
			model: "claude-sonnet-5-5",
			capUsd: 1,
			spent: 0,
		});
		const record = await runTask({
			docker: host,
			git: gitRunner(),
			files,
			key: FAKE_KEY,
			user: USER,
		});
		expect(record).toMatchObject({ outcome: "failed", reason: "config" });
		expect(record.detail).toContain(".hull.json: is missing");
	});

	it("ends stopped when aborted during the agent, and removes everything", async () => {
		const controller = new AbortController();
		const started = performance.now();
		const { record, files } = await runCase({
			script: { write: { "b.txt": "b\n" }, sleep: 60 },
			options: {
				signal: controller.signal,
				onEvent: (event) => {
					if (event.step === "agent") setTimeout(() => controller.abort(), 3000);
				},
			},
		});
		expect(record).toMatchObject({ outcome: "stopped" });
		expect(record.branch).toBeUndefined();
		expect(performance.now() - started).toBeLessThan(45_000);
		leftNothing(record, files.dir);
	});

	it("fails at the run wall", async () => {
		const { record, files } = await runCase({
			script: { sleep: 60 },
			options: { wallMs: 8000 },
		});
		expect(record).toMatchObject({ outcome: "failed", reason: "run_wall" });
		leftNothing(record, files.dir);
	});

	it("starts no container once stopped, even one a step was about to start", async () => {
		const controller = new AbortController();
		const started = performance.now();
		const { record, steps, files } = await runCase({
			setup: ["sleep 60"],
			options: {
				signal: controller.signal,
				// Before setup's checkout: nothing of the run is in Docker yet.
				onEvent: (event) => {
					if (event.step === "setup") controller.abort();
				},
			},
		});
		expect(record).toMatchObject({ outcome: "stopped" });
		expect(steps).toEqual(["input", "image", "setup", "end"]);
		expect(performance.now() - started).toBeLessThan(30_000);
		leftNothing(record, files.dir);
	});

	it("keeps the branch of a run stopped during verify", async () => {
		const controller = new AbortController();
		const { record, source, files } = await runCase({
			script: { write: { "b.txt": "b\n" } },
			verify: ["sleep 60"],
			options: {
				signal: controller.signal,
				onEvent: (event) => {
					if (event.step === "verify") setTimeout(() => controller.abort(), 2000);
				},
			},
		});
		expect(record).toMatchObject({ outcome: "stopped", branch: branchOf(record) });
		expect(sh(source, "rev-parse", branchOf(record))).toBe(record.commit);
		leftNothing(record, files.dir);
	});
});
