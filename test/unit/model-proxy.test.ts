import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import type { Container, Docker } from "../../src/kernel/docker/docker.ts";
import type { RunNetworks } from "../../src/kernel/docker/peer.ts";
import { type ContainerSpec, checkSpec } from "../../src/kernel/docker/spec.ts";
import { startProxy, startTunnel } from "../../src/kernel/model-proxy.ts";

const networks: RunNetworks = {
	sealed: { name: "net-s", kind: "sealed", subnet: "10.232.0.0/29" },
	egress: { name: "net-e", kind: "egress", subnet: "10.232.0.8/29" },
	peerIp: "10.232.0.2",
};
const options = { run: "r1", image: "sha256:img", networks, wallSeconds: 60 };

/** Says it is up, and runs nothing. */
function fakeDocker() {
	const specs: ContainerSpec[] = [];
	const docker = {
		async start(spec) {
			specs.push(checkSpec(spec));
			const stdout = new PassThrough();
			stdout.write('{"type":"up"}\n');
			return {
				id: "c",
				stdin: new PassThrough(),
				stdout,
				stderr: new PassThrough(),
				exit: new Promise(() => {}),
				kill: async () => {},
			} as Container;
		},
	} as Docker;
	return { docker, specs };
}

it("starts both peers at the peer's address, and gives the tunnel less memory", async () => {
	const { docker, specs } = fakeDocker();
	await startProxy(docker, { ...options, key: "sk-ant-x", capUsd: 1 });
	await startTunnel(docker, options);
	for (const spec of specs) {
		expect(spec.role).toBe("peer");
		expect(spec.networks).toEqual([
			{ network: networks.sealed, ip: "10.232.0.2" },
			{ network: networks.egress },
		]);
	}
	expect(specs.map((spec) => spec.limits.memoryMb)).toEqual([1024, 512]);
});
