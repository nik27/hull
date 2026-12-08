import type { Git } from "./git.ts";
import { assertPinned, DEFAULT_BASE } from "./image.ts";
import { type Input, listTree, readBlob } from "./workspace.ts";

/** A repository's own settings for hull, from `.hull.json` in its base commit. */
export interface RepoConfig {
	/** The base of the agent image, pinned by digest. */
	readonly image: string;
	readonly setup: readonly string[];
	readonly verify: readonly string[];
	/** Globs added to the built-in refused paths. */
	readonly refused: readonly string[];
}

export const CONFIG_PATH = ".hull.json";
const MAX_BYTES = 64 * 1024;
const MAX_COMMANDS = 20;
const MAX_COMMAND = 4 * 1024;
const MAX_GLOBS = 100;
const KEYS = new Set(["image", "setup", "verify", "refused"]);

/** Names the rule `.hull.json` breaks. Holds no value of the file. */
export class ConfigError extends Error {
	constructor(message: string) {
		super(`${CONFIG_PATH}: ${message}`);
		this.name = "ConfigError";
	}
}

function strings(value: unknown, field: string, max: number, min = 0): string[] {
	if (!Array.isArray(value) || value.length < min || value.length > max) {
		throw new ConfigError(`${field} must be a list of ${min}–${max} strings`);
	}
	return value.map((item, i) => {
		if (typeof item !== "string" || item.trim() === "" || item.includes("\0")) {
			throw new ConfigError(`${field}[${i}] must be a non-empty string with no NUL`);
		}
		if (Buffer.byteLength(item) > MAX_COMMAND) {
			throw new ConfigError(`${field}[${i}] must be at most ${MAX_COMMAND} bytes`);
		}
		return item;
	});
}

/** Checks the bytes of a `.hull.json`. */
export function parseConfig(bytes: Uint8Array): RepoConfig {
	if (bytes.length > MAX_BYTES) throw new ConfigError(`must be at most ${MAX_BYTES} bytes`);
	let value: unknown;
	try {
		value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		throw new ConfigError("must be UTF-8 JSON");
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new ConfigError("must be a JSON object");
	}
	const fields = value as Record<string, unknown>;
	for (const key of Object.keys(fields)) {
		if (!KEYS.has(key)) throw new ConfigError(`has an unknown key; known: ${[...KEYS].join(", ")}`);
	}
	if (fields.verify === undefined) {
		throw new ConfigError("needs verify: a run that cannot fail proves nothing");
	}
	const image = fields.image ?? DEFAULT_BASE;
	try {
		if (typeof image !== "string") throw new TypeError();
		assertPinned(image);
	} catch {
		throw new ConfigError("image must be a reference pinned by digest (name@sha256:…)");
	}
	return {
		image,
		setup: strings(fields.setup ?? [], "setup", MAX_COMMANDS),
		verify: strings(fields.verify, "verify", MAX_COMMANDS, 1),
		refused: strings(fields.refused ?? [], "refused", MAX_GLOBS),
	};
}

/** Reads `.hull.json` from the input commit's tree, never from a working tree. */
export async function readConfig(git: Git, input: Input): Promise<RepoConfig> {
	const entries = await listTree(git, input.hostGit, input.commit, [CONFIG_PATH]);
	const entry = entries.find((one) => one.path === CONFIG_PATH);
	if (entry === undefined) {
		throw new ConfigError("is missing; a repository needs one with verify commands");
	}
	if (entry.mode !== "100644" && entry.mode !== "100755") {
		throw new ConfigError("must be a regular file, not a link");
	}
	const bytes = await readBlob(git, input.hostGit, entry.id, MAX_BYTES);
	if (bytes === undefined) throw new ConfigError(`must be at most ${MAX_BYTES} bytes`);
	return parseConfig(bytes);
}
