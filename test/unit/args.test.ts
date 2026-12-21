import { describe, expect, it } from "vitest";
import { envFile, runArgs } from "../../src/kernel/docker/args.ts";
import type { ContainerSpec, NetworkKind } from "../../src/kernel/docker/spec.ts";

const net = (name: string, kind: NetworkKind) => ({ name, kind, subnet: "10.232.0.0/29" });

const SPEC: ContainerSpec = {
	run: "r1",
	role: "peer",
	image: "sha256:abc",
	command: ["claude", "--flag"],
	user: { uid: 501, gid: 20 },
	env: { TOKEN: "value-9d2", EMPTY: "" },
	mounts: [
		{ host: "/h/w", container: "/workspace", readOnly: false },
		{ host: "/h/s", container: "/skills", readOnly: true },
	],
	home: { path: "/home/agent", sizeMb: 64 },
	networks: [
		{ network: net("net-a", "sealed"), ip: "10.232.0.2" },
		{ network: net("net-b", "egress") },
	],
	limits: { memoryMb: 512, cpus: 1.5, pids: 100, wallSeconds: 60 },
};
const args = (part: Partial<ContainerSpec> = {}) => runArgs({ ...SPEC, ...part }, "n-1", "own-1");
const values = (list: string[], option: string) =>
	list.flatMap((arg, i) => (arg === option ? [list[i + 1]] : []));

describe("runArgs", () => {
	it("gives no capability, privilege, root, host namespace or init", () => {
		const list = args();
		expect(values(list, "--cap-drop")).toEqual(["ALL"]);
		expect(values(list, "--security-opt")).toEqual(["no-new-privileges"]);
		expect(values(list, "--user")).toEqual(["501:20"]);
		expect(list).toContain("--pull=never");
		expect(list).toContain("--init=false");
		const words = ["--privileged", "--cap-add", "--device", "--pid", "--ipc", "--userns"];
		expect(list.filter((arg) => words.some((w) => arg === w || arg.startsWith(`${w}=`)))).toEqual(
			[],
		);
	});

	it("limits memory, swap, processes and CPU, and keeps no logs", () => {
		const list = args();
		expect(values(list, "--memory")).toEqual(["512m"]);
		expect(values(list, "--memory-swap")).toEqual(["512m"]);
		expect(values(list, "--pids-limit")).toEqual(["100"]);
		expect(values(list, "--cpus")).toEqual(["1.5"]);
		expect(values(list, "--log-driver")).toEqual(["none"]);
	});

	it("makes the wall limit process 1, in front of the command", () => {
		const list = args();
		expect(list.slice(list.indexOf("--entrypoint"))).toEqual([
			...["--entrypoint", "/usr/local/bin/hull-wall", "sha256:abc"],
			...["--signal=TERM", "--kill-after=10", "60", "claude", "--flag"],
		]);
	});

	it("keeps env values out of the argv", () => {
		expect(args().join(" ")).not.toContain("value-9d2");
		expect(values(args(), "--env-file")).toEqual(["/dev/fd/3"]);
	});

	it("labels, attaches, mounts and homes as the spec says", () => {
		const list = args();
		expect(values(list, "--label")).toEqual(["hull.run=r1", "hull.owner=own-1", "hull.role=peer"]);
		expect(values(list, "--network")).toEqual(["name=net-a,ip=10.232.0.2", "name=net-b"]);
		expect(values(args({ networks: [] }), "--network")).toEqual(["none"]);
		expect(values(list, "--mount")).toEqual([
			"type=bind,src=/h/w,dst=/workspace",
			"type=bind,src=/h/s,dst=/skills,readonly",
		]);
		expect(values(list, "--tmpfs")).toEqual(["/home/agent:uid=501,gid=20,mode=0700,size=64m"]);
	});
});

describe("envFile", () => {
	it("writes every value, and HOME when there is a home", () => {
		expect(envFile(SPEC)).toBe("HOME=/home/agent\nTOKEN=value-9d2\nEMPTY=\n");
	});
});
