#!/usr/bin/env node
import { setTimeout as sleep } from "node:timers/promises";
import { dockerEnv } from "../kernel/docker/cli.ts";
import { docker } from "../kernel/docker/docker.ts";
import { startOf } from "../kernel/docker/owner.ts";
import { runTask } from "../kernel/run.ts";
import { cli } from "./cli.ts";
import { doctor, hostProbes, render } from "./doctor.ts";

const env = { ...process.env };
// Read once, and gone from what any child of this process could inherit.
delete process.env.ANTHROPIC_API_KEY;
// A reader that went away, as `| head` does, does not end a run before it cleans up.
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
	doctor: () => {
		const checks = doctor(hostProbes());
		process.stdout.write(render(checks));
		return checks.every((check) => check.ok) ? 0 : 1;
	},
});
