import { describe, expect, it } from "vitest";
import { checkDelivery, deliverRun, NotDeliverable } from "../../src/kernel/deliver.ts";
import { gitRunner } from "../../src/kernel/git.ts";
import { secretMatcher } from "../../src/kernel/leak.ts";
import { readRecord } from "../../src/kernel/store.ts";
import { githubDelivery, pullRequestText } from "../../src/modules/github.ts";
import { deliveries } from "../../src/modules/index.ts";
import { deliveredRun, fakeSite, githubLike, PR, RUN } from "./support/github.ts";
import { record } from "./support/record.ts";
import { sh, tempDir, writeFiles } from "./support/repo.ts";

const dir = tempDir("hull-deliver-");
const TOKEN = "github_pat_11AAAA0000000000000000_notarealtoken";
const SUBSCRIPTION = "sk-ant-oat01-fake-subscription-token-for-hull-tests";
const noWait = { backoffMs: [1, 2], sleep: async () => {} };
const NOW = () => new Date("2026-12-08T11:00:00.000Z");

function deliver(bare: string, home: string, answer = githubLike()) {
	const { site, calls } = fakeSite(bare, answer);
	const options = { git: gitRunner(), site, token: TOKEN, retry: noWait, home, id: RUN };
	return {
		calls,
		run: (more = {}) => deliverRun({ ...options, delivery: githubDelivery, now: NOW, ...more }),
	};
}

describe("deliverRun", () => {
	it("pushes the run's commit to hull/<id>, opens a draft PR and records it; again changes nothing", async () => {
		const { bare, home, commit } = deliveredRun(dir());
		const { run, calls } = deliver(bare, home);
		const first = await run();
		expect(sh(bare, "rev-parse", `refs/heads/hull/${RUN}`)).toBe(commit);
		const delivery = {
			to: "github",
			at: NOW().toISOString(),
			base: "main",
			url: PR.html_url,
			number: 7,
			draft: true,
		};
		expect(first.delivery).toEqual(delivery);
		expect(readRecord(home, RUN)).toMatchObject({ outcome: "delivered", delivery });
		expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
		const again = await run();
		expect(again.delivery).toEqual(delivery);
		expect(sh(bare, "for-each-ref", "--format=%(refname) %(objectname)")).toContain(
			`refs/heads/hull/${RUN} ${commit}`,
		);
	});

	it("keeps the PR it opened when a later try fails", async () => {
		const { bare, home } = deliveredRun(dir());
		await deliver(bare, home).run();
		const failing = deliver(bare, home, () => [503, undefined]);
		const again = await failing.run({ base: "gone" });
		expect(again.delivery).toMatchObject({
			url: PR.html_url,
			number: 7,
			draft: true,
			base: "gone",
		});
		expect(again.delivery?.error).toMatch(/has no branch gone/);
		const fixed = await deliver(bare, home).run({ base: "main" });
		expect(fixed.delivery?.error).toBeUndefined();
	});

	it("takes only a delivered run whose branch is where the run left it", async () => {
		const { bare, home } = deliveredRun(dir(), {
			outcome: "needs_you",
			reason: "token_leak",
		});
		const { run, calls } = deliver(bare, home);
		await expect(run()).rejects.toThrow(/needs_you: token_leak; only a delivered run/);
		expect(calls).toEqual([]);
		expect(sh(bare, "for-each-ref", "refs/heads/hull")).toBe("");
		expect(readRecord(home, RUN)?.delivery).toBeUndefined();
	});

	it("refuses a branch moved since the run, and a delivery with no pull request", async () => {
		const { source, bare, home } = deliveredRun(dir());
		const { run, calls } = deliver(bare, home);
		await expect(run({ delivery: deliveries.branch })).rejects.toThrow(/opens no pull request/);
		sh(source, "branch", "--force", `hull/${RUN}`, "main");
		await expect(run()).rejects.toThrow(NotDeliverable);
		expect(calls).toEqual([]);
	});

	it("pushes nothing when the PR's text holds a token, and records why", async () => {
		const leaked = `see ${Buffer.from(SUBSCRIPTION).toString("base64")}`;
		const report = { status: "done" as const, summary: leaked, assumptions: [] };
		const { bare, home } = deliveredRun(dir(), { report });
		const { run, calls } = deliver(bare, home);
		const ended = await run({ secrets: [secretMatcher(SUBSCRIPTION)] });
		expect(ended).toMatchObject({
			outcome: "delivered",
			delivery: { error: expect.stringMatching(/holds a token/) },
		});
		expect(calls).toEqual([]);
		expect(sh(bare, "for-each-ref", "refs/heads/hull")).toBe("");
	});

	it("records a failure without undoing the run, and pushes nothing when the base is not at GitHub", async () => {
		const { bare, home } = deliveredRun(dir());
		const other = sh(bare, "commit-tree", "-m", "other", "main^{tree}");
		sh(bare, "update-ref", "refs/heads/main", other);
		const { run } = deliver(bare, home);
		const ended = await run();
		expect(ended.outcome).toBe("delivered");
		expect(ended.delivery?.error).toMatch(/is not on main at GitHub/);
		expect(sh(bare, "for-each-ref", "refs/heads/hull")).toBe("");
	});
});

describe("checkDelivery", () => {
	it("refuses a repository whose origin is not on github.com", async () => {
		const { source, bare } = deliveredRun(dir());
		const { site } = fakeSite(bare, githubLike());
		const access = { git: gitRunner(), site, token: TOKEN, retry: noWait };
		await expect(checkDelivery(access, { repo: source, ref: "HEAD" })).resolves.toMatchObject({
			base: "main",
		});
		sh(source, "remote", "set-url", "origin", "https://gitlab.com/o/r.git");
		await expect(checkDelivery(access, { repo: source, ref: "HEAD" })).rejects.toThrow(
			/not a github.com/,
		);
		sh(source, "remote", "remove", "origin");
		await expect(checkDelivery(access, { repo: source, ref: "HEAD" })).rejects.toThrow(/no origin/);
	});

	it("refuses a run from a commit GitHub does not have", async () => {
		const { source, bare } = deliveredRun(dir());
		writeFiles(source, { "local.txt": "x\n" });
		sh(source, "add", "local.txt");
		sh(source, "commit", "--quiet", "-m", "unpushed");
		const { site } = fakeSite(bare, githubLike());
		const access = { git: gitRunner(), site, token: TOKEN, retry: noWait };
		await expect(checkDelivery(access, { repo: source, ref: "HEAD" })).rejects.toThrow(
			/push it first/,
		);
	});
});

describe("pullRequestText", () => {
	it("fences the agent's text so nothing in it renders or closes the fence", () => {
		const text = pullRequestText(
			record({
				id: RUN,
				task: "fix @alice's bug\nmore",
				commit: "f".repeat(40),
				report: {
					status: "done",
					summary: "done ```\n@team ![x](https://e/x.png)",
					assumptions: ["a"],
				},
				changed: ["b.txt"],
				review: {
					commit: "e".repeat(40),
					findings: [{ severity: "blocking", title: "t", detail: "d", path: "b.txt", line: 2 }],
				},
			}),
		);
		expect(text.title).toBe("hull: fix @alice's bug");
		expect(text.body).toContain("````text\ndone ```\n@team ![x](https://e/x.png)\n````");
		expect(text.body).toContain("### Review: 1 findings, 1 blocking, before the fix round");
		// Every line with agent text is inside a fence.
		const outside = text.body.split(/^`{3,}text\n[\s\S]*?\n`{3,}$/m).join("");
		expect(outside).not.toMatch(/@|!\[/);
	});
});
