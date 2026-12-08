import type { Docker } from "./docker.ts";
import { addressIn, PEER_OFFSET } from "./networks.ts";
import type { Attachment, Network, RunId } from "./spec.ts";

/** The port a run's peer (the proxy) listens on, on its sealed address only. */
export const PEER_PORT = 8787;

/**
 * A run's networks. Step containers join `sealed` only, where the peer is the one other address.
 * The peer also joins `egress`, which reaches the internet but no other container on it.
 */
export interface RunNetworks {
	readonly sealed: Network;
	readonly egress: Network;
	/** The peer's fixed address on `sealed`. */
	readonly peerIp: string;
}

export async function createRunNetworks(docker: Docker, run: RunId): Promise<RunNetworks> {
	const sealed = await docker.createNetwork(run, "sealed");
	const egress = await docker.createNetwork(run, "egress");
	return { sealed, egress, peerIp: addressIn(sealed.subnet, PEER_OFFSET) };
}

/** Where the peer is attached: its fixed address on the sealed network, and egress. */
export function peerAttachments({ sealed, egress, peerIp }: RunNetworks): Attachment[] {
	return [{ network: sealed.name, ip: peerIp }, { network: egress.name }];
}

/** Where a step container is attached: the sealed network, nothing else. */
export function stepAttachments({ sealed }: RunNetworks): Attachment[] {
	return [{ network: sealed.name }];
}
