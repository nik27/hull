import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { type DockerRunner, dockerEnv } from "../../src/kernel/docker/cli.ts";
import { docker } from "../../src/kernel/docker/docker.ts";
import { assertEngine } from "../../src/kernel/docker/engine.ts";
import { removeContainers } from "../../src/kernel/docker/leftovers.ts";
import {
	addressIn,
	createNetwork,
	networkArgs,
	PEER_OFFSET,
	subnetAt,
} from "../../src/kernel/docker/networks.ts";
import { ownerIsDead, ownerOf, procStart, startOf } from "../../src/kernel/docker/owner.ts";
import { tempDir } from "./support/repo.ts";

const ok = { code: 0, stdout: "", stderr: "" };

it("gives the docker CLI only what it reads, never a key", () => {
	const env = dockerEnv({
		PATH: "/bin",
		DOCKER_HOST: "unix:///d.sock",
		ANTHROPIC_API_KEY: "sk-ant-secret",
		CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
		HTTPS_PROXY: "http://p",
	});
	expect(env).toEqual({ PATH: "/bin", DOCKER_HOST: "unix:///d.sock" });
});

describe("assertEngine", () => {
	const engine =
		(version: string): DockerRunner =>
		async () => ({ ...ok, stdout: `${version}\n` });

	it.each(["28.0.0", "29.10.1"])("accepts %s", async (version) => {
		await assertEngine(engine(version));
	});

	it.each(["27.5.1", "", "dev", "v28.0.0"])("refuses %j", async (version) => {
		await expect(assertEngine(engine(version))).rejects.toThrow("Docker Engine 28");
	});
});

describe("removeContainers", () => {
	const answers = (...results: Array<Partial<typeof ok>>) => {
		const calls: string[][] = [];
		const runner: DockerRunner = async (args) => {
			calls.push([...args]);
			return { ...ok, ...results[calls.length - 1] };
		};
		return { runner, calls };
	};
	const inProgress = { code: 1, stderr: "Error: removal of container x is already in progress" };
	const noSuch = { code: 1, stderr: "Error: No such container: x" };

	it("takes one that is already gone as removed", async () => {
		const { runner, calls } = answers(noSuch);
		await removeContainers(runner, ["x"]);
		expect(calls).toHaveLength(1);
	});

	it("waits for a removal in progress to finish", async () => {
		const { runner, calls } = answers(inProgress, ok, {
			code: 1,
			stderr: "Error: No such object: x",
		});
		await removeContainers(runner, ["x"]);
		expect(calls.map((args) => args[0])).toEqual(["rm", "container", "container"]);
	});

	it("throws for any other failure", async () => {
		const { runner } = answers({ code: 1, stderr: "Cannot connect to the Docker daemon" });
		await expect(removeContainers(runner, ["x"])).rejects.toThrow();
	});
});

describe("networks", () => {
	it("seals by no route and no host address; keeps egress peers apart", () => {
		const sealed = networkArgs("r1", "sealed", "n", "10.232.0.0/29", "o");
		expect(sealed).toContain("--internal");
		expect(sealed).toContain("com.docker.network.bridge.gateway_mode_ipv4=isolated");
		expect(sealed).toContain("--ipv6=false");
		const egress = networkArgs("r1", "egress", "n", "10.232.0.0/29", "o");
		expect(egress).not.toContain("--internal");
		expect(egress).toContain("com.docker.network.bridge.enable_icc=false");
	});

	it("keeps the peer's address out of what Docker hands to steps", () => {
		const sealed = networkArgs("r1", "sealed", "n", "10.232.1.8/29", "o");
		// 12 to 15; the peer's is 10.
		expect(sealed[sealed.indexOf("--ip-range") + 1]).toBe("10.232.1.12/30");
		expect(addressIn("10.232.1.8/29", PEER_OFFSET)).toBe("10.232.1.10");
		expect(networkArgs("r1", "egress", "n", "10.232.1.8/29", "o")).not.toContain("--ip-range");
	});

	it("walks 10.232.0.0/16 in /29s, and gives their addresses", () => {
		expect(subnetAt(33)).toBe("10.232.1.8/29");
		expect(subnetAt(8192)).toBe("10.232.0.0/29");
		expect(addressIn("10.232.255.248/29", 6)).toBe("10.232.255.254");
		expect(() => addressIn("10.232.0.0/29", 7)).toThrow(RangeError);
	});

	it("tries the next subnet while pools overlap, and gives up on anything else", async () => {
		const tried: string[] = [];
		const runner: DockerRunner = async (args) => {
			tried.push(args[args.indexOf("--subnet") + 1] ?? "");
			return tried.length < 3 ? { ...ok, code: 1, stderr: "Pool overlaps" } : ok;
		};
		expect((await createNetwork(runner, "r1", "sealed", "o", 8191)).subnet).toBe("10.232.0.8/29");
		const denied: DockerRunner = async () => ({ ...ok, code: 1, stderr: "denied" });
		await expect(createNetwork(denied, "r1", "egress", "o", 0)).rejects.toThrow("denied");
	});
});

describe("owners", () => {
	const start = (pid: number) => ({ 7: "aaa", 8: undefined })[pid as 7 | 8];

	it("names a process by pid and start, and judges only what it can read", () => {
		expect(ownerOf(7, start)).toBe("7.aaa");
		expect(() => ownerOf(8, start)).toThrow("could not be read");
		expect(ownerIsDead("7.aaa", start)).toBe(false);
		expect(ownerIsDead("7.bbb", start)).toBe(true);
		expect(ownerIsDead("8.aaa", start)).toBe(true);
		for (const owner of ["", "9", "0.aaa", "x.aaa"]) expect(ownerIsDead(owner, start)).toBe(false);
	});

	it("knows this process, and that a free pid is gone", () => {
		const mine = ownerOf(process.pid);
		expect(ownerIsDead(mine)).toBe(false);
		expect(ownerIsDead(`${process.pid}.000000000000`)).toBe(true);
		expect(startOf(2 ** 22 + 5)).toBeUndefined();
	});

	it("takes a process for gone only when kill(pid, 0) says ESRCH", () => {
		const psFails = () => {
			throw new Error("fork failed");
		};
		const errno = (code: string) => () => {
			throw Object.assign(new Error(code), { code });
		};
		const alive = () => {};
		expect(startOf(7, psFails, errno("ESRCH"))).toBeUndefined();
		expect(startOf(7, () => "", errno("ESRCH"))).toBeUndefined();
		expect(() => startOf(7, psFails, alive)).toThrow("could not be read");
		expect(() => startOf(7, () => "\n", alive)).toThrow("could not be read");
		expect(() => startOf(7, psFails, errno("EPERM"))).toThrow("could not be read");
		expect(startOf(7, () => "Tue Dec  8 10:00:00 2026\n", errno("ESRCH"))).toMatch(
			/^[0-9a-f]{12}$/,
		);
	});

	describe("on Linux", () => {
		const BOOT = "d307af04-6caa-4d75-9274-a8793898c83e\n";
		const files = (ticks: string, boot = BOOT, name = "node"): Record<string, string> => ({
			"/proc/sys/kernel/random/boot_id": boot,
			"/proc/7/stat": `7 (${name}) S 1 7 7 0 -1 4194560 900 0 0 0 5 2 0 0 20 0 11 0 ${ticks} 1000 200\n`,
		});
		const proc = (found: Record<string, string>) => (file: string) => {
			const text = found[file];
			if (text === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			return text;
		};
		/** A live pid 7, with these files to read. */
		const alive = (found: Record<string, string>) => (pid: number) =>
			startOf(
				pid,
				(one) => procStart(one, proc(found)),
				() => {},
			);

		it("reads a start from the boot and its ticks, whatever the process is called", () => {
			const start = "d307af04-6caa-4d75-9274-a8793898c83e 28160720";
			expect(procStart(7, proc(files("28160720")))).toBe(start);
			expect(procStart(7, proc(files("28160720", BOOT, "a) S 1 (b c")))).toBe(start);
		});

		it("tells a reused pid apart, in this boot and after another", () => {
			const owner = ownerOf(7, alive(files("28160720")));
			expect(ownerIsDead(owner, alive(files("28160720")))).toBe(false);
			expect(ownerIsDead(owner, alive(files("28160721")))).toBe(true);
			expect(ownerIsDead(owner, alive(files("28160720", "another-boot\n")))).toBe(true);
		});

		it("never judges dead a live process it can't read", () => {
			const whole = files("1");
			const boot = "/proc/sys/kernel/random/boot_id";
			const unreadable: Record<string, string>[] = [
				{ [boot]: whole[boot] as string },
				{ "/proc/7/stat": whole["/proc/7/stat"] as string },
				files("1", "\n"),
				files("x"),
				{ ...whole, "/proc/7/stat": "" },
			];
			for (const found of unreadable) {
				expect(() => alive(found)(7)).toThrow("could not be read");
				expect(ownerIsDead("7.aaa", alive(found))).toBe(false);
			}
		});

		it.runIf(process.platform === "linux")("reads this process from /proc", () => {
			expect(procStart(process.pid)).toMatch(/^[0-9a-f-]{36} \d+$/);
			expect(procStart(process.pid)).toBe(procStart(process.pid));
		});
	});

	it("never judges dead an owner whose ps failed on a live or hidden process", () => {
		const read = (signal: () => void) => (pid: number) =>
			startOf(
				pid,
				() => {
					throw new Error("ps failed");
				},
				signal,
			);
		expect(
			ownerIsDead(
				"7.aaa",
				read(() => {}),
			),
		).toBe(false);
		const eperm = () => {
			throw Object.assign(new Error("EPERM"), { code: "EPERM" });
		};
		expect(ownerIsDead("7.aaa", read(eperm))).toBe(false);
		const esrch = () => {
			throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
		};
		expect(ownerIsDead("7.aaa", read(esrch))).toBe(true);
	});
});

describe("the daemon", () => {
	const dir = tempDir("hull-docker-");
	beforeEach(() => {
		writeFileSync(path.join(dir(), "host"), "unix:///a.sock");
		// Records how it was run; its current context is the one in the file.
		const script = `#!/bin/sh
echo "$DOCKER_HOST|$DOCKER_CONFIG|$DOCKER_BUILDKIT $*" >> "${dir()}/calls"
case "$1" in
	context) cat "${dir()}/host";;
	version) echo \${VERSION:-29.0.0};;
esac
`;
		writeFileSync(path.join(dir(), "docker"), script);
		chmodSync(path.join(dir(), "docker"), 0o755);
	});

	const calls = () => readFileSync(path.join(dir(), "calls"), "utf8").trimEnd().split("\n");
	const make = (env: Record<string, string> = {}) =>
		docker({
			env: { PATH: `${dir()}:${process.env.PATH}`, DOCKER_CONFIG: "/mine", ...env },
			owner: "1.a",
		});

	it("is asked for once; later commands go to it, without the CLI's config but for builds", async () => {
		const d = make();
		await d.createNetwork("r1", "sealed");
		writeFileSync(path.join(dir(), "host"), "unix:///b.sock");
		await d.removeRun("r1");
		await (await d.builder())(["build", "."]);
		const [first, ...rest] = calls();
		expect(first).toMatch(/^\|\/mine\| context inspect/);
		expect(rest.filter((c) => !c.startsWith("unix:///a.sock|/var/empty/hull| "))).toEqual([
			"unix:///a.sock|/mine|1 build .",
		]);
	});

	it("makes nothing on an old Engine, but can still clean up", async () => {
		writeFileSync(
			path.join(dir(), "docker"),
			`#!/bin/sh\n[ "$1" = context ] && cat "${dir()}/host"\n[ "$1" = version ] && echo 27.5.1\nexit 0\n`,
		);
		const d = make();
		await expect(d.createNetwork("r1", "sealed")).rejects.toThrow("Docker Engine 28");
		await d.removeRun("r1");
	});
});
