import path from "node:path";
import type { TestProject } from "vitest/node";
import { dockerEnv, must } from "../../src/kernel/docker/cli.ts";
import { docker } from "../../src/kernel/docker/docker.ts";
import { agentImage, buildImage, proxyImage } from "../../src/kernel/image.ts";

declare module "vitest" {
	export interface ProvidedContext {
		/** The default agent image, by id. */
		agentImageId: string;
		/** The model proxy's image, by id. */
		proxyImageId: string;
		/** The agent image with a stand-in for Claude Code. */
		fakeAgentImageId: string;
	}
}

/** Once per run. Without a Docker daemon this throws and the run fails: never skipped. */
export default async function setup(project: TestProject): Promise<void> {
	const d = docker({ env: dockerEnv(process.env) });
	await d.sweep();
	const builder = await d.builder();
	const agent = await agentImage(builder);
	project.provide("agentImageId", agent);
	const fake = path.join(import.meta.dirname, "support/fake-claude");
	// BuildKit takes no image id after FROM, so the layer below has a tag of its own.
	const tag = `hull-test-agent:${agent.replace("sha256:", "").slice(0, 12)}`;
	await must(await d.runner(), ["tag", agent, tag]);
	project.provide("fakeAgentImageId", await buildImage(builder, tag, fake));
	project.provide("proxyImageId", await proxyImage(builder));
}
