import type { ContainerSpec, RunId } from "./spec.ts";

export const RUN_LABEL = "hull.run";
export const ROLE_LABEL = "hull.role";
export const OWNER_LABEL = "hull.owner";

/** Between TERM and KILL at the wall limit. */
export const WALL_GRACE_SECONDS = 10;

/** A copy of `timeout`, unreadable to the container's user. */
export const WALL_PROGRAM = "/usr/local/bin/hull-wall";

/** Where the docker CLI reads the env file from. */
export const ENV_FD = 3;

export function runLabels(run: RunId, owner: string): string[] {
	return ["--label", `${RUN_LABEL}=${run}`, "--label", `${OWNER_LABEL}=${owner}`];
}

/**
 * Holds no environment value, and cannot ask for more privileges, a host namespace, or an init in
 * front of the wall limit.
 */
export function runArgs(spec: ContainerSpec, name: string, owner: string): string[] {
	const { user, limits, home } = spec;
	const args = ["run", "--rm", "--interactive", "--pull=never", "--name", name];
	args.push("--user", `${user.uid}:${user.gid}`);
	args.push("--cap-drop", "ALL");
	args.push("--security-opt", "no-new-privileges");
	args.push("--sysctl", "net.ipv4.ip_forward=0");
	// The daemon's default could add one.
	args.push("--init=false");
	args.push("--log-driver", "none");
	args.push("--pids-limit", String(limits.pids));
	args.push("--memory", `${limits.memoryMb}m`, "--memory-swap", `${limits.memoryMb}m`);
	args.push("--cpus", String(limits.cpus));
	args.push(...runLabels(spec.run, owner));
	args.push("--label", `${ROLE_LABEL}=${spec.role}`);
	args.push("--env-file", `/dev/fd/${ENV_FD}`);
	for (const { network, ip } of spec.networks) {
		const { name } = network;
		args.push("--network", ip === undefined ? `name=${name}` : `name=${name},ip=${ip}`);
	}
	if (spec.networks.length === 0) args.push("--network", "none");
	for (const mount of spec.mounts) {
		const option = `type=bind,src=${mount.host},dst=${mount.container}`;
		args.push("--mount", mount.readOnly ? `${option},readonly` : option);
	}
	if (spec.workdir !== undefined) args.push("--workdir", spec.workdir);
	if (home) {
		const options = `uid=${user.uid},gid=${user.gid},mode=0700,size=${home.sizeMb}m`;
		args.push("--tmpfs", `${home.path}:${options}`);
	}
	// As PID 1 its children cannot kill it, and being unreadable it cannot be traced.
	args.push("--entrypoint", WALL_PROGRAM, spec.image);
	args.push("--signal=TERM", `--kill-after=${WALL_GRACE_SECONDS}`, String(limits.wallSeconds));
	args.push(...spec.command);
	return args;
}

/** For `docker run --env-file`. */
export function envFile(spec: ContainerSpec): string {
	const env = { ...(spec.home && { HOME: spec.home.path }), ...spec.env };
	return Object.entries(env)
		.map(([name, value]) => `${name}=${value}\n`)
		.join("");
}
