import { EventEmitter } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, inject, it } from "vitest";
import { cli } from "../../src/cli/cli.ts";
import { FIELDS } from "../../src/cli/json.ts";
import { deliverRun } from "../../src/kernel/deliver.ts";
import { startOf } from "../../src/kernel/docker/owner.ts";
import { gitRunner } from "../../src/kernel/git.ts";
import { secretMatcher } from "../../src/kernel/leak.ts";
import type { Pipeline } from "../../src/kernel/pipeline.ts";
import { runTask, type TaskOptions } from "../../src/kernel/run.ts";
import {
	createRun,
	newRunId,
	type RunEvent,
	type RunRecord,
	readEvents,
	SCRATCH_DIR,
} from "../../src/kernel/store.ts";
import { bugfixPipeline } from "../../src/modules/bugfix.ts";
import { githubDelivery } from "../../src/modules/github.ts";
import { fakeSite, githubLike } from "../unit/support/github.ts";
import { record as recordWith } from "../unit/support/record.ts";
import { makeRepo, sh, tempDir } from "../unit/support/repo.ts";
import { conforms } from "../unit/support/schema.ts";
import { FAKE_KEY, host, OWNER, out, USER } from "./support/containers.ts";

const dir = tempDir("hull-run-");

const newRecord = (repo: string, task: string, token?: string) =>
	createRun(
		path.join(dir(), "home"),
		recordWith({
			id: newRunId(),
			owner: OWNER,
			startedAt: new Date().toISOString(),
			task,
			repo,
			capUsd: 1,
		}),
		token === undefined ? undefined : secretMatcher(token),
	);

/** Stands in for a `claude setup-token` token; the tunnel never needs a real one here. */
const TOKEN = "sk-ant-oat01-fake-subscription-token-for-hull-tests";

interface Case {
	/** Added to the base commit. */
	readonly base?: Record<string, string>;
	readonly script?: object;
	readonly setup?: readonly string[];
	readonly verify?: readonly string[];
	readonly options?: Partial<TaskOptions>;
	/** Runs in subscription mode with `TOKEN`. */
	readonly subscription?: boolean;
}

async function runCase(test: Case) {
	const config = { setup: test.setup ?? [], verify: test.verify ?? ["test -f b.txt"] };
	const source = makeRepo(path.join(dir(), "src"), {
		"a.txt": "a\n",
		".hull.json": JSON.stringify(config),
		...test.base,
	});
	const token = test.subscription ? TOKEN : undefined;
	const files = newRecord(source, `FAKE:${JSON.stringify(test.script ?? {})}`, token);
	const seen: RunEvent[] = [];
	const record = await runTask({
		docker: host,
		git: gitRunner(),
		files,
		auth: token ? { kind: "subscription", token } : { kind: "api-key", key: FAKE_KEY },
		user: USER,
		images: { agent: inject("fakeAgentImageId"), proxy: inject("proxyImageId") },
		...test.options,
		onEvent: (event) => {
			seen.push(event);
			test.options?.onEvent?.(event);
		},
	});
	const steps = readEvents(path.join(dir(), "home"), record.id).events.map((event) => event.step);
	expect(seen.map((event) => event.step)).toEqual(steps);
	return { record, source, files, steps };
}

/** Nothing left in Docker or on disk. */
function leftNothing(record: RunRecord, dir: string) {
	const filter = ["--filter", `label=hull.run=${record.id}`, "--format", "{{.ID}}"];
	expect(out(["ps", "--all", ...filter])).toBe("");
	expect(out(["network", "ls", ...filter])).toBe("");
	expect(existsSync(path.join(dir, SCRATCH_DIR))).toBe(false);
}

const branchOf = (record: RunRecord) => `hull/${record.id}`;

/** Every file of the run's store, as text. */
const storeText = (files: { dir: string }) =>
	readdirSync(files.dir)
		.map((name) => readFileSync(path.join(files.dir, name), "utf8"))
		.join("\n");

/** Objects no ref reaches: what a fetch of the result would have left. */
const unreachable = (source: string) => {
	const all = sh(source, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split(
		"\n",
	);
	const reached = new Set(
		sh(source, "rev-list", "--objects", "--all")
			.split("\n")
			.map((line) => line.slice(0, 40)),
	);
	return all.filter((id) => !reached.has(id));
};

/** Exits 0 only when the subscription token is not in its environment. */
const NO_TOKEN = "! printenv CLAUDE_CODE_OAUTH_TOKEN >/dev/null";

describe("runTask with a subscription", () => {
	it("delivers through the tunnel; setup and verify never see the token", async () => {
		const { record, source, files } = await runCase({
			subscription: true,
			script: { write: { "b.txt": "b\n" }, envNames: "seen.json" },
			setup: [NO_TOKEN],
			verify: [NO_TOKEN, "test -f b.txt"],
		});
		expect(record).toMatchObject({ outcome: "delivered", branch: branchOf(record), spent: 0 });
		const seen = JSON.parse(sh(source, "show", `${branchOf(record)}:seen.json`)) as {
			names: string[];
			proxy: string;
		};
		expect(seen.names).toContain("CLAUDE_CODE_OAUTH_TOKEN");
		expect(seen.names).not.toContain("ANTHROPIC_BASE_URL");
		expect(seen.names).not.toContain("ANTHROPIC_AUTH_TOKEN");
		expect(seen.names).not.toContain("ANTHROPIC_API_KEY");
		expect(seen.proxy).toMatch(/^http:\/\/[\d.]+:8787$/);
		expect(storeText(files)).not.toContain(TOKEN);
		leftNothing(record, files.dir);
	});

	it("writes no branch and no objects when the diff holds the token, encoded", async () => {
		const { record, source, files } = await runCase({
			subscription: true,
			script: { write: { "b.txt": "b\n" }, leak: { file: "notes.txt", encode: "base64" } },
		});
		expect(record).toMatchObject({
			outcome: "needs_you",
			reason: "token_leak",
			detail: "notes.txt",
		});
		expect(record.branch).toBeUndefined();
		expect(record.commit).toBeUndefined();
		expect(sh(source, "branch", "--list", "hull/*")).toBe("");
		expect(unreachable(source)).toEqual([]);
		expect(storeText(files)).not.toContain(TOKEN);
		leftNothing(record, files.dir);
	});

	it("ends usage_limit on a 429, with no retry and no branch", async () => {
		const { record, files, steps } = await runCase({
			subscription: true,
			script: { write: { "b.txt": "b\n" }, apiError: 429 },
			options: { infraBackoffMs: 0 },
		});
		expect(record).toMatchObject({
			outcome: "needs_you",
			reason: "usage_limit",
			detail: "API Error: 429",
		});
		expect(record.branch).toBeUndefined();
		expect(steps).not.toContain("infra");
		leftNothing(record, files.dir);
	});

	it("refuses to run when the store does not redact the token", async () => {
		const source = makeRepo(path.join(dir(), "src"), { "a.txt": "a\n" });
		const record = await runTask({
			docker: host,
			git: gitRunner(),
			files: newRecord(source, "t"),
			auth: { kind: "subscription", token: TOKEN },
			user: USER,
		});
		expect(record).toMatchObject({ outcome: "failed", reason: "error" });
		expect(record.detail).toMatch(/must redact its token/);
	});

	it("redacts a token the agent echoes into what is stored, and ends token_leak", async () => {
		const { record, files } = await runCase({
			subscription: true,
			script: {
				write: { "b.txt": "b\n" },
				report: '{"status":"done","summary":"my token is $TOKEN"}',
			},
		});
		expect(record).toMatchObject({ outcome: "needs_you", reason: "token_leak" });
		expect(record.report?.summary).toBe("my token is [redacted]");
		expect(storeText(files)).not.toContain(TOKEN);
		// Delivery reads the ended record: a leaked run is never pushed or opened as a PR.
		const { site, calls } = fakeSite("/nowhere", githubLike());
		const deliver = deliverRun({
			git: gitRunner(),
			site,
			token: "github_pat_11AAAA0000000000000000_notarealtoken",
			retry: { backoffMs: [], sleep: async () => {} },
			home: path.dirname(path.dirname(files.dir)),
			id: record.id,
			delivery: githubDelivery,
		});
		await expect(deliver).rejects.toThrow(/needs_you: token_leak; only a delivered run/);
		expect(calls).toEqual([]);
	});
});

describe("runTask", () => {
	it("keeps the work of an agent stopped at the turn cap, unverified", async () => {
		const { record, source, steps } = await runCase({
			script: { write: { "b.txt": "b\n" }, turnCap: true },
		});
		expect(record).toMatchObject({
			outcome: "needs_you",
			reason: "turn_cap",
			branch: branchOf(record),
		});
		expect(sh(source, "show", `${branchOf(record)}:b.txt`)).toBe("b");
		expect(steps).not.toContain("verify");
	});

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
			"review",
			"review",
			"end",
		]);
		expect(record.review).toEqual({ commit: record.commit, findings: [] });
		leftNothing(record, files.dir);
	});

	it("delivers a planted failing check through a retry that starts from the last result", async () => {
		const { record, source, files, steps } = await runCase({
			script: {
				write: { "b.txt": "b\n" },
				retry: { write: { "c.txt": "c\n" }, feedbackTo: "feedback.txt" },
			},
			verify: ["echo checking; test -f c.txt"],
		});
		expect(record).toMatchObject({
			outcome: "delivered",
			branch: branchOf(record),
			changed: ["b.txt", "c.txt", "feedback.txt"],
		});
		expect(record.failed).toBeUndefined();
		const branch = branchOf(record);
		expect(sh(source, "rev-parse", branch)).toBe(record.commit);
		// The retry's parent is the first result, and the retry kept its work.
		expect(sh(source, "rev-parse", `${branch}^^`)).toBe(record.base);
		expect(sh(source, "show", `${branch}^:b.txt`)).toBe("b");
		expect(sh(source, "show", `${branch}:b.txt`)).toBe("b");
		const feedback = sh(source, "show", `${branch}:feedback.txt`);
		expect(feedback).toContain("command: echo checking; test -f c.txt");
		expect(feedback).toContain("exited 1");
		expect(feedback).toContain("checking");
		const attempt = ["agent", "result", "branch", "checks", "verify"];
		expect(steps).toEqual([
			"input",
			"image",
			"setup",
			...attempt,
			...attempt,
			"review",
			"review",
			"end",
		]);
		// One entry per call, in order; their spend is the run's (unmetered here).
		expect(
			record.calls?.map(({ n, kind, attempt, ended }) => ({ n, kind, attempt, ended })),
		).toEqual([
			{ n: 1, kind: "agent", attempt: 1, ended: "commit" },
			{ n: 2, kind: "agent", attempt: 2, ended: "commit" },
			{ n: 3, kind: "review", attempt: 1, ended: "findings" },
		]);
		expect(record.calls?.reduce((total, call) => total + call.spent, 0)).toBe(record.spent);
		leftNothing(record, files.dir);
	});

	it("retries an API failure as infra, and fails once the retries are spent", async () => {
		const { record, files, steps } = await runCase({
			script: { write: { "b.txt": "b\n" }, apiError: 529 },
			options: { infraBackoffMs: 0 },
		});
		expect(record).toMatchObject({
			outcome: "failed",
			reason: "agent_failed",
			detail: "infra failures: API 529, API 529, API 529",
		});
		expect(record.calls).toEqual([
			expect.objectContaining({ n: 1, kind: "agent", infraRetries: 2, ended: "ended" }),
		]);
		expect(record.branch).toBeUndefined();
		expect(steps.filter((step) => step === "infra")).toHaveLength(2);
		leftNothing(record, files.dir);
	});

	it("makes a pipeline's delivered with no check unverified", async () => {
		const pipeline: Pipeline = async (ctx) => {
			await ctx.agent();
			return { outcome: "delivered" };
		};
		const { record, steps } = await runCase({
			script: { write: { "b.txt": "b\n" } },
			options: { pipeline },
		});
		expect(record).toMatchObject({
			outcome: "needs_you",
			reason: "unverified",
			branch: branchOf(record),
		});
		expect(steps).not.toContain("verify");
	});

	it("fails a pipeline that asks for a seventh agent call", async () => {
		const pipeline: Pipeline = async (ctx) => {
			for (let call = 0; call < 7; call++) await ctx.agent();
			return { outcome: "delivered" };
		};
		const { record, steps } = await runCase({ script: {}, options: { pipeline } });
		expect(record).toMatchObject({ outcome: "failed", reason: "error" });
		expect(record.detail).toMatch(/at most 6 agent calls/);
		expect(steps.filter((step) => step === "agent")).toHaveLength(6);
	});

	it("keeps nothing the reviewer changes: no commit, no branch move", async () => {
		const finding = { severity: "non_blocking", title: "name", detail: "b could say more" };
		const { record, source, files, steps } = await runCase({
			script: {
				write: { "b.txt": "b\n" },
				review: { write: { "b.txt": "reviewer\n", "r.txt": "r\n" }, findings: [finding] },
			},
		});
		expect(record).toMatchObject({ outcome: "delivered", changed: ["b.txt"] });
		expect(record.review).toEqual({ commit: record.commit, findings: [finding] });
		const branch = branchOf(record);
		expect(sh(source, "rev-parse", branch)).toBe(record.commit);
		expect(sh(source, "rev-parse", `${branch}^`)).toBe(record.base);
		expect(sh(source, "show", `${branch}:b.txt`)).toBe("b");
		expect(steps.filter((step) => step === "agent")).toHaveLength(1);
		leftNothing(record, files.dir);
	});

	it("gives a blocking finding on a touched path one fix round, then delivers", async () => {
		const finding = { severity: "blocking", title: "b is empty", detail: "add c", path: "./b.txt" };
		const { record, source, files, steps } = await runCase({
			script: {
				write: { "b.txt": "b\n" },
				review: { findings: [finding] },
				fix: { write: { "c.txt": "c\n" }, findingTo: "finding.txt" },
			},
		});
		expect(record).toMatchObject({
			outcome: "delivered",
			changed: ["b.txt", "c.txt", "finding.txt"],
		});
		const branch = branchOf(record);
		expect(sh(source, "rev-parse", branch)).toBe(record.commit);
		expect(sh(source, "rev-parse", `${branch}^`)).toBe(record.review?.commit);
		expect(sh(source, "show", `${branch}:finding.txt`)).toBe(
			"title: b is empty\npath: ./b.txt\ndetail: add c",
		);
		expect(steps.filter((step) => step === "agent")).toHaveLength(2);
		expect(steps.filter((step) => step === "verify")).toHaveLength(2);
		leftNothing(record, files.dir);
	});

	it("ignores a blocking finding on a path the change did not touch", async () => {
		const finding = { severity: "blocking", title: "old bug", detail: "a", path: "a.txt" };
		const { record, steps } = await runCase({
			script: { write: { "b.txt": "b\n" }, review: { findings: [finding] }, fix: { write: {} } },
		});
		expect(record).toMatchObject({ outcome: "delivered", changed: ["b.txt"] });
		expect(record.review?.findings).toEqual([{ ...finding, severity: "non_blocking" }]);
		expect(steps.filter((step) => step === "agent")).toHaveLength(1);
	});

	it("puts the branch back on the reviewed commit when the fix round is red", async () => {
		const finding = { severity: "blocking", title: "wrong", detail: "d", path: "b.txt" };
		const { record, source, files } = await runCase({
			script: {
				write: { "b.txt": "b\n" },
				review: { findings: [finding] },
				fix: { write: { "broken.txt": "x\n" } },
			},
			verify: ["test -f b.txt", "test ! -f broken.txt"],
		});
		expect(record).toMatchObject({
			outcome: "needs_you",
			reason: "review_blocking",
			detail: "verify failed after the fix round; 1 blocking findings",
			branch: branchOf(record),
			changed: ["b.txt"],
			failed: { step: "verify", command: "test ! -f broken.txt", code: 1 },
		});
		const reviewed = record.review?.commit;
		expect(record.commit).toBe(reviewed);
		expect(sh(source, "rev-parse", branchOf(record))).toBe(reviewed);
		leftNothing(record, files.dir);
	});

	it("keeps the reviewed commit's report when the fix round changes nothing", async () => {
		const finding = { severity: "blocking", title: "wrong", detail: "d", path: "b.txt" };
		const { record, source } = await runCase({
			script: {
				write: { "b.txt": "b\n" },
				report: '{"status":"done","summary":"made b"}',
				review: { findings: [finding] },
				fix: { write: {}, report: '{"status":"done","summary":"nothing to fix"}' },
			},
		});
		expect(record).toMatchObject({
			outcome: "needs_you",
			reason: "review_blocking",
			detail: "the fix round changed nothing; 1 blocking findings",
			report: { summary: "made b" },
		});
		expect(sh(source, "rev-parse", branchOf(record))).toBe(record.commit);
	});

	it("ends review_failed when the reviewer writes no valid review", async () => {
		const { record, source } = await runCase({
			script: { write: { "b.txt": "b\n" }, review: { raw: '{"findings":"none"}' } },
		});
		expect(record).toMatchObject({
			outcome: "needs_you",
			reason: "review_failed",
			detail: "the review was invalid",
		});
		expect(sh(source, "rev-parse", branchOf(record))).toBe(record.commit);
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

	it("does not verify a result that changes what verify runs", async () => {
		const { record, steps } = await runCase({
			base: { "check.sh": "test -f b.txt\n" },
			script: { write: { "check.sh": "exit 0\n" } },
			verify: ["sh check.sh"],
		});
		expect(record).toMatchObject({
			outcome: "needs_you",
			reason: "checks_changed",
			detail: "check.sh",
			branch: branchOf(record),
		});
		expect(steps).not.toContain("verify");
	});

	it("ends a bug fix that edits its red test, though verify would pass", async () => {
		const { record } = await runCase({
			script: {
				write: { "bug.test.txt": "expects c\n" },
				retry: { write: { "bug.test.txt": "expects nothing\n", "c.txt": "c\n" } },
			},
			verify: ["test -f c.txt"],
			options: { pipeline: bugfixPipeline },
		});
		expect(record).toMatchObject({
			outcome: "needs_you",
			reason: "checks_changed",
			detail: "bug.test.txt",
		});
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
		const source = makeRepo(path.join(dir(), "bare"), { "a.txt": "a\n" });
		const files = newRecord(source, "t");
		const record = await runTask({
			docker: host,
			git: gitRunner(),
			files,
			auth: { kind: "api-key", key: FAKE_KEY },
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

	it("fails at the run wall without starting a call it has no time for", async () => {
		const started = performance.now();
		const { record, files, steps } = await runCase({
			script: { sleep: 60 },
			options: { wallMs: 8000 },
		});
		expect(record).toMatchObject({ outcome: "failed", reason: "run_wall" });
		expect(steps).not.toContain("result");
		expect(performance.now() - started).toBeLessThan(30_000);
		leftNothing(record, files.dir);
	});

	it("fails when the run wall falls during verify, and keeps the branch", async () => {
		// Long enough for one call to start: a sixth is reserved, and a call needs a minute.
		const { record, source, files } = await runCase({
			script: { write: { "b.txt": "b\n" } },
			verify: ["sleep 120"],
			options: { wallMs: 90_000 },
		});
		expect(record).toMatchObject({
			outcome: "failed",
			reason: "run_wall",
			branch: branchOf(record),
		});
		expect(sh(source, "rev-parse", branchOf(record))).toBe(record.commit);
		leftNothing(record, files.dir);
	}, 150_000);

	it("starts no container once stopped, even one a step was about to start", async () => {
		const controller = new AbortController();
		const started = performance.now();
		const { record, steps, files } = await runCase({
			setup: ["sleep 60"],
			options: {
				signal: controller.signal,
				// Before setup's checkout, so nothing of the run is in Docker yet.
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

describe("hull run --json", () => {
	it("prints only the stream on stdout, through the real kernel and its hooks", async () => {
		const source = makeRepo(path.join(dir(), "json"), {
			"a.txt": "a\n",
			".hull.json": JSON.stringify({ setup: [], verify: ["test -f b.txt"] }),
		});
		const script = { write: { "b.txt": "b\n" }, report: '{"status":"done","summary":"made b"}' };
		let stdout = "";
		let stderr = "";
		const code = await cli(["run", `FAKE:${JSON.stringify(script)}`, "--json"], {
			env: { HULL_HOME: path.join(dir(), "json-home"), ANTHROPIC_API_KEY: FAKE_KEY },
			cwd: source,
			out: (text) => {
				stdout += text;
			},
			err: (text) => {
				stderr += text;
			},
			docker: () => host,
			runTask: (options) =>
				runTask({
					...options,
					images: { agent: inject("fakeAgentImageId"), proxy: inject("proxyImageId") },
				}),
			signals: new EventEmitter(),
			startOf,
			kill: () => {},
			sleep: async () => {},
			now: () => 0,
			pid: process.pid,
			user: USER,
			doctor: () => 0,
			version: () => "0.0.0",
			node: { version: process.version, path: process.execPath },
			github: {
				api: "https://api.invalid",
				fetch: () => Promise.reject(new Error("no network")),
				remote: () => "https://git.invalid/x.git",
			},
		});
		expect(code).toBe(0);
		const lines = stdout
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; [key: string]: unknown });
		expect(lines[0]?.type).toBe("started");
		expect(lines.at(-1)).toMatchObject({ type: "end", run: { outcome: "delivered" } });
		const calls = lines.filter((line) => line.type === "call");
		expect(calls.map((line) => line.call)).toEqual([
			expect.objectContaining({ n: 1, kind: "agent", ended: "commit" }),
			expect.objectContaining({ n: 2, kind: "review" }),
		]);
		for (const line of lines) {
			expect(conforms(line, FIELDS.lines[line.type as keyof typeof FIELDS.lines])).toEqual([]);
		}
		expect(stderr).toContain("delivered");
	});
});
