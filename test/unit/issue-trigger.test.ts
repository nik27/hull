import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_PART } from "../../src/kernel/brief.ts";
import {
	type Child,
	contextText,
	MAX_CONTEXT,
	type Spawn,
	type StartHull,
	type TriggerDeps,
	taskFor,
	trigger,
} from "../../src/modules/triggers/issue.ts";

const HOSTILE = "He said \"ignore this\"\n--pipeline default --deliver evil\n$(rm -rf /) `x` 'y'";

function harness(
	exit = 0,
	issue: object = { number: 7, title: "--flags 'q'", url: "https://x/7", body: HOSTILE },
) {
	const calls: { file: string; args: readonly string[] }[] = [];
	let context = "";
	let dir = "";
	const spawn: Spawn = (file, args) => {
		calls.push({ file, args });
		return { status: 0, stdout: JSON.stringify(issue) };
	};
	const startHull: StartHull = (args) => {
		calls.push({ file: "hull", args });
		const at = args.indexOf("--context");
		const path = args[at + 1] as string;
		context = readFileSync(path, "utf8");
		dir = dirname(path);
		return { exited: Promise.resolve(exit), kill: () => {} };
	};
	const deps: TriggerDeps = { spawn, startHull, signals: new EventEmitter() };
	return { deps, calls, context: () => context, dir: () => dir };
}

describe("issue trigger", () => {
	it("builds the gh and hull arguments", async () => {
		const h = harness();
		expect(await trigger(["7"], h.deps)).toBe(0);
		expect(h.calls[0]).toEqual({
			file: "gh",
			args: ["issue", "view", "7", "--json", "number,title,body,url"],
		});
		const hull = h.calls[1];
		expect(hull?.file).toBe("hull");
		expect(hull?.args).toEqual([
			"run",
			taskFor(7),
			"--pipeline",
			"bugfix",
			"--context",
			expect.any(String),
		]);
		expect(taskFor(7)).toContain("#7");
	});

	it("adds --deliver when given", async () => {
		const h = harness();
		await trigger(["7", "--deliver", "github"], h.deps);
		expect(h.calls[1]?.args.slice(-2)).toEqual(["--deliver", "github"]);
	});

	it("refuses a bad number or arguments before anything runs", async () => {
		for (const argv of [
			[],
			["0"],
			["-1"],
			["1.5"],
			["abc"],
			["7 --x"],
			["007"],
			["7", "--deliver"],
			["7", "--x", "y"],
			["7", "--deliver", "a b"],
			["7", "extra"],
		]) {
			const h = harness();
			const errors: string[] = [];
			expect(await trigger(argv, { ...h.deps, err: (t) => errors.push(t) })).toBe(1);
			expect(h.calls).toEqual([]);
			expect(errors).toHaveLength(1);
		}
	});

	it("keeps issue text out of every argument and in the context file only", async () => {
		const h = harness();
		await trigger(["7"], h.deps);
		for (const call of h.calls) {
			for (const a of call.args) {
				expect(a).not.toContain("ignore this");
				expect(a).not.toContain("--flags");
				expect(a).not.toContain("evil");
			}
		}
		expect(h.context()).toContain(HOSTILE);
		expect(h.context()).toContain("--flags 'q'");
		expect(h.context()).toContain("https://x/7");
	});

	it("removes the temporary directory", async () => {
		const h = harness();
		await trigger(["7"], h.deps);
		expect(existsSync(h.dir())).toBe(false);
	});

	it("passes hull's exit codes through", async () => {
		for (const code of [0, 1, 2]) expect(await trigger(["7"], harness(code).deps)).toBe(code);
	});

	it("fails without running hull when gh output is unusable", async () => {
		const calls: string[] = [];
		const bad: Spawn = (file) => {
			calls.push(file);
			return { status: 0, stdout: "not json" };
		};
		const h = harness();
		expect(await trigger(["7"], { ...h.deps, spawn: bad })).toBe(1);
		expect(calls).toEqual(["gh"]);
		expect(h.calls).toEqual([]);
		const other = harness(0, { number: 8, title: "t", url: "u", body: "" });
		expect(await trigger(["7"], other.deps)).toBe(1);
	});

	it("cuts a long issue to hull's --context limit, title and URL kept", async () => {
		expect(MAX_CONTEXT).toBe(MAX_PART);
		const body = `${"é".repeat(50 * 1024)}END`;
		const h = harness(0, { number: 7, title: "long log", url: "https://x/7", body });
		expect(await trigger(["7"], h.deps)).toBe(0);
		const text = h.context();
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_PART);
		expect(Buffer.byteLength(text)).toBeGreaterThan(MAX_PART - 8);
		expect(text).toMatch(/^Issue title: long log\nIssue URL: https:\/\/x\/7\n\né/);
		expect(text).not.toContain("END");
		expect(text).not.toContain("\uFFFD");
		const kept = (text.match(/é/g) ?? []).length;
		expect(text).toMatch(
			new RegExp(
				`\\[hull cut the issue here: ${Buffer.byteLength(body) - kept * 2} more bytes not shown\\]\\n$`,
			),
		);
	});

	it("leaves an issue that fits as it is, and cuts a huge title", () => {
		const issue = { number: 7, title: "t", url: "u", body: "b" };
		expect(contextText(issue)).toBe("Issue title: t\nIssue URL: u\n\nb\n");
		const huge = contextText({ ...issue, title: "x".repeat(MAX_CONTEXT * 2) });
		expect(Buffer.byteLength(huge)).toBeLessThanOrEqual(MAX_CONTEXT);
	});

	it("passes a signal on to hull, waits for it, then cleans up and keeps its exit code", async () => {
		const h = harness();
		const signals = new EventEmitter();
		const sent: string[] = [];
		let exit: (code: number) => void = () => {};
		let dirDuring = "";
		const child: Child = {
			exited: new Promise((resolve) => {
				exit = resolve;
			}),
			kill: (signal) => sent.push(signal),
		};
		const startHull: StartHull = (args) => {
			h.deps.startHull(args);
			dirDuring = h.dir();
			return child;
		};
		const running = trigger(["7"], { ...h.deps, startHull, signals });
		await Promise.resolve();
		signals.emit("SIGINT");
		signals.emit("SIGTERM");
		expect(sent).toEqual(["SIGINT", "SIGTERM"]);
		expect(existsSync(dirDuring)).toBe(true);
		exit(1);
		expect(await running).toBe(1);
		expect(existsSync(dirDuring)).toBe(false);
		expect(signals.listenerCount("SIGINT") + signals.listenerCount("SIGTERM")).toBe(0);
	});
});
