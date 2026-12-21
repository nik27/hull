#!/usr/bin/env node
import { setTimeout as sleep } from "node:timers/promises";
import { dockerEnv } from "../kernel/docker/cli.ts";
import { docker } from "../kernel/docker/docker.ts";
import { startOf } from "../kernel/docker/owner.ts";
import { GITHUB } from "../kernel/github.ts";
import { runTask } from "../kernel/run.ts";
import { cli } from "./cli.ts";
import { doctor, hostProbes, render } from "./doctor.ts";
import { packageVersion } from "./version.ts";

const env = { ...process.env };
// Read once, then removed so no child process inherits it.
delete process.env.ANTHROPIC_API_KEY;
delete process.env.GH_TOKEN;
delete process.env.GITHUB_TOKEN;
// A closed reader (`| head`) must not end a run before it cleans up.
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

process.exitCode = await cli(process.argv.slice(2), {
	env,
	cwd: process.cwd(),
	out: (text) => process.stdout.write(text),
	err: (text) => process.stderr.write(text),
	docker: () => docker({ env: dockerEnv(env) }),
	runTask,
	signals: process,
	startOf,
	kill: (pid, signal) => process.kill(pid, signal),
	sleep: (ms) => sleep(ms),
	now: () => performance.now(),
	pid: process.pid,
	user: { uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 },
	github: GITHUB,
	version: () => packageVersion(),
	node: { version: process.version, path: process.execPath },
	doctor: () => {
		const checks = doctor(hostProbes(), env.ANTHROPIC_API_KEY);
		process.stdout.write(render(checks));
		return checks.every((check) => check.ok) ? 0 : 1;
	},
});
