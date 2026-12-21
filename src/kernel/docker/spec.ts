/** Labels the run's containers and networks. */
export type RunId = string;
export const RUN_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export type ContainerRole = "setup" | "agent" | "check" | "peer";

/** `sealed`: no way out, no host. `egress`: internet but not its peers. */
export type NetworkKind = "sealed" | "egress";

export interface Network {
	readonly name: string;
	readonly kind: NetworkKind;
	/** CIDR. */
	readonly subnet: string;
}

export interface Mount {
	readonly host: string;
	readonly container: string;
	readonly readOnly: boolean;
}

export interface Attachment {
	readonly network: Network;
	/** Any free one when left out. Only the peer may ask for one. */
	readonly ip?: string;
}

/** The kinds of network each role may join. */
const JOINS: Record<ContainerRole, readonly NetworkKind[]> = {
	setup: ["egress"],
	agent: ["sealed"],
	check: [],
	peer: ["sealed", "egress"],
};

export interface Limits {
	readonly memoryMb: number;
	readonly cpus: number;
	readonly pids: number;
	/** Enforced even if the host stops watching. */
	readonly wallSeconds: number;
}

/** Built by the kernel only: modules never start containers. */
export interface ContainerSpec {
	readonly run: RunId;
	readonly role: ContainerRole;
	readonly image: string;
	readonly command: readonly string[];
	readonly user: { readonly uid: number; readonly gid: number };
	readonly env: Readonly<Record<string, string>>;
	readonly mounts: readonly Mount[];
	readonly workdir?: string;
	/** Private, in memory, writable by the user. */
	readonly home?: { readonly path: string; readonly sizeMb: number };
	/** None leaves the container with loopback only. */
	readonly networks: readonly Attachment[];
	readonly limits: Limits;
}

/** Names the refused field, never an environment value. */
export class ContainerSpecError extends Error {
	constructor(field: string, rule: string) {
		super(`${field} ${rule}`);
		this.name = "ContainerSpecError";
	}
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
const CONTROL = /[\x00-\x1f\x7f]/;

/**
 * Refuses what could turn a value into another option (an env-file line, a mount field), root, and
 * a network or a fixed address that is not for the role.
 */
export function checkSpec(spec: ContainerSpec): ContainerSpec {
	if (!RUN_ID.test(spec.run)) throw new ContainerSpecError("run", "must be a run id");
	for (const field of ["uid", "gid"] as const) {
		const id = spec.user[field];
		if (!Number.isSafeInteger(id) || id <= 0) {
			throw new ContainerSpecError(`user.${field}`, "must be a positive id; root is refused");
		}
	}
	for (const [name, value] of Object.entries(spec.env)) {
		// A misplaced value could be in the name, so it is not repeated.
		if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(name)) {
			throw new ContainerSpecError("env", "has a name that is not A-Z, 0-9 and _");
		}
		if (/[\n\r\0]/.test(value) || Buffer.byteLength(value) > 32 * 1024) {
			throw new ContainerSpecError(`env.${name}`, "must hold no line break or NUL, ≤ 32 KiB");
		}
	}
	for (const [i, { network, ip }] of spec.networks.entries()) {
		if (!JOINS[spec.role].includes(network.kind)) {
			const rule = `must not be ${network.kind} for the role ${spec.role}`;
			throw new ContainerSpecError(`networks[${i}]`, rule);
		}
		if (ip !== undefined && spec.role !== "peer") {
			throw new ContainerSpecError(`networks[${i}].ip`, "is only for the peer");
		}
	}
	const paths = [
		...spec.mounts.flatMap((m, i) => [
			[`mounts[${i}].host`, m.host],
			[`mounts[${i}].container`, m.container],
		]),
		...(spec.home ? [["home.path", spec.home.path]] : []),
	];
	for (const [field = "", value = ""] of paths) {
		// A comma would start another option of the mount, a colon of the home's tmpfs.
		if (!value.startsWith("/") || /[,:]/.test(value) || CONTROL.test(value)) {
			throw new ContainerSpecError(field, "must be absolute, with no comma, colon or control");
		}
	}
	if (!Number.isFinite(spec.limits.cpus) || spec.limits.cpus <= 0) {
		throw new ContainerSpecError("limits.cpus", "must be positive");
	}
	// A tmpfs of size 0 has no limit at all.
	const whole = { ...spec.limits, ...(spec.home ? { homeSizeMb: spec.home.sizeMb } : {}) };
	for (const [field, value] of Object.entries(whole)) {
		if (field !== "cpus" && (!Number.isSafeInteger(value) || value <= 0)) {
			throw new ContainerSpecError(
				field === "homeSizeMb" ? "home.sizeMb" : `limits.${field}`,
				"must be a positive whole number",
			);
		}
	}
	return spec;
}
