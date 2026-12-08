import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createRunNetworks, PEER_PORT, type RunNetworks } from "../../src/kernel/docker/peer.ts";
import type { RunId } from "../../src/kernel/docker/spec.ts";
import { API_TARGET, type RunTunnel, startTunnel } from "../../src/kernel/model-proxy.ts";
import { host, newRun, type Probed, runScript, type Target } from "./support/containers.ts";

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
