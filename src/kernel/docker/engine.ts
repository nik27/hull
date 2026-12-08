import { type DockerRunner, must } from "./cli.ts";

/** First with isolated gateways. Older ones may ignore the option and seal nothing. */
export const MIN_ENGINE_MAJOR = 28;

export function parseEngineMajor(version: string): number | undefined {
	const major = /^(\d+)\.\d+/.exec(version)?.[1];
	return major === undefined ? undefined : Number(major);
}

/** Throws unless the daemon can seal a network. */
export async function assertEngine(docker: DockerRunner): Promise<void> {
	const version = await must(docker, ["version", "--format", "{{.Server.Version}}"]);
	const major = parseEngineMajor(version);
	if (major === undefined || major < MIN_ENGINE_MAJOR) {
		throw new Error(
			`Docker Engine ${MIN_ENGINE_MAJOR} or later is needed, found ${JSON.stringify(version)}`,
		);
	}
}
