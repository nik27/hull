import type { TestProject } from "vitest/node";
import { dockerEnv } from "../../src/kernel/docker/cli.ts";
import { docker } from "../../src/kernel/docker/docker.ts";
import { agentImage } from "../../src/kernel/image.ts";

declare module "vitest" {
	export interface ProvidedContext {
		/** The default agent image, by id. */
		agentImageId: string;
	}
}

/** Once per run. Without a Docker daemon this throws and the run fails: never skipped. */
export default async function setup(project: TestProject): Promise<void> {
	const d = docker({ env: dockerEnv(process.env) });
	await d.sweep();
	project.provide("agentImageId", await agentImage(await d.builder()));
}
