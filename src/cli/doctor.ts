import { execFileSync } from "node:child_process";
import { dockerEnv } from "../kernel/docker/cli.ts";
import { MIN_ENGINE_MAJOR, parseEngineMajor } from "../kernel/docker/engine.ts";
import { NODE_RANGE, supportedNode } from "./node.ts";

export interface Check {
	readonly name: string;
	readonly ok: boolean;
	readonly detail: string;
}

/** A throw fails the check. `node` gives the running version, then optionally a space and its path. */
export type Probes = Record<"docker" | "buildx" | "git" | "node", () => string>;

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
	node: (out) => {
		const [version = "", ...where] = out.split(" ");
		const at = where.length > 0 ? ` at ${where.join(" ")}` : "";
		return [supportedNode(version), `${version}${at} (needs ${NODE_RANGE})`];
	},
};

/** A key with whitespace (a trailing newline) gives a 500 on every request, so it is refused. */
export function keyCheck(key: string | undefined): Check {
	if (key === undefined || key === "") {
		return { name: "key", ok: true, detail: "ANTHROPIC_API_KEY not set (api-key runs need it)" };
	}
	if (/\s/.test(key)) {
		return {
			name: "key",
			ok: false,
			detail: "ANTHROPIC_API_KEY holds whitespace; set it without any",
		};
	}
	return { name: "key", ok: true, detail: "ANTHROPIC_API_KEY set" };
}

/** The tools hull needs, then `key`, the api key in the environment. */
export function doctor(probes: Probes, key?: string): Check[] {
	const tools = (Object.keys(RULES) as (keyof Probes)[]).map((name) => {
		try {
			const [ok, detail] = RULES[name](probes[name]().trim());
			return { name, ok, detail };
		} catch (error) {
			const detail = (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";
			return { name, ok: false, detail };
		}
	});
	return [...tools, keyCheck(key)];
}

/** The docker CLI gets only the variables it reads. */
export function hostProbes(env: NodeJS.ProcessEnv = process.env): Probes {
	const run = (file: string, args: string[], vars: NodeJS.ProcessEnv) =>
		execFileSync(file, args, { encoding: "utf8", env: vars, stdio: ["ignore", "pipe", "pipe"] });
	const docker = { ...dockerEnv(env) };
	return {
		docker: () => run("docker", ["version", "--format", "{{.Server.Version}}"], docker),
		buildx: () => run("docker", ["buildx", "version"], docker),
		git: () => run("git", ["--version"], { PATH: env.PATH ?? "" }),
		node: () => `${process.version} ${process.execPath}`,
	};
}

export const render = (checks: readonly Check[]) =>
	checks.map((c) => `${c.ok ? "ok  " : "FAIL"}  ${c.name.padEnd(6)}  ${c.detail}\n`).join("");
