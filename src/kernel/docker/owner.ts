import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

/** Start time per `ps`, or `undefined` when gone. */
export type StartOf = (pid: number) => string | undefined;

export const startOf: StartOf = (pid) => {
	try {
		const line = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
			encoding: "utf8",
			env: { PATH: "/bin:/usr/bin", TZ: "UTC", LC_ALL: "C" },
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return line === "" ? undefined : createHash("sha256").update(line).digest("hex").slice(0, 12);
	} catch {
		return undefined;
	}
};

/** `pid.start`, so a reused pid is told apart. */
export function ownerOf(pid: number, start: StartOf = startOf): string {
	const started = start(pid);
	if (started === undefined) throw new Error(`the start of process ${pid} could not be read`);
	return `${pid}.${started}`;
}

/** `undefined` when `owner` is not `pid.start`. */
export function ownerAlive(owner: string, start: StartOf = startOf): boolean | undefined {
	const match = /^([1-9]\d*)\.([0-9a-f]+)$/.exec(owner);
	return match ? start(Number(match[1])) === match[2] : undefined;
}

/** True only when known gone; an unreadable owner is left alone. */
export const ownerIsDead = (owner: string, start: StartOf = startOf): boolean =>
	ownerAlive(owner, start) === false;
