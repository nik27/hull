import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import { type AgentRun, runAgent } from "../../src/kernel/agent.ts";
import { brief } from "../../src/kernel/brief.ts";
import { setup } from "../../src/kernel/checks.ts";
import { gitRunner } from "../../src/kernel/git.ts";
import { BUILT_IN_REFUSED } from "../../src/kernel/refused.ts";
import { changedPaths, makeResult } from "../../src/kernel/result.ts";
import { removeTree, type Snapshot } from "../../src/kernel/snapshot.ts";
import { type Input, takeInput } from "../../src/kernel/workspace.ts";
import { makeRepo } from "../unit/support/repo.ts";
import { FAKE_KEY, host, newRun, startPeer, USER } from "./support/containers.ts";

const git = gitRunner();
let run = newRun();
let dir: string;
let input: Input;
let snapshot: Snapshot;
let peer: Awaited<ReturnType<typeof startPeer>>;
const runs: AgentRun[] = [];

beforeEach(async () => {
	dir = mkdtempSync(path.join(tmpdir(), "hull-agent-"));
	const source = makeRepo(path.join(dir, "src"), {
		"a.txt": "a\n",
		".gitignore": "node_modules/\n",
	});
	input = await takeInput(git, { source, ref: "HEAD", hostGit: path.join(dir, "host.git") });
	mkdirSync(path.join(dir, "run"));
	const done = await setup({
		docker: host,
		git,
		run,
		image: inject("agentImageId"),
		input,
		user: USER,
		commands: ["mkdir node_modules && echo original > node_modules/m"],
		root: path.join(dir, "run"),
	});
	if (done.result !== "passed") throw new Error(JSON.stringify(done));
	snapshot = done.snapshot;
	peer = await startPeer(run);
});
afterEach(async () => {
	await host.removeRun(run);
	run = newRun();
	for (const one of runs.splice(0)) removeTree(one.dir);
	removeTree(dir);
});

/** Runs the fake agent with a script, as the task. */
async function agent(script: object, wallSeconds?: number) {
	const prompt = brief({
		task: `FAKE:${JSON.stringify(script)}`,
		instructions: [],
		refused: [],
		builtIn: BUILT_IN_REFUSED,
	});
	const ran = await runAgent({
		docker: host,
		git,
		run,
		image: inject("fakeAgentImageId"),
		input,
		snapshot,
		networks: peer,
		proxy: peer.proxy,
		user: USER,
		prompt,
		model: "claude-sonnet-5-5",
		root: path.join(dir, "run"),
		...(wallSeconds !== undefined && { wallSeconds }),
	});
	runs.push(ran);
	return { ran, prompt };
}

describe("runAgent", () => {
	it("runs sealed, with the run token and no key, on its own copy of the snapshot", async () => {
		const { ran, prompt } = await agent({
			probe: true,
			write: { "src/new.ts": "export {};\n", "node_modules/m": "changed by the agent\n" },
			report: JSON.stringify({ status: "partial", summary: "half of it" }),
		});
		expect(ran.exit).toEqual({ code: 0, timedOut: false });
		expect(ran.stream).toMatchObject({ result: "ok", text: "fake done" });
		expect(ran.report).toEqual({ status: "partial", summary: "half of it", assumptions: [] });

		const seen = JSON.parse(readFileSync(path.join(ran.dir, "out/seen.json"), "utf8"));
		expect(seen.argv).toEqual(expect.arrayContaining(["--permission-mode", "bypassPermissions"]));
		expect(seen.prompt).toBe(prompt);
		expect(seen.cwd).toBe("/workspace");
		expect(seen.env.HOME).toBe("/home/agent");
		expect(seen.env.ANTHROPIC_AUTH_TOKEN).toBe(peer.proxy.token);
		expect(seen.env.ANTHROPIC_BASE_URL).toBe(peer.proxy.baseUrl);
		expect(Object.keys(seen.env).filter((name) => /API_KEY/.test(name))).toEqual([]);
		expect(JSON.stringify(seen.env)).not.toContain(FAKE_KEY);
		expect(seen.hello).toBe(200);
		expect(seen.internet).toBe(false);

		const result = await makeResult(git, {
			input,
			snapshot,
			work: ran.work,
			title: "t",
			at: new Date(),
		});
		if (result.kind !== "made") throw new Error();
		expect(await changedPaths(git, input, result.commit)).toEqual(["src/new.ts"]);
		expect(readFileSync(path.join(snapshot.work, "node_modules/m"), "utf8")).toBe("original\n");
	});

	it("reads no report as done", async () => {
		const { ran } = await agent({});
		expect(ran.report).toEqual({ status: "done", summary: "", assumptions: [] });
	});

	it("ends at its wall cap", async () => {
		const { ran } = await agent({ sleep: 60 }, 2);
		expect(ran.exit.timedOut).toBe(true);
		expect(ran.stream.result).toBe("missing");
	});
});
