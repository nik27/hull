import { randomInt, randomUUID } from "node:crypto";
import { runLabels } from "./args.ts";
import { DockerError, type DockerRunner } from "./cli.ts";
import type { Network, NetworkKind, RunId } from "./spec.ts";

/** /29 subnets in 10.232.0.0/16. */
const SUBNETS = 2 ** 13;
const MAX_TRIES = 200;

const OPTIONS: Record<NetworkKind, readonly string[]> = {
	// Without it, the host still answers on the bridge's own address.
	sealed: ["--internal", "-o", "com.docker.network.bridge.gateway_mode_ipv4=isolated"],
	egress: ["-o", "com.docker.network.bridge.enable_icc=false"],
};

export function subnetAt(index: number): string {
	const address = (index % SUBNETS) * 8;
	return `10.232.${address >> 8}.${address & 255}/29`;
}

/** The last octet never overflows in a /29. */
export function addressIn(subnet: string, offset: number): string {
	const [a, b, c, d] = (subnet.split("/")[0] ?? "").split(".");
	if (!subnet.endsWith("/29") || offset < 1 || offset > 6) {
		throw new RangeError(`no address ${offset} in ${subnet}`);
	}
	return `${a}.${b}.${c}.${Number(d) + offset}`;
}

/** The peer (proxy or stand-in) on the sealed network. */
export const PEER_OFFSET = 2;

/**
 * Where Docker takes addresses nobody asked for: the upper half, 4 to 6. The peer's is outside, so
 * no step can hold it, whatever starts first.
 */
const stepRange = (subnet: string): string => `${addressIn(subnet, 4)}/30`;

export function networkArgs(
	run: RunId,
	kind: NetworkKind,
	name: string,
	subnet: string,
	owner: string,
): string[] {
	return [
		"network",
		"create",
		"--driver=bridge",
		"--ipv6=false",
		...OPTIONS[kind],
		"--subnet",
		subnet,
		...(kind === "sealed" ? ["--ip-range", stepRange(subnet)] : []),
		...runLabels(run, owner),
		name,
	];
}

/** Tries /29s in turn from a random start. */
export async function createNetwork(
	docker: DockerRunner,
	run: RunId,
	kind: NetworkKind,
	owner: string,
	start: number = randomInt(SUBNETS),
): Promise<Network> {
	const name = `hull-${randomUUID()}`;
	for (let i = 0; i < MAX_TRIES; i++) {
		const subnet = subnetAt(start + i);
		const args = networkArgs(run, kind, name, subnet, owner);
		const result = await docker(args);
		if (result.code === 0) return { name, kind, subnet };
		if (!/pool overlaps/i.test(result.stderr)) throw new DockerError(args, result);
	}
	throw new Error(`no free subnet in ${MAX_TRIES} tries`);
}
