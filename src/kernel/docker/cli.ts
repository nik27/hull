import { spawn } from "node:child_process";

/** What the docker CLI reads from its environment. Nothing else of the host's reaches it. */
const CLI_VARIABLES = [
	"PATH",
	"HOME",
	"DOCKER_HOST",
	"DOCKER_CONTEXT",
	"DOCKER_CONFIG",
	"DOCKER_CERT_PATH",
	"DOCKER_TLS_VERIFY",
	"DOCKER_API_VERSION",
] as const;

export type DockerEnv = Readonly<
	Partial<Record<(typeof CLI_VARIABLES)[number] | "DOCKER_BUILDKIT", string>>
>;

/** The part of an environment the docker CLI is given. It holds no model key. */
export function dockerEnv(env: Readonly<Record<string, string | undefined>>): DockerEnv {
	const picked: Partial<Record<(typeof CLI_VARIABLES)[number], string>> = {};
	for (const name of CLI_VARIABLES) {
		const value = env[name];
		if (value !== undefined) picked[name] = value;
	}
	return picked;
}

export interface DockerResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

/** Runs one docker command to its end. Rejects only when it cannot be run or takes too long. */
export type DockerRunner = (
	args: readonly string[],
	options?: { readonly timeoutMs?: number },
) => Promise<DockerResult>;

export class DockerError extends Error {
	constructor(args: readonly string[], result: DockerResult) {
		super(`docker ${args[0]} exited ${result.code}: ${result.stderr.trim().slice(-2000)}`);
		this.name = "DockerError";
	}
}

const DEFAULT_TIMEOUT_MS = 60_000;

export function dockerRunner(env: DockerEnv): DockerRunner {
	return (args, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) =>
		new Promise((resolve, reject) => {
			const child = spawn("docker", args, {
				env: { ...env },
				stdio: ["ignore", "pipe", "pipe"],
				// spawn refuses a timeout that is not a whole number, and a deadline seldom is one.
				timeout: Math.max(1, Math.ceil(timeoutMs)),
				killSignal: "SIGKILL",
				// Not ended halfway by a signal to the host's group: a clean-up has to finish.
				detached: true,
			});
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
				stdout += chunk;
			});
			child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
				stderr += chunk;
			});
			child.on("error", reject);
			child.on("close", (code, signal) => {
				if (code === null) reject(new Error(`docker ${args[0]} was ended by ${signal}`));
				else resolve({ code, stdout, stderr });
			});
		});
}

/** Runs a docker command that has to succeed, and returns its trimmed stdout. */
export async function must(
	docker: DockerRunner,
	args: readonly string[],
	options?: { readonly timeoutMs?: number },
): Promise<string> {
	const result = await docker(args, options);
	if (result.code !== 0) throw new DockerError(args, result);
	return result.stdout.trim();
}
