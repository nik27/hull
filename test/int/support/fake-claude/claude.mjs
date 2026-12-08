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

const event = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const success = () =>
	event({
		type: "result",
		subtype: "success",
		is_error: false,
		terminal_reason: "completed",
		num_turns: 1,
		result: "fake done",
		total_cost_usd: 0,
	});

// As the reviewer: `review.write` lands in a workspace that is thrown away; `review.findings` (or
// `review.raw`, as written) is the review. No review given means a clean one.
if (/<<<HULL-[0-9a-f]+ BEGIN patch>>>/.test(prompt)) {
	const review = script.review ?? {};
	for (const [file, text] of Object.entries(review.write ?? {})) writeFileSync(file, text);
	if (review.raw !== null) {
		const text = review.raw ?? JSON.stringify({ findings: review.findings ?? [] });
		writeFileSync("/hull/out/review.json", text);
	}
	event({ type: "system", subtype: "init", session_id: "fake" });
	success();
	process.exit(0);
}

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
// Names only, and the proxy: no value that could be a secret.
if (script.envNames) {
	const names = Object.keys(process.env).sort();
	writeFileSync(script.envNames, JSON.stringify({ names, proxy: process.env.HTTPS_PROXY ?? null }));
}
const token = process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "";
// Plants the subscription token, as an agent leaking it would.
if (script.leak) {
	const { file, encode } = script.leak;
	writeFileSync(file, encode === "base64" ? Buffer.from(`T=${token}`).toString("base64") : token);
}
// A retry's brief holds the last verify failure; `retry` is what the fake does then.
const failure = /<<<HULL-[0-9a-f]+ BEGIN verify failure>>>\n([\s\S]*?)\n<<<HULL-/.exec(prompt);
if (failure && script.retry) {
	if (script.retry.feedbackTo) writeFileSync(script.retry.feedbackTo, failure[1]);
	Object.assign(script, { write: script.retry.write ?? {} });
}
// A fix round's brief holds the review's findings; `fix` is what the fake does then.
const finding = /<<<HULL-[0-9a-f]+ BEGIN finding 1>>>\n([\s\S]*?)\n<<<HULL-/.exec(prompt);
if (finding && script.fix) {
	if (script.fix.findingTo) writeFileSync(script.fix.findingTo, finding[1]);
	Object.assign(script, {
		write: script.fix.write ?? {},
		report: script.fix.report ?? script.report,
	});
}
for (const [file, text] of Object.entries(script.write ?? {})) {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, text);
}
for (const file of script.remove ?? []) rmSync(file, { recursive: true, force: true });
if (script.report !== undefined) {
	writeFileSync("/hull/out/report.json", script.report.replaceAll("$TOKEN", token));
}
if (script.sleep) await new Promise((resolve) => setTimeout(resolve, script.sleep * 1000));

event({ type: "system", subtype: "init", session_id: "fake" });
event(
	script.apiError
		? {
				type: "result",
				subtype: "success",
				is_error: true,
				terminal_reason: "completed",
				api_error_status: script.apiError,
				num_turns: 1,
				result: `API Error: ${script.apiError}`,
				total_cost_usd: 0,
			}
		: script.turnCap
			? {
					type: "result",
					subtype: "error_max_turns",
					is_error: true,
					terminal_reason: "max_turns",
					num_turns: 201,
					result: "Reached maximum number of turns (200)",
					total_cost_usd: 0,
				}
			: {
					type: "result",
					subtype: "success",
					is_error: false,
					terminal_reason: "completed",
					num_turns: 1,
					result: "fake done",
					total_cost_usd: 0,
				},
);
// The real CLI exits non-zero at the turn cap.
if (script.turnCap || script.apiError) process.exitCode = 1;
