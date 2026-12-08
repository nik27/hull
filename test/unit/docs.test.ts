import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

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
