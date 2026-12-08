#!/usr/bin/env node
// Stands in for Claude Code in tests: does what the `FAKE:{…}` line of its prompt says, and prints
// a stream like the real one.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import path from "node:path";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString("utf8");
const line = prompt.split("\n").find((l) => l.startsWith("FAKE:"));
const script = line ? JSON.parse(line.slice(5)) : {};

const reaches = (host, port) =>
	new Promise((resolve) => {
		const socket = connect({ host, port, timeout: 2000 });
		socket.on("connect", () => resolve(true) || socket.destroy());
		socket.on("error", () => resolve(false));
		socket.on("timeout", () => resolve(false) || socket.destroy());
	});

if (script.probe) {
	const base = process.env.ANTHROPIC_BASE_URL;
	const hello = await fetch(`${base}/api/hello`, { method: "HEAD" }).then(
		(r) => r.status,
		() => 0,
	);
	const seen = {
		argv: process.argv.slice(2),
		env: process.env,
		cwd: process.cwd(),
		prompt,
		hello,
		internet: await reaches("1.1.1.1", 443),
	};
	writeFileSync("/hull/out/seen.json", JSON.stringify(seen));
}
for (const [file, text] of Object.entries(script.write ?? {})) {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, text);
}
for (const file of script.remove ?? []) rmSync(file, { recursive: true, force: true });
if (script.report !== undefined) writeFileSync("/hull/out/report.json", script.report);
if (script.sleep) await new Promise((resolve) => setTimeout(resolve, script.sleep * 1000));

const event = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
event({ type: "system", subtype: "init", session_id: "fake" });
event({
	type: "result",
	subtype: "success",
	is_error: false,
	terminal_reason: "completed",
	num_turns: 1,
	result: "fake done",
	total_cost_usd: 0,
});
