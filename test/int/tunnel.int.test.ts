import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
	createRunNetworks,
	PEER_PORT,
	type RunNetworks,
	stepAttachments,
} from "../../src/kernel/docker/peer.ts";
import type { RunId } from "../../src/kernel/docker/spec.ts";
import { API_TARGET, type RunTunnel, startTunnel } from "../../src/kernel/model-proxy.ts";
import {
	agentSpec,
	collect,
	host,
	newRun,
	type Probed,
	runScript,
	type Target,
} from "./support/containers.ts";

// Subscription mode's peer. What it lets through is recorded here, the accepted gap included: the
// allowed target is the whole API, whatever the agent sends inside TLS.

let run: RunId;
let networks: RunNetworks;
let tunnel: RunTunnel;

beforeAll(async () => {
	run = newRun();
	networks = await createRunNetworks(host, run);
	tunnel = await startTunnel(host, {
		run,
		image: inject("proxyImageId"),
		networks,
		wallSeconds: 600,
	});
});
afterAll(async () => {
	await host.removeRun(run);
});

const sealed = async (target: Target): Promise<Probed> =>
	(await runScript(run, [networks.sealed], "probe.mjs", [JSON.stringify(target)])) as Probed;
const through = (request: string, servername?: string) =>
	sealed({
		kind: "tunnel",
		host: networks.peerIp,
		port: PEER_PORT,
		request,
		...(servername !== undefined && { servername }),
	});
const connect = (target: string) => `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`;

describe("the subscription tunnel, from a sealed container", () => {
	it("opens to the API, end to end: TLS verifies the API's own certificate (the accepted gap)", async () => {
		expect(await through(connect(API_TARGET), "api.anthropic.com")).toEqual({
			reached: true,
			error: null,
		});
	});

	it.each([
		["another host", connect("example.com:443")],
		["another port of the API", connect("api.anthropic.com:80")],
		["an address literal", connect("1.1.1.1:443")],
		["a name that only starts like the API", connect("api.anthropic.com.example.com:443")],
		[
			"a plain request",
			"GET http://api.anthropic.com/ HTTP/1.1\r\nHost: api.anthropic.com\r\n\r\n",
		],
	])("refuses %s", async (_, request) => {
		expect(await through(request)).toEqual({ reached: false, error: "HTTP 403" });
	});

	it("says what it was asked for", () => {
		const connects = tunnel.connects();
		expect(connects.filter((line) => line.allowed).map((line) => line.target)).toEqual([
			API_TARGET,
		]);
		expect(connects.filter((line) => !line.allowed).length).toBeGreaterThanOrEqual(5);
	});

	it("is still the only way out: no internet, no DNS, no other port of the peer", async () => {
		expect(await sealed({ kind: "connect", host: "1.1.1.1", port: 443 })).toMatchObject({
			reached: false,
		});
		expect(await sealed({ kind: "lookup", host: "api.anthropic.com" })).toMatchObject({
			reached: false,
		});
		expect(await sealed({ kind: "connect", host: networks.peerIp, port: PEER_PORT + 1 })).toEqual({
			reached: false,
			error: "ECONNREFUSED",
		});
	});
});

it("finds its address free when steps were on the sealed network first", async () => {
	const early = newRun();
	try {
		const nets = await createRunNetworks(host, early);
		const script =
			"console.log(os.networkInterfaces().eth0[0].address); setTimeout(() => {}, 60000)";
		// Docker's first free address is the gateway's, which a sealed network leaves free; the
		// second would be the peer's.
		for (let i = 0; i < 2; i++) {
			const step = await host.start(
				agentSpec(early, { command: ["node", "-e", script], networks: stepAttachments(nets) }),
			);
			const address = collect(step.stdout);
			await expect.poll(address, { timeout: 20_000 }).toMatch(/\n$/);
			expect(address().trim()).not.toBe(nets.peerIp);
		}
		const peer = await startTunnel(host, {
			run: early,
			image: inject("proxyImageId"),
			networks: nets,
			wallSeconds: 60,
		});
		expect(peer.died()).toBe(false);
	} finally {
		await host.removeRun(early);
	}
});
