import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { USAGE } from "../../src/cli/cli.ts";
import { FIELDS, SCHEMA } from "../../src/cli/json.ts";
import { MAX_TURNS } from "../../src/kernel/claude.ts";
import { DEFAULT_MODEL, RUN_WALL_MS, SPEND_CAP_USD } from "../../src/kernel/run.ts";
import { reference } from "./support/schema.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SKILL = "skills/add-module/SKILL.md";
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

/** Paths in backticks under the roots a module touches; templates (`<name>`) and globs skipped. */
function namedPaths(text: string): string[] {
	const paths = [...text.matchAll(/`([^`\s]+)`/g)].map((match) => match[1] ?? "");
	return paths.filter((p) => /^(src|test|skills|docs|examples)\//.test(p) && !/[<>*]/.test(p));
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

/** `hull` commands and flags in code that `USAGE` does not have. */
function unknownCommands(text: string): { commands: string[]; flags: string[]; unknown: string[] } {
	const lines = codeLines(text);
	const commands = lines.flatMap((line) =>
		[...line.matchAll(/\bhull ([a-z]+)/g)].map((m) => m[1] ?? ""),
	);
	const ours = lines.filter((line) => /\bhull [a-z]+/.test(line) || line.startsWith("--"));
	const flags = ours.flatMap((line) => line.match(/--[a-z][a-z-]*/g) ?? []);
	const unknown = [
		...commands.filter((c) => !USAGE.includes(`hull ${c}`)),
		...flags.filter((f) => !USAGE.includes(`[${f}`) && !USAGE.includes(` ${f}`)),
	];
	return { commands, flags, unknown };
}

const GUIDE = "docs/integrate.md";
const INTEGRATE = "skills/integrate/SKILL.md";

describe.each(["README.md", GUIDE, INTEGRATE])("%s", (file) => {
	const text = read(file);

	it("names only paths that exist", () => {
		const named = namedPaths(text);
		expect(named.length).toBeGreaterThan(0);
		expect(named.filter((p) => !existsSync(path.join(ROOT, p)))).toEqual([]);
	});

	it("names only hull commands and flags the CLI has", () => {
		const { commands, flags, unknown } = unknownCommands(text);
		expect(commands.length).toBeGreaterThan(0);
		expect(flags.length).toBeGreaterThan(0);
		expect(unknown).toEqual([]);
	});
});

describe("the integration guide", () => {
	const START = "<!-- schema:start -->\n";
	const END = "<!-- schema:end -->";

	/** The field list, as the guide prints it; nothing in it is written by hand. */
	function schemaReference(): string {
		const { run, show, stats, lines } = FIELDS;
		const section = (title: string, shape: Parameters<typeof reference>[0]) =>
			[`#### ${title}`, "", ...reference(shape), ""].join("\n");
		return [
			`Generated from the field list for schema ${SCHEMA}. Every key is always present.`,
			"",
			section("A run (`ls --json`, and `run` in `end`)", run),
			section("`show --json`: a run, and", { events: show.events }),
			section("`stats --json`", stats),
			...Object.entries(lines).map(([type, shape]) =>
				section(
					`Stream line \`${type}\``,
					type === "end" ? { ...shape, run: "a run, as above" } : shape,
				),
			),
		].join("\n");
	}

	it("has the schema reference the field list makes", () => {
		const guide = read(GUIDE);
		const from = guide.indexOf(START);
		const to = guide.indexOf(END);
		expect(from).toBeGreaterThan(-1);
		expect(to).toBeGreaterThan(from);
		const made = `${START}\n${schemaReference()}\n`;
		const now = guide.slice(from, to);
		if (process.env.UPDATE_FIXTURES === "1" && now !== made) {
			writeFileSync(path.join(ROOT, GUIDE), `${guide.slice(0, from)}${made}${guide.slice(to)}`);
			return;
		}
		expect(now, "the field list changed: run UPDATE_FIXTURES=1 pnpm fast").toBe(made);
	});

	it("the skill is named and points at the guide", () => {
		const skill = read(INTEGRATE);
		expect(skill).toMatch(/^---\nname: integrate\ndescription: .+\n---\n/);
		expect(skill).toContain(`\`${GUIDE}\``);
		expect(read("README.md")).toContain(`\`${GUIDE}\``);
	});
});

describe("README", () => {
	const readme = read("README.md");

	it("states the limits the code enforces", () => {
		expect(readme).toContain(`$${SPEND_CAP_USD} spend cap`);
		expect(readme).toContain(`${RUN_WALL_MS / 60_000}-minute wall`);
		expect(readme).toContain(`${MAX_TURNS} agent turns per call`);
		expect(readme).toContain(`(\`${DEFAULT_MODEL}\` by default)`);
		expect(readme).toContain("A pass is only as good as your tests.");
	});
});

/** The fenced block that holds `line`. */
const blockWith = (text: string, line: string) =>
	[...text.matchAll(FENCE)].map((m) => m[1] ?? "").find((block) => block.includes(line));

describe("the public docs", () => {
	const CONTRIBUTING = "CONTRIBUTING.md";
	const FILES = ["README.md", CONTRIBUTING, "SECURITY.md", "CODE_OF_CONDUCT.md", "CHANGELOG.md"];

	/** GitHub's anchor for a heading of plain words. */
	const anchors = (text: string) =>
		[...text.matchAll(/^#+ (.+)$/gm)].map((m) => (m[1] ?? "").toLowerCase().replace(/ /g, "-"));

	it.each(FILES)("%s links only to files and headings that exist", (file) => {
		const targets = [...read(file).matchAll(/\]\((?!https:)([^)]+)\)/g)].map((m) => m[1] ?? "");
		const broken = targets.filter((target) => {
			const [to = "", anchor] = target.split("#");
			const linked = to === "" ? file : to;
			if (!existsSync(path.join(ROOT, linked))) return true;
			return anchor !== undefined && !anchors(read(linked)).includes(anchor);
		});
		expect(broken).toEqual([]);
	});

	it.each(FILES)("%s names only hull commands and flags the CLI has", (file) => {
		expect(unknownCommands(read(file)).unknown).toEqual([]);
	});

	it("README installs with Homebrew first, and from a clone as CONTRIBUTING.md does", () => {
		const readme = read("README.md");
		const brew = readme.indexOf("brew install nik27/tap/hull");
		expect(brew).toBeGreaterThan(-1);
		expect(brew).toBeLessThan(readme.indexOf("git clone"));
		const clone = blockWith(readme, "git clone");
		expect(clone).toContain("pnpm link --global");
		expect(blockWith(read(CONTRIBUTING), "git clone")).toBe(clone);
	});

	it("CONTRIBUTING.md names only paths and package scripts that exist", () => {
		const text = read(CONTRIBUTING);
		const named = namedPaths(text);
		expect(named.length).toBeGreaterThan(0);
		expect(named.filter((p) => !existsSync(path.join(ROOT, p)))).toEqual([]);
		const { scripts } = JSON.parse(read("package.json"));
		const used = codeLines(text).flatMap((line) => line.match(/^pnpm ([a-z]+)/)?.[1] ?? []);
		expect(used).toEqual(expect.arrayContaining(["fast", "verify"]));
		const own = ["install", "link", "setup"];
		expect(used.filter((name) => !own.includes(name) && !(name in scripts))).toEqual([]);
	});

	it("SECURITY.md sends a report to GitHub's private form", () => {
		expect(read("SECURITY.md")).toContain("https://github.com/nik27/hull/security/advisories/new");
	});

	it("CHANGELOG.md has a section for the packaged version", () => {
		const { version } = JSON.parse(read("package.json"));
		const versions = [...read("CHANGELOG.md").matchAll(/^## (\S+)$/gm)].map((m) => m[1]);
		expect(versions).toContain(version);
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
