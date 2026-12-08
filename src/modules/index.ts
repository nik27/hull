import type { Delivery } from "../kernel/pipeline.ts";
import { githubDelivery } from "./github.ts";

/** A fork adds its own here. */
export const deliveries: Readonly<Record<string, Delivery>> = {
	branch: { name: "branch" },
	github: githubDelivery,
};
