import { execFileSync } from "node:child_process";
import { describe, expect, inject, it } from "vitest";
import { agentImage, buildImage, DEFAULT_BASE } from "../../src/kernel/image.ts";
import { host, out } from "./support/containers.ts";

/** A base pinned by the digest it has now, as a repository would name it. */
function pinned(ref: string): string {
	out(["pull", "--quiet", ref]);
	return out(["image", "inspect", "--format", "{{index .RepoDigests 0}}", ref]);
}

/** Runs a shell line in the image, past its wall entrypoint. */
const sh = (image: string, line: string) =>
	out(["run", "--rm", "--network", "none", "--entrypoint", "sh", image, "-c", line]);

describe("the agent image", () => {
	it("has the pinned CLI and pnpm, git, an unreadable wall, and no root", () => {
		const image = inject("agentImageId");
		expect(sh(image, "claude --version").split(" ")[0]).toBe("2.1.331");
		expect(sh(image, "pnpm --version")).toBe("10.34.9");
		expect(sh(image, "git --version")).toMatch(/^git version /);
		expect(sh(image, "id -u; stat -c %a /usr/local/bin/hull-wall")).toBe("65534\n711");
	});

	it("is the same image when nothing changed", async () => {
		expect(await agentImage(await host.builder())).toBe(inject("agentImageId"));
	});

	it("gets the CLI over a Debian base without Node, and no pnpm", async () => {
		const id = await agentImage(await host.builder(), pinned("debian:bookworm-slim"));
		expect(sh(id, "claude --version").split(" ")[0]).toBe("2.1.331");
		expect(sh(id, "command -v pnpm || echo none")).toBe("none");
	}, 900_000);

	it("installs over a base with its own user, claude and pnpm", async () => {
		// A local base, so tagged rather than pinned: the layer is what is under test.
		const tag = "hull-test-base:own-user";
		const containerfile = `FROM ${DEFAULT_BASE}\nRUN ln -s /bin/true /usr/local/bin/claude && ln -s /bin/true /usr/local/bin/pnpm\nUSER node\n`;
		execFileSync("docker", ["build", "--quiet", "--tag", tag, "-"], { input: containerfile });
		const id = await buildImage(await host.builder(), tag);
		expect(sh(id, "claude --version; pnpm --version; id -u")).toMatch(
			/^2\.1\.331 .*\n10\.34\.9\n65534$/,
		);
	}, 900_000);

	it("is refused over a base that is not Debian or Ubuntu", async () => {
		await expect(agentImage(await host.builder(), pinned("alpine:3"))).rejects.toThrow(
			"the base image must be Debian or Ubuntu (found 'alpine')",
		);
	}, 900_000);
});
