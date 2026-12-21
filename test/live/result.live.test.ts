// Costs a few cents: run by hand with `ANTHROPIC_API_KEY=… pnpm live`.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, inject, it } from "vitest";
import { runAgent } from "../../src/kernel/agent.ts";
import { writeBranch } from "../../src/kernel/branch.ts";
import { brief, repoInstructions } from "../../src/kernel/brief.ts";
import { setup, verify } from "../../src/kernel/checks.ts";
import { readConfig } from "../../src/kernel/config.ts";
import { dependencyChange } from "../../src/kernel/deps.ts";
import { createRunNetworks } from "../../src/kernel/docker/peer.ts";
import { gitRunner } from "../../src/kernel/git.ts";
import { startProxy } from "../../src/kernel/model-proxy.ts";
import { BUILT_IN_REFUSED, refusedPath } from "../../src/kernel/refused.ts";
import { changedPaths, makeResult } from "../../src/kernel/result.ts";
import { removeTree } from "../../src/kernel/snapshot.ts";
import { takeInput } from "../../src/kernel/workspace.ts";
import { host, newRun, USER } from "../int/support/containers.ts";
import { makeRepo, sh } from "../unit/support/repo.ts";

const run = newRun();
const dir = mkdtempSync(path.join(tmpdir(), "hull-live-"));
afterAll(async () => {
	await host.removeRun(run);
	removeTree(dir);
});

it("takes a small task on a Node repo to a verified hull/<id> branch", async () => {
	const key = process.env.ANTHROPIC_API_KEY;
	if (!key) throw new Error("set ANTHROPIC_API_KEY: this test calls the API");
	const git = gitRunner();
	const source = makeRepo(path.join(dir, "src"), {
		".hull.json": JSON.stringify({ verify: ["node --test"] }),
		"package.json": JSON.stringify({
			name: "tiny",
			type: "module",
			scripts: { test: "node --test" },
		}),
		"math.js": "export const add = (a, b) => a + b;\n",
		"math.test.js":
			'import assert from "node:assert";\nimport { test } from "node:test";\nimport { add } from "./math.js";\n\ntest("add", () => assert.equal(add(1, 2), 3));\n',
		"CLAUDE.md": "Keep functions as one-line arrow functions.\n",
	});
	const input = await takeInput(git, { source, ref: "HEAD", hostGit: path.join(dir, "host.git") });
	const config = await readConfig(git, input);
	const root = path.join(dir, "run");
	mkdirSync(root);
	const image = inject("agentImageId");
	const base = { docker: host, git, run, image, input, user: USER, root };
	const done = await setup({ ...base, commands: config.setup });
	if (done.result !== "passed") throw new Error(JSON.stringify(done));

	const networks = await createRunNetworks(host, run);
	const proxy = await startProxy(host, {
		run,
		image: inject("proxyImageId"),
		networks,
		key,
		capUsd: 1,
		wallSeconds: 900,
	});
	const prompt = brief({
		task: "Add `double(n)` to math.js, returning n * 2, and a test for it in math.test.js.",
		instructions: await repoInstructions(git, input),
		refused: config.refused,
		builtIn: BUILT_IN_REFUSED,
	});
	const ran = await runAgent({
		...base,
		snapshot: done.snapshot,
		networks,
		access: { kind: "proxy", baseUrl: proxy.baseUrl, token: proxy.token },
		prompt,
		model: "claude-sonnet-5-5",
		wallSeconds: 600,
	});
	const usage = await proxy.stop();
	const spentUsd = (usage.at(-1)?.spent ?? 0) / 1e6;
	console.log(JSON.stringify({ spentUsd, stream: ran.stream, report: ran.report }));
	expect(ran.stream.result).toBe("ok");
	expect(ran.report.status).toBe("done");
	expect(spentUsd).toBeLessThan(0.5);

	const result = await makeResult(git, {
		input,
		snapshot: done.snapshot,
		work: ran.work,
		title: "add double",
		at: new Date(),
	});
	if (result.kind !== "made") throw new Error("no change");
	const changed = await changedPaths(git, input, result.commit);
	expect(changed.sort()).toEqual(["math.js", "math.test.js"]);
	expect(await refusedPath(git, input, result.commit, changed, config.refused)).toBeUndefined();
	expect(await dependencyChange(git, input, result.commit, changed)).toBeUndefined();

	const checked = await verify({
		...base,
		snapshot: done.snapshot,
		commit: result.commit,
		commands: [...config.verify, "grep -q double math.test.js"],
	});
	expect(checked).toEqual({ result: "passed" });

	const ref = await writeBranch(git, { source, input, run, commit: result.commit });
	expect(sh(source, "rev-parse", ref)).toBe(result.commit);
	expect(sh(source, "show", `${ref}:math.js`)).toContain("double");
}, 900_000);
