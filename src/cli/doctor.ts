import { execFileSync } from "node:child_process";
import { dockerEnv } from "../kernel/docker/cli.ts";
import { MIN_ENGINE_MAJOR, parseEngineMajor } from "../kernel/docker/engine.ts";

export interface Check {
	readonly name: string;
	readonly ok: boolean;
	readonly detail: string;
}

/** What each check reads; a throw fails it. */
export type Probes = Record<"docker" | "buildx" | "git" | "node", () => string>;

/** `major.minor` is at least `need`. */
function atLeast(version: string, [major, minor]: readonly [number, number]): boolean {
	const [found = 0, foundMinor = 0] = version.split(".").map(Number);
	return found > major || (found === major && foundMinor >= minor);
}

const RULES: Record<keyof Probes, (out: string) => [ok: boolean, detail: string]> = {
	docker: (out) => {
		const major = parseEngineMajor(out) ?? 0;
		return [major >= MIN_ENGINE_MAJOR, `Engine ${out} (needs ${MIN_ENGINE_MAJOR}+)`];
	},
	buildx: (out) => [/^github\.com\/docker\/buildx v\d/.test(out), out],
	git: (out) => {
		const version = /^git version (\d+\.\d+)/.exec(out)?.[1] ?? "?";
		return [atLeast(version, [2, 48]), `${version} (needs 2.48+)`];
	},
	node: (out) => [
		atLeast(out.replace(/^v/, ""), [26, 13]) && out.startsWith("v26."),
		`${out} (needs 26.13+)`,
	],
};

export function doctor(probes: Probes): Check[] {
	return (Object.keys(RULES) as (keyof Probes)[]).map((name) => {
		try {
			const [ok, detail] = RULES[name](probes[name]().trim());
			return { name, ok, detail };
		} catch (error) {
			const detail = (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
			return { name, ok: false, detail };
		}
	});
}

/** The probes of this machine. The docker CLI gets only the variables it reads. */
export function hostProbes(env: NodeJS.ProcessEnv = process.env): Probes {
	const run = (file: string, args: string[], vars: NodeJS.ProcessEnv) =>
		execFileSync(file, args, { encoding: "utf8", env: vars, stdio: ["ignore", "pipe", "pipe"] });
	const docker = { ...dockerEnv(env) };
	return {
		docker: () => run("docker", ["version", "--format", "{{.Server.Version}}"], docker),
		buildx: () => run("docker", ["buildx", "version"], docker),
		git: () => run("git", ["--version"], { PATH: env.PATH ?? "" }),
		node: () => process.version,
	};
}

export const render = (checks: readonly Check[]) =>
	checks.map((c) => `${c.ok ? "ok  " : "FAIL"}  ${c.name.padEnd(6)}  ${c.detail}\n`).join("");
