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
		expect(ok({})).toEqual({ docker: true, buildx: true, git: true, node: true });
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
		expect(render(checks).split("\n").filter(Boolean)).toHaveLength(4);
	});
});
