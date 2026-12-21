import { afterAll, expect, inject, it } from "vitest";
import { host, labels, newRun, OWNER, out } from "./support/containers.ts";

const run = newRun();
afterAll(() => host.removeRun(run));

function plant(owner: string) {
	const network = `hull-planted-${Math.random().toString(16).slice(2)}`;
	out(["network", "create", ...labels(run, owner), network]);
	const container = out([
		"run",
		"-d",
		...labels(run, owner),
		inject("agentImageId"),
		"sleep",
		"300",
	]);
	return { network, container };
}
const there = ({ network, container }: ReturnType<typeof plant>) => [
	out(["ps", "--all", "--quiet", "--no-trunc", "--filter", `id=${container}`]) !== "",
	out(["network", "ls", "--quiet", "--filter", `name=^${network}$`]) !== "",
];

it("sweeps what dead owners left, and nothing of a live owner or one it cannot read", async () => {
	const dead = plant(`${2 ** 22 + 5}.${OWNER.split(".")[1]}`);
	const live = plant(OWNER);
	const unreadable = plant("not-an-owner");
	await host.sweep();
	expect([there(dead), there(live), there(unreadable)]).toEqual([
		[false, false],
		[true, true],
		[true, true],
	]);
	await host.removeRun(run);
	expect([there(live), there(unreadable)]).toEqual([
		[false, false],
		[false, false],
	]);
});
