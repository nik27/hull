import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NODE_RANGE, supportedNode } from "../../src/cli/node.ts";
import { packageVersion } from "../../src/cli/version.ts";

const pkg = JSON.parse(readFileSync(path.join(import.meta.dirname, "../../package.json"), "utf8"));

describe("packageVersion", () => {
	it("reads hull's own package.json", () => {
		expect(packageVersion()).toBe(pkg.version);
	});

	it("refuses a package.json without a version", () => {
		const file = path.join(mkdtempSync(path.join(tmpdir(), "hull-version-")), "package.json");
		writeFileSync(file, "{}");
		expect(() => packageVersion(file)).toThrow(/no version/);
	});
});

describe("supportedNode", () => {
	it.each([
		["v26.13.0", true],
		["26.15.1", true],
		["v26.12.9", false],
		["v27.0.0", false],
		["v22.19.0", false],
		["", false],
	])("%s → %s", (version, ok) => {
		expect(supportedNode(version)).toBe(ok);
	});

	it("matches package.json engines", () => {
		expect(pkg.engines.node).toBe(NODE_RANGE);
	});
});
