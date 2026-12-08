// Costs a few cents: run by hand with `ANTHROPIC_API_KEY=… pnpm live`.
import { afterAll, expect, inject, it } from "vitest";
import { AGENT_TOOLS, claudeInvocation, streamReader } from "../../src/kernel/claude.ts";
import { createRunNetworks, stepAttachments } from "../../src/kernel/docker/peer.ts";
import { startProxy } from "../../src/kernel/model-proxy.ts";
import { agentSpec, host, newRun } from "../int/support/containers.ts";

const run = newRun();
afterAll(() => host.removeRun(run));

it("runs a two-turn task through the proxy, cached and metered as Claude Code counts it", async () => {
	const key = process.env.ANTHROPIC_API_KEY;
	if (!key) throw new Error("set ANTHROPIC_API_KEY: this test calls the API");
	const networks = await createRunNetworks(host, run);
	const proxy = await startProxy(host, {
		run,
		image: inject("proxyImageId"),
		networks,
		key,
		capUsd: 1,
		wallSeconds: 600,
	});
	const invocation = claudeInvocation({
		prompt: "Run `echo hull-live` with the Bash tool, then reply with exactly what it printed.",
		model: "claude-sonnet-5-5",
		tools: AGENT_TOOLS,
		access: { kind: "proxy", baseUrl: proxy.baseUrl, token: proxy.token },
	});
	const claude = await host.start(
		agentSpec(run, {
			command: invocation.command,
			env: invocation.env,
			home: { path: "/home/agent", sizeMb: 64 },
			workdir: "/home/agent",
			networks: stepAttachments(networks),
			limits: { memoryMb: 2048, cpus: 2, pids: 512, wallSeconds: 240 },
		}),
	);
	const reader = streamReader();
	claude.stdout.on("data", (chunk: Buffer) => reader.push(chunk));
	claude.stderr.resume();
	claude.stdin.end(invocation.stdin);
	await claude.exit;
	const report = reader.finish();
	const usage = await proxy.stop();

	expect(report).toMatchObject({ result: "ok" });
	expect(report.text).toContain("hull-live");
	expect(usage.length).toBeGreaterThanOrEqual(2);
	expect(usage.every((line) => !line.estimated)).toBe(true);
	// The second turn reads the first's prompt from the cache.
	expect(usage.slice(1).some((line) => (line.usage?.cacheRead ?? 0) > 0)).toBe(true);
	const proxyUsd = (usage.at(-1)?.spent ?? 0) / 1e6;
	const claudeUsd = report.costUsd ?? 0;
	console.log(JSON.stringify({ proxyUsd, claudeUsd, requests: usage.length }));
	expect(Math.abs(proxyUsd - claudeUsd)).toBeLessThanOrEqual(claudeUsd * 0.1);
});
