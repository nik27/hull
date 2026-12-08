import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { type Spawn, taskFor, trigger } from "../../src/modules/triggers/issue.ts";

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
		if (file === "gh") return { status: 0, stdout: JSON.stringify(issue) };
		const at = args.indexOf("--context");
		const path = args[at + 1] as string;
		context = readFileSync(path, "utf8");
		dir = dirname(path);
		return { status: exit, stdout: "" };
	};
	return { spawn, calls, context: () => context, dir: () => dir };
}

describe("issue trigger", () => {
	it("builds the gh and hull arguments", () => {
		const h = harness();
		expect(trigger(["7"], h.spawn)).toBe(0);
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

	it("adds --deliver when given", () => {
		const h = harness();
		trigger(["7", "--deliver", "github"], h.spawn);
		expect(h.calls[1]?.args.slice(-2)).toEqual(["--deliver", "github"]);
	});

	it("refuses a bad number or arguments before anything runs", () => {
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
			expect(trigger(argv, h.spawn, (t) => errors.push(t))).toBe(1);
			expect(h.calls).toEqual([]);
			expect(errors).toHaveLength(1);
		}
	});

	it("keeps issue text out of every argument and in the context file only", () => {
		const h = harness();
		trigger(["7"], h.spawn);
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

	it("removes the temporary directory", () => {
		const h = harness();
		trigger(["7"], h.spawn);
		expect(existsSync(h.dir())).toBe(false);
	});

	it("passes hull's exit codes through", () => {
		for (const code of [0, 1, 2]) expect(trigger(["7"], harness(code).spawn)).toBe(code);
	});

	it("fails without running hull when gh output is unusable", () => {
		const calls: string[] = [];
		const bad: Spawn = (file) => {
			calls.push(file);
			return { status: 0, stdout: "not json" };
		};
		expect(trigger(["7"], bad)).toBe(1);
		expect(calls).toEqual(["gh"]);
		expect(trigger(["7"], harness(0, { number: 8, title: "t", url: "u", body: "" }).spawn)).toBe(1);
	});
});
