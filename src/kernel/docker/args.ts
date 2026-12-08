import type { ContainerSpec, RunId } from "./spec.ts";

export const RUN_LABEL = "hull.run";
export const ROLE_LABEL = "hull.role";
export const OWNER_LABEL = "hull.owner";

/** How long a command has to leave after TERM at its wall limit. */
export const WALL_GRACE_SECONDS = 10;

/** A copy of `timeout` that the images keep unreadable to the container's user. */
export const WALL_PROGRAM = "/usr/local/bin/hull-wall";

/** The descriptor the docker CLI reads the container's environment from. */
export const ENV_FD = 3;

/** What every container and network of the run carries. */
export function runLabels(run: RunId, owner: string): string[] {
	return ["--label", `${RUN_LABEL}=${run}`, "--label", `${OWNER_LABEL}=${owner}`];
}

/**
 * The argv of `docker run`. It holds no environment value, and there is no way to ask it for more
 * privileges, another namespace of the host, or an init in front of the wall limit.
 */
export function runArgs(spec: ContainerSpec, name: string, owner: string): string[] {
	const { user, limits, home } = spec;
	const args = ["run", "--rm", "--interactive", "--pull=never", "--name", name];
	args.push("--user", `${user.uid}:${user.gid}`);
	args.push("--cap-drop", "ALL");
	args.push("--security-opt", "no-new-privileges");
	args.push("--sysctl", "net.ipv4.ip_forward=0");
	// The daemon's own default could be to add one.
	args.push("--init=false");
	args.push("--log-driver", "none");
	args.push("--pids-limit", String(limits.pids));
	args.push("--memory", `${limits.memoryMb}m`, "--memory-swap", `${limits.memoryMb}m`);
	args.push("--cpus", String(limits.cpus));
	args.push(...runLabels(spec.run, owner));
	args.push("--label", `${ROLE_LABEL}=${spec.role}`);
	args.push("--env-file", `/dev/fd/${ENV_FD}`);
	for (const { network, ip } of spec.networks) {
		args.push("--network", ip === undefined ? `name=${network}` : `name=${network},ip=${ip}`);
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
	// As process 1 it cannot be stopped or killed by what it runs, and being unreadable not be traced.
	args.push("--entrypoint", WALL_PROGRAM, spec.image);
	args.push("--signal=TERM", `--kill-after=${WALL_GRACE_SECONDS}`, String(limits.wallSeconds));
	args.push(...spec.command);
	return args;
}

/** The container's environment as `docker run --env-file` reads it. */
export function envFile(spec: ContainerSpec): string {
	const env = { ...(spec.home && { HOME: spec.home.path }), ...spec.env };
	return Object.entries(env)
		.map(([name, value]) => `${name}=${value}\n`)
		.join("");
}
