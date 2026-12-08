import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type DockerRunner, must } from "./docker/cli.ts";

/** The base when a repository names none: Node, with the pinned pnpm on the path. */
export const DEFAULT_BASE =
	"node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9";

/** The build context of the agent layer. */
export const AGENT_CONTEXT = path.join(import.meta.dirname, "../../image/agent");

const BUILD_TIMEOUT_MS = 15 * 60_000;

/** Throws unless the reference names one image by its digest. */
export function assertPinned(base: string): void {
	if (!/^[a-z0-9][\w.:/-]*@sha256:[0-9a-f]{64}$/.test(base)) {
		throw new Error(`the base image must be pinned by digest: ${JSON.stringify(base)}`);
	}
}

/**
 * The id of the agent layer over `base`. BuildKit's cache makes an unchanged layer a no-op. By id,
 * so nothing can move a tag under a run. `builder` is `Docker.builder`.
 */
export async function buildImage(
	builder: DockerRunner,
	base: string,
	context: string = AGENT_CONTEXT,
	file: string = path.join(context, "Containerfile"),
): Promise<string> {
	const dir = mkdtempSync(path.join(tmpdir(), "hull-image-"));
	try {
		const idFile = path.join(dir, "id");
		const args = ["build", "--file", file, "--build-arg", `BASE=${base}`, "--iidfile", idFile];
		// Fixed timestamps and no provenance (which records the build): an unchanged layer is then
		// the same image, not a new one per run.
		args.push("--build-arg", "SOURCE_DATE_EPOCH=0", "--provenance=false");
		await must(builder, [...args, context], { timeoutMs: BUILD_TIMEOUT_MS });
		return readFileSync(idFile, "utf8").trim();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** The agent image over a repository's base, which must be pinned by digest. */
export function agentImage(builder: DockerRunner, base: string = DEFAULT_BASE): Promise<string> {
	assertPinned(base);
	return buildImage(builder, base);
}

/** The model proxy's image: the pinned Node base and the files of `src/kernel/proxy`. */
export function proxyImage(builder: DockerRunner): Promise<string> {
	const context = path.join(import.meta.dirname, "proxy");
	return buildImage(
		builder,
		DEFAULT_BASE,
		context,
		path.join(import.meta.dirname, "../../image/proxy/Containerfile"),
	);
}
