import type { Delivery, Pipeline } from "../kernel/pipeline.ts";
import { defaultPipeline } from "./default.ts";
import { githubDelivery } from "./github.ts";

/** `hull run --pipeline <name>`. A fork adds its own here. */
export const pipelines: Readonly<Record<string, Pipeline>> = {
	default: defaultPipeline,
};

/** `hull run --deliver <name>`. A fork adds its own here. */
export const deliveries: Readonly<Record<string, Delivery>> = {
	branch: { name: "branch" },
	github: githubDelivery,
};
