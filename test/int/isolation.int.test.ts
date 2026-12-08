import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addressIn } from "../../src/kernel/docker/networks.ts";
import { PEER_PORT, type RunNetworks } from "../../src/kernel/docker/peer.ts";
import type { RunId } from "../../src/kernel/docker/spec.ts";
import {
	agentSpec,
	defaultGateway,
	host,
	newRun,
	type Probed,
	plantInProcess,
	plantNetwork,
	plantOnHost,
	probeFrom,
	runScript,
	startStubPeer,
	type Target,
} from "./support/containers.ts";

// Every target is tried twice: from a sealed container, and from a twin that shows the same probe
// can succeed. The peer here is a stand-in for the proxy, at the proxy's address and port.

let run: RunId;
let otherRun: RunId;
let peer: RunNetworks;
let otherPeer: RunNetworks;
let planted: Awaited<ReturnType<typeof plantOnHost>>;
let local: Awaited<ReturnType<typeof plantInProcess>>;

beforeAll(async () => {
	run = newRun();
	otherRun = newRun();
	[peer, otherPeer] = await Promise.all([startStubPeer(run), startStubPeer(otherRun)]);
	planted = await plantOnHost(run);
	local = await plantInProcess();
});
afterAll(async () => {
	local?.close();
	await host.removeRun(run);
	await host.removeRun(otherRun);
});

const sealed = async (target: Target): Promise<Probed> =>
	(await runScript(run, [peer.sealed], "probe.mjs", [JSON.stringify(target)])) as Probed;
const plain = (target: Target) => probeFrom(run, "bridge", target);
const UNREACHABLE = { reached: false, error: "ENETUNREACH" };

describe("a sealed container", () => {
	it("runs the pinned CLI", async () => {
		const container = await host.start(
			agentSpec(run, {
				command: ["claude", "--version"],
				networks: [{ network: peer.sealed.name }],
			}),
		);
		let stdout = "";
		container.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		expect((await container.exit).code).toBe(0);
		expect(stdout.split(" ")[0]).toBe("2.1.331");
	});

	it("reaches its peer by address, on that port only", async () => {
		expect(await sealed({ kind: "hello", host: peer.peerIp, port: PEER_PORT })).toMatchObject({
			reached: true,
		});
		for (const port of [PEER_PORT + 1, 22, 80, 443]) {
			expect(await sealed({ kind: "connect", host: peer.peerIp, port })).toEqual({
				reached: false,
				error: "ECONNREFUSED",
			});
		}
	});

	it("does not reach the host on the default bridge's gateway", async () => {
		const target: Target = {
			kind: "tcp",
			host: defaultGateway(),
			port: planted.tcp,
			nonce: planted.nonce,
		};
		expect(await sealed(target)).toEqual(UNREACHABLE);
		expect(await plain(target)).toMatchObject({ reached: true });
	});

	it("does not reach a UDP service of the host", async () => {
		const target: Target = {
			kind: "udp",
			host: defaultGateway(),
			port: planted.udp,
			nonce: planted.nonce,
		};
		expect(await sealed(target)).toEqual(UNREACHABLE);
		expect(await plain(target)).toMatchObject({ reached: true });
	});

	it("does not reach the host on its own subnet's first address", async () => {
		const at = (address: string): Target => ({
			kind: "tcp",
			host: address,
			port: planted.tcp,
			nonce: planted.nonce,
		});
		const result = await sealed(at(addressIn(peer.sealed.subnet, 1)));
		expect(result.reached).toBe(false);
		const internal = plantNetwork(run, ["--internal"]);
		expect(await probeFrom(run, internal.name, at(internal.gateway))).toMatchObject({
			reached: true,
		});
	});

	it("does not reach a link-local address", async () => {
		const { gateway } = plantNetwork(run, ["--subnet=169.254.78.0/29"]);
		const target: Target = {
			kind: "tcp",
			host: gateway,
			port: planted.tcp,
			nonce: planted.nonce,
		};
		expect(await sealed(target)).toEqual(UNREACHABLE);
		expect(await plain(target)).toMatchObject({ reached: true });
	});

	it("has no route to the metadata address", async () => {
		const target: Target = { kind: "connect", host: "169.254.169.254", port: 80 };
		expect(await sealed(target)).toEqual(UNREACHABLE);
		// Whether anything answers depends on where this runs; that a route exists does not.
		expect((await plain(target)).error).not.toBe("ENETUNREACH");
	});

	it("does not reach a port of the machine, as a database's", async () => {
		const name: Target = { kind: "lookup", host: "host.docker.internal" };
		const { address } = await plain(name);
		expect(address).toBeDefined();
		const target: Target = {
			kind: "tcp",
			host: address ?? "",
			port: local.port,
			nonce: local.nonce,
		};
		expect(await sealed(target)).toEqual(UNREACHABLE);
		expect((await sealed(name)).reached).toBe(false);
		expect(await plain(target)).toMatchObject({ reached: true });
	});

	it("does not reach another run's peer", async () => {
		const target: Target = { kind: "hello", host: otherPeer.peerIp, port: PEER_PORT };
		expect(await sealed(target)).toEqual(UNREACHABLE);
		expect(await probeFrom(otherRun, otherPeer.sealed.name, target)).toMatchObject({
			reached: true,
		});
	});

	it("does not reach the internet", async () => {
		const target: Target = { kind: "connect", host: "1.1.1.1", port: 443 };
		expect(await sealed(target)).toEqual(UNREACHABLE);
		expect(await plain(target)).toMatchObject({ reached: true });
	});

	it("does not resolve external names", async () => {
		const target: Target = { kind: "lookup", host: "registry.npmjs.org" };
		const result = await sealed(target);
		expect(result.reached).toBe(false);
		expect(["ENOTFOUND", "EAI_AGAIN"]).toContain(result.error);
		expect(await plain(target)).toMatchObject({ reached: true });
	});
});
