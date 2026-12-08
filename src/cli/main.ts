#!/usr/bin/env node
import { doctor, hostProbes, render } from "./doctor.ts";

const [command] = process.argv.slice(2);
if (command === "doctor") {
	const checks = doctor(hostProbes());
	process.stdout.write(render(checks));
	process.exitCode = checks.every((check) => check.ok) ? 0 : 1;
} else {
	process.stderr.write("usage: hull doctor\n");
	process.exitCode = 1;
}
