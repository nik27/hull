import { type DockerRunner, must } from "./cli.ts";

/** The first Engine that knows isolated gateways. Older ones can ignore the option and seal nothing. */
export const MIN_ENGINE_MAJOR = 28;

/** The major of an Engine version, or `undefined` when it has none. */
export function parseEngineMajor(version: string): number | undefined {
	const major = /^(\d+)\.\d+/.exec(version)?.[1];
	return major === undefined ? undefined : Number(major);
}

/** Throws unless the daemon is new enough to seal a network. */
export async function assertEngine(docker: DockerRunner): Promise<void> {
	const version = await must(docker, ["version", "--format", "{{.Server.Version}}"]);
	const major = parseEngineMajor(version);
	if (major === undefined || major < MIN_ENGINE_MAJOR) {
		throw new Error(
			`Docker Engine ${MIN_ENGINE_MAJOR} or later is needed, found ${JSON.stringify(version)}`,
		);
	}
}
