import { describe, expect, it } from "vitest";
import {
	type ContainerRole,
	type ContainerSpec,
	checkSpec,
	type NetworkKind,
} from "../../src/kernel/docker/spec.ts";

const SPEC: ContainerSpec = {
	run: "r1",
	role: "agent",
	image: "fake",
	command: ["cat"],
	user: { uid: 1000, gid: 1000 },
	env: { A_1: "" },
	mounts: [{ host: "/tmp/a", container: "/workspace", readOnly: false }],
	home: { path: "/home/agent", sizeMb: 64 },
	networks: [],
	limits: { memoryMb: 64, cpus: 0.5, pids: 16, wallSeconds: 60 },
};
const check = (part: Partial<ContainerSpec>) => () => checkSpec({ ...SPEC, ...part });
const mount = (host: string, container = "/w") => [{ host, container, readOnly: false }];

describe("checkSpec", () => {
	it("returns a good spec", () => {
		expect(checkSpec(SPEC)).toBe(SPEC);
	});

	it.each(["", "UPPER", "-r", "a b", "x".repeat(64)])("refuses the run id %j", (run) => {
		expect(check({ run })).toThrow("run must be a run id");
	});

	it.each([0, -1, 1.5, Number.NaN])("refuses uid and gid %s, root above all", (id) => {
		expect(check({ user: { uid: id, gid: 1000 } })).toThrow("user.uid");
		expect(check({ user: { uid: 1000, gid: id } })).toThrow("user.gid");
	});

	it.each(["lower", "A-B", "1A", "", "A=B", "A".repeat(129)])("refuses the env name %j", (name) => {
		expect(check({ env: { [name]: "v" } })).toThrow("env has a name");
	});

	it.each(["a\nB=c", "a\rb", "a\0b", "x".repeat(32 * 1024 + 1)])(
		"refuses an env value that would end its line, without repeating it (%#)",
		(value) => {
			expect(check({ env: { SECRET: value } })).toThrow(/^env\.SECRET must/);
			expect(check({ env: { SECRET: value } })).not.toThrow(value);
		},
	);

	it.each(["relative", "/a,readonly", "/a:b", "/a\nb"])("refuses the mount path %j", (p) => {
		expect(check({ mounts: mount(p) })).toThrow("mounts[0].host");
		expect(check({ mounts: mount("/tmp/a", p) })).toThrow("mounts[0].container");
	});

	it("refuses a home whose path would carry tmpfs options", () => {
		expect(check({ home: { path: "/h:exec", sizeMb: 1 } })).toThrow("home.path");
	});

	it.each(["memoryMb", "cpus", "pids", "wallSeconds"] as const)("refuses a bad %s", (field) => {
		for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(check({ limits: { ...SPEC.limits, [field]: value } })).toThrow(`limits.${field}`);
		}
		if (field !== "cpus") {
			expect(check({ limits: { ...SPEC.limits, [field]: 1.5 } })).toThrow("whole number");
		}
	});

	const on = (kind: NetworkKind, ip?: string) => [
		{ network: { name: "n", kind, subnet: "10.232.0.0/29" }, ...(ip !== undefined && { ip }) },
	];

	it.each<[ContainerRole, NetworkKind[]]>([
		["setup", ["egress"]],
		["agent", ["sealed"]],
		["check", []],
		["peer", ["sealed", "egress"]],
	])("lets the role %s join %j and no other", (role, kinds) => {
		expect(check({ role, networks: [] })).not.toThrow();
		for (const kind of ["sealed", "egress"] as const) {
			const joining = expect(check({ role, networks: on(kind) }));
			if (kinds.includes(kind)) joining.not.toThrow();
			else joining.toThrow(`networks[0] must not be ${kind} for the role ${role}`);
		}
	});

	it("refuses a second network that is not for the role", () => {
		expect(check({ networks: [...on("sealed"), ...on("egress")] })).toThrow("networks[1] must not");
	});

	it("gives a fixed address to the peer only", () => {
		expect(check({ role: "peer", networks: on("sealed", "10.232.0.2") })).not.toThrow();
		expect(check({ role: "agent", networks: on("sealed", "10.232.0.2") })).toThrow(
			"networks[0].ip is only for the peer",
		);
		expect(check({ role: "setup", networks: on("egress", "10.232.0.2") })).toThrow(
			"networks[0].ip is only for the peer",
		);
	});

	it("takes a fraction of a CPU", () => {
		expect(check({ limits: { ...SPEC.limits, cpus: 0.25 } })).not.toThrow();
	});

	it.each([0, -1, 1.5, Number.NaN])(
		"refuses a home of %d MB, which tmpfs would not bound",
		(sizeMb) => {
			expect(check({ home: { path: "/home/agent", sizeMb } })).toThrow("home.sizeMb");
		},
	);
});
