import { OWNER_LABEL } from "./args.ts";
import { DockerError, type DockerRunner, must } from "./cli.ts";
import { ownerIsDead } from "./owner.ts";

/** Removes containers by name, and returns once they are gone. Ones already gone are fine. */
export async function removeContainers(docker: DockerRunner, names: readonly string[]) {
	for (const name of names) {
		const args = ["rm", "--force", "--volumes", name];
		const result = await docker(args);
		if (result.code === 0 || /no such container/i.test(result.stderr)) continue;
		if (!/already in progress/i.test(result.stderr)) throw new DockerError(args, result);
		// Its `--rm` is removing it: wait for that to finish.
		const inspect = ["container", "inspect", "--format", "{{.Id}}", name];
		for (let i = 1; ; i++) {
			const found = await docker(inspect);
			if (/no such (container|object)/i.test(found.stderr)) break;
			if (i === 50) throw new DockerError(args, result);
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
}

/** Removes networks by name, waiting a little for their last containers to leave. */
export async function removeNetworks(docker: DockerRunner, names: readonly string[]) {
	for (const name of names) {
		const args = ["network", "rm", name];
		for (let i = 1; ; i++) {
			const result = await docker(args);
			if (result.code === 0 || /not found|no such network/i.test(result.stderr)) break;
			if (i === 20 || !/active endpoints/i.test(result.stderr)) throw new DockerError(args, result);
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
}

/** Names and label value of what carries the label, with exactly `value` when it is given. */
export async function labelled(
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

/** Removes what dead owners left behind. Returns the removed names. */
export async function removeLeftovers(
	docker: DockerRunner,
	isDead: (owner: string) => boolean = ownerIsDead,
): Promise<string[]> {
	const dead = async (type: "container" | "network") =>
		(await labelled(docker, type, OWNER_LABEL))
			.filter(({ value }) => isDead(value))
			.map(({ name }) => name);
	const containers = await dead("container");
	await removeContainers(docker, containers);
	const networks = await dead("network");
	await removeNetworks(docker, networks);
	return [...containers, ...networks];
}
