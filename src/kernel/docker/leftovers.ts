import { setTimeout as sleep } from "node:timers/promises";
import { OWNER_LABEL } from "./args.ts";
import { DockerError, type DockerRunner, must } from "./cli.ts";
import { ownerIsDead } from "./owner.ts";

/** Returns once they are gone; already gone is fine. */
export async function removeContainers(docker: DockerRunner, names: readonly string[]) {
	for (const name of names) {
		const args = ["rm", "--force", "--volumes", name];
		const result = await docker(args);
		if (result.code === 0 || /no such container/i.test(result.stderr)) continue;
		if (!/already in progress/i.test(result.stderr)) throw new DockerError(args, result);
		// `--rm` may be removing it: wait for that.
		const inspect = ["container", "inspect", "--format", "{{.Id}}", name];
		for (let i = 1; ; i++) {
			const found = await docker(inspect);
			if (/no such (container|object)/i.test(found.stderr)) break;
			if (i === 50) throw new DockerError(args, result);
			await sleep(100);
		}
	}
}

/** Waits a little for their last containers to leave. */
async function removeNetworks(docker: DockerRunner, names: readonly string[]) {
	for (const name of names) {
		const args = ["network", "rm", name];
		for (let i = 1; ; i++) {
			const result = await docker(args);
			if (result.code === 0 || /not found|no such network/i.test(result.stderr)) break;
			if (i === 20 || !/active endpoints/i.test(result.stderr)) throw new DockerError(args, result);
			await sleep(100);
		}
	}
}

/** Matches exactly `value` when given. */
async function labelled(
	docker: DockerRunner,
	type: "container" | "network",
	label: string,
	value?: string,
): Promise<Array<{ name: string; value: string }>> {
	const list = type === "container" ? ["ps", "--all"] : ["network", "ls"];
	const column = type === "container" ? "Names" : "Name";
	const filter = value === undefined ? label : `${label}=${value}`;
	const format = `{{.${column}}}\t{{.Label "${label}"}}`;
	const lines = await must(docker, [...list, "--filter", `label=${filter}`, "--format", format]);
	return lines
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [name = "", found = ""] = line.split("\t");
			return { name, value: found };
		});
}

/** Containers first, then networks. Returns the removed names. */
export async function removeLabelled(
	docker: DockerRunner,
	label: string,
	value?: string,
	pick: (found: string) => boolean = () => true,
): Promise<string[]> {
	const names = async (type: "container" | "network") =>
		(await labelled(docker, type, label, value))
			.filter((found) => pick(found.value))
			.map(({ name }) => name);
	const containers = await names("container");
	await removeContainers(docker, containers);
	// Listed only now: a network goes only after its containers.
	const networks = await names("network");
	await removeNetworks(docker, networks);
	return [...containers, ...networks];
}

/** What dead owners left. Returns the removed names. */
export const removeLeftovers = (
	docker: DockerRunner,
	isDead: (owner: string) => boolean = ownerIsDead,
): Promise<string[]> => removeLabelled(docker, OWNER_LABEL, undefined, isDead);
