import { describe, expect, it } from "vitest";
import { doctor, type Probes, render } from "../../src/cli/doctor.ts";

const GOOD: Probes = {
	docker: () => "29.10.1\n",
	buildx: () => "github.com/docker/buildx v0.39.0 360040a",
	git: () => "git version 2.56.1\n",
	node: () => "v26.13.1",
};
const ok = (probes: Partial<Probes>) =>
	Object.fromEntries(doctor({ ...GOOD, ...probes }).map((c) => [c.name, c.ok]));

describe("doctor", () => {
	it("passes a good machine", () => {
		expect(ok({})).toEqual({ docker: true, buildx: true, git: true, node: true, key: true });
	});

	it.each<[Partial<Probes>, string]>([
		[{ docker: () => "27.5.1" }, "docker"],
		[{ buildx: () => "docker: 'buildx' is not a docker command." }, "buildx"],
		[{ git: () => "git version 2.39.5 (Apple Git-154)" }, "git"],
		[{ node: () => "v26.12.0" }, "node"],
		[{ node: () => "v27.0.0" }, "node"],
	])("fails %o", (probes, name) => {
		expect(ok(probes)[name]).toBe(false);
	});

	it("names the running Node's path and the range it needs", () => {
		const node = doctor({
			...GOOD,
			node: () => "v22.19.0 /Users/me/.asdf/installs/nodejs/22.19.0/bin/node",
		}).find((c) => c.name === "node");
		expect(node).toEqual({
			name: "node",
			ok: false,
			detail: "v22.19.0 at /Users/me/.asdf/installs/nodejs/22.19.0/bin/node (needs >=26.13 <27)",
		});
		expect(doctor({ ...GOOD, node: () => "v26.15.1 /opt/homebrew/opt/node/bin/node" })[3]?.ok).toBe(
			true,
		);
	});

	it("fails a probe that throws with its first line, and renders one line per check", () => {
		const docker = () => {
			throw new Error("Cannot connect to the Docker daemon\nmore");
		};
		const checks = doctor({ ...GOOD, docker });
		expect(checks[0]).toEqual({
			name: "docker",
			ok: false,
			detail: "Cannot connect to the Docker daemon",
		});
		expect(render(checks)).toMatch(/^FAIL {2}docker/);
		expect(render(checks).split("\n").filter(Boolean)).toHaveLength(5);
	});

	it("fails a key with whitespace, passes a clean or absent one", () => {
		const key = (value?: string) => doctor(GOOD, value).find((c) => c.name === "key");
		expect(key("sk-ant-api03-x\n")).toMatchObject({
			ok: false,
			detail: expect.stringMatching(/whitespace/),
		});
		expect(key("sk-ant api03")).toMatchObject({ ok: false });
		expect(key("sk-ant-api03-x")).toEqual({
			name: "key",
			ok: true,
			detail: "ANTHROPIC_API_KEY set",
		});
		expect(key(undefined)).toMatchObject({ ok: true, detail: expect.stringMatching(/not set/) });
		expect(render(doctor(GOOD, "a b"))).not.toContain("a b");
	});
});
