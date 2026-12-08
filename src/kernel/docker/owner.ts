import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

/** When the process started, as `ps` tells it, or `undefined` when it is gone. */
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

/** The label value for what a process makes: its pid and start, so a reused pid is told apart. */
export function ownerOf(pid: number, start: StartOf = startOf): string {
	const started = start(pid);
	if (started === undefined) throw new Error(`the start of process ${pid} could not be read`);
	return `${pid}.${started}`;
}

/** True only for an owner known to be gone. What it cannot read, it leaves. */
export function ownerIsDead(owner: string, start: StartOf = startOf): boolean {
	const match = /^([1-9]\d*)\.([0-9a-f]+)$/.exec(owner);
	if (!match) return false;
	return start(Number(match[1])) !== match[2];
}
