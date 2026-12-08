import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { AGENT_TOOLS, claudeInvocation, streamReader } from "../../src/kernel/claude.ts";
import { stepAttachments } from "../../src/kernel/docker/peer.ts";
import type { RunId } from "../../src/kernel/docker/spec.ts";
import { agentSpec, FAKE_KEY, host, newRun, out, startPeer } from "./support/containers.ts";

let run: RunId;
let peer: Awaited<ReturnType<typeof startPeer>>;

beforeAll(async () => {
	run = newRun();
	peer = await startPeer(run);
});
afterAll(async () => {
	await host.removeRun(run);
});

/** The run's proxy container, by its role label. */
const proxyContainer = () =>
	out(["ps", "--quiet", "--filter", `label=hull.run=${run}`, "--filter", "label=hull.role=peer"]);

describe("the model proxy", () => {
	it("is the pinned Node and its own files, as nobody", () => {
		const image = inject("proxyImageId");
		expect(out(["image", "inspect", "--format", "{{.Config.User}}", image])).toBe("65534:65534");
		const files = out(["run", "--rm", "--entrypoint", "ls", image, "/opt/hull/proxy"]).split("\n");
		expect(files.sort()).toEqual([
			"guard.ts",
			"main.ts",
			"meter.ts",
			"prices.ts",
			"scan.ts",
			"server.ts",
		]);
	});

	it("holds the key where neither docker nor the container's environment shows it", () => {
		const id = proxyContainer();
		expect(id).not.toBe("");
		expect(out(["inspect", id])).not.toContain(FAKE_KEY);
		const environ = out([
			"exec",
			id,
			"sh",
			"-c",
			"cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n'",
		]);
		expect(environ).not.toBe("");
		expect(environ).not.toContain(FAKE_KEY);
	});

	it("takes Claude Code's calls to the API with the key, and charges nothing for a refusal", async () => {
		const invocation = claudeInvocation({
			prompt: "Say ok",
			model: "claude-sonnet-5-5",
			tools: AGENT_TOOLS,
			baseUrl: peer.proxy.baseUrl,
			token: peer.proxy.token,
		});
		const spec = agentSpec(run, {
			command: invocation.command,
			env: invocation.env,
			home: { path: "/home/agent", sizeMb: 64 },
			workdir: "/home/agent",
			networks: stepAttachments(peer),
			limits: { memoryMb: 1024, cpus: 1, pids: 256, wallSeconds: 120 },
		});
		expect(JSON.stringify(spec)).not.toContain(FAKE_KEY);
		const claude = await host.start(spec);
		const reader = streamReader();
		claude.stdout.on("data", (chunk: Buffer) => reader.push(chunk));
		claude.stderr.resume();
		claude.stdin.end(invocation.stdin);
		await claude.exit;
		const report = reader.finish();
		// Anthropic's own answer to a key that is no key: the call went through, key swapped in.
		// Anthropic's own 401: the call reached the API with the key in place of the run token.
		expect(report).toMatchObject({ result: "error", apiStatus: 401 });
		expect(peer.proxy.statuses()).toEqual([401]);
		expect(peer.proxy.usage()).toEqual([]);
	});
});
