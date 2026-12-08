import type { Docker } from "./docker.ts";
import { addressIn, PEER_OFFSET } from "./networks.ts";
import type { Attachment, Network, RunId } from "./spec.ts";

/** The proxy listens on its sealed address only. */
export const PEER_PORT = 8787;

/**
 * Steps join `sealed` only, where the peer is the one other address. The peer also joins `egress`:
 * internet, but no other container.
 */
export interface RunNetworks {
	readonly sealed: Network;
	readonly egress: Network;
	/** Fixed, on `sealed`. */
	readonly peerIp: string;
}

export async function createRunNetworks(docker: Docker, run: RunId): Promise<RunNetworks> {
	const sealed = await docker.createNetwork(run, "sealed");
	const egress = await docker.createNetwork(run, "egress");
	return { sealed, egress, peerIp: addressIn(sealed.subnet, PEER_OFFSET) };
}

export function peerAttachments({ sealed, egress, peerIp }: RunNetworks): Attachment[] {
	return [{ network: sealed.name, ip: peerIp }, { network: egress.name }];
}

export function stepAttachments({ sealed }: RunNetworks): Attachment[] {
	return [{ network: sealed.name }];
}
