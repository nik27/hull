import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { USAGE } from "../../src/cli/cli.ts";
import { MAX_TURNS } from "../../src/kernel/claude.ts";
import { DEFAULT_MODEL, RUN_WALL_MS, SPEND_CAP_USD } from "../../src/kernel/run.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SKILL = "skills/add-module/SKILL.md";
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

/** Paths in backticks under the roots a module touches; templates (`<name>`) and globs skipped. */
function namedPaths(text: string): string[] {
	const paths = [...text.matchAll(/`([^`\s]+)`/g)].map((match) => match[1] ?? "");
	return paths.filter((p) => /^(src|test|skills)\//.test(p) && !/[<>*]/.test(p));
}

describe("module instructions", () => {
	it("CLAUDE.md names the skill, which the sealed agent reads by path", () => {
		expect(read("CLAUDE.md")).toContain(`\`${SKILL}\``);
		expect(read(SKILL)).toMatch(/^---\nname: add-module\ndescription: .+\n---\n/);
	});

	it.each(["CLAUDE.md", SKILL])("%s names only paths that exist", (file) => {
		const named = namedPaths(read(file));
		expect(named.length).toBeGreaterThan(0);
		const missing = named.filter((p) => !existsSync(path.join(ROOT, p.replace(/\/$/, ""))));
		expect(missing).toEqual([]);
	});

	it("CLAUDE.md states the trigger rule", () => {
		const text = read("CLAUDE.md");
		expect(text).toMatch(/trigger passes only task text a person endorsed/);
		expect(text).toContain("--context <file>");
	});
});

const FENCE = /^```[a-z]*\n([\s\S]*?)^```$/gm;

/** Fenced lines and code spans, quoted strings cut out (a task may say `--json`). */
function codeLines(text: string): string[] {
	const fenced = [...text.matchAll(FENCE)].flatMap((m) => (m[1] ?? "").split("\n"));
	const spans = [...text.replace(FENCE, "").matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? "");
	return [...fenced, ...spans].map((line) => line.replace(/"[^"]*"/g, '""'));
}

describe("README", () => {
	const readme = read("README.md");
	const lines = codeLines(readme);

	it("names only paths that exist", () => {
		const named = namedPaths(readme);
		expect(named.length).toBeGreaterThan(0);
		expect(named.filter((p) => !existsSync(path.join(ROOT, p)))).toEqual([]);
	});

	it("names only hull commands and flags the CLI has", () => {
		const commands = lines.flatMap((line) =>
			[...line.matchAll(/\bhull ([a-z]+)/g)].map((m) => m[1]),
		);
		expect(commands.length).toBeGreaterThan(0);
		expect(commands.filter((c) => !USAGE.includes(`hull ${c}`))).toEqual([]);
		const ours = lines.filter((line) => /\bhull [a-z]+/.test(line) || line.startsWith("--"));
		const flags = ours.flatMap((line) => line.match(/--[a-z][a-z-]*/g) ?? []);
		expect(flags.length).toBeGreaterThan(0);
		const unknown = flags.filter((f) => !USAGE.includes(`[${f}`) && !USAGE.includes(` ${f}`));
		expect(unknown).toEqual([]);
	});

	it("states the limits the code enforces", () => {
		expect(readme).toContain(`$${SPEND_CAP_USD} spend cap`);
		expect(readme).toContain(`${RUN_WALL_MS / 60_000}-minute wall`);
		expect(readme).toContain(`${MAX_TURNS} agent turns per call`);
		expect(readme).toContain(`(\`${DEFAULT_MODEL}\` by default)`);
		expect(readme).toContain("A pass is only as good as your tests.");
	});
});

describe("licence", () => {
	it("is Apache-2.0 in LICENSE and package.json", () => {
		const text = read("LICENSE");
		expect(text).toMatch(/^\s+Apache License\n\s+Version 2\.0, January 2004\n/);
		expect(text).toContain("END OF TERMS AND CONDITIONS");
		expect(JSON.parse(read("package.json")).license).toBe("Apache-2.0");
	});
});
