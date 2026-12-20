import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** A hash of what the system says of its start, `undefined` when gone; throws when it can't tell. */
export type StartOf = (pid: number) => string | undefined;

/** One process's start, the same at every read: throws or `""` when there is none to read. */
export type ReadStart = (pid: number) => string;
/** `kill(pid, 0)`: throws ESRCH when there is no such process. */
export type Probe = (pid: number) => void;

const psStart: ReadStart = (pid) =>
	execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
		encoding: "utf8",
		env: { PATH: "/bin:/usr/bin", TZ: "UTC", LC_ALL: "C" },
		stdio: ["ignore", "pipe", "ignore"],
	});

/**
 * Linux: the boot's id and the process's start in ticks since that boot. `ps` adds those ticks to a
 * boot time that moves with the clock, so its start time for a live process can change.
 */
export function procStart(
	pid: number,
	read: (file: string) => string = (file) => readFileSync(file, "utf8"),
): string {
	const boot = read("/proc/sys/kernel/random/boot_id").trim();
	const stat = read(`/proc/${pid}/stat`);
	// Field 22. The name, field 2, is in parentheses and can hold spaces and parentheses itself.
	const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? "";
	if (boot === "" || !/^\d+$/.test(ticks)) throw new Error(`/proc/${pid}/stat is not as expected`);
	return `${boot} ${ticks}`;
}

const readStart: ReadStart = process.platform === "linux" ? (pid) => procStart(pid) : psStart;

const probe: Probe = (pid) => {
	process.kill(pid, 0);
};

/**
 * Gone only when `kill(pid, 0)` says ESRCH: the read also fails when `ps` can't run or the process
 * can't be seen (a fork failure, Linux `hidepid`), and that is not proof.
 */
export function startOf(
	pid: number,
	read: ReadStart = readStart,
	signal: Probe = probe,
): string | undefined {
	let line = "";
	try {
		line = read(pid).trim();
	} catch {}
	if (line !== "") return createHash("sha256").update(line).digest("hex").slice(0, 12);
	try {
		signal(pid);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return undefined;
	}
	throw new Error(`the start of process ${pid} could not be read`);
}

/** `pid.start`, so a reused pid is told apart. */
export function ownerOf(pid: number, start: StartOf = startOf): string {
	const started = start(pid);
	if (started === undefined) throw new Error(`the start of process ${pid} could not be read`);
	return `${pid}.${started}`;
}

/** `undefined` when `owner` is not `pid.start`, or its process can't be read. */
export function ownerAlive(owner: string, start: StartOf = startOf): boolean | undefined {
	const match = /^([1-9]\d*)\.([0-9a-f]+)$/.exec(owner);
	if (!match) return undefined;
	try {
		return start(Number(match[1])) === match[2];
	} catch {
		return undefined;
	}
}

/** True only when known gone; an unreadable owner is left alone. */
export const ownerIsDead = (owner: string, start: StartOf = startOf): boolean =>
	ownerAlive(owner, start) === false;
