import { symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	type Finding,
	MAX_FINDINGS,
	parseReview,
	readReview,
	repoPath,
	weigh,
} from "../../src/kernel/review.ts";
import { tempDir } from "./support/repo.ts";

const parse = (value: unknown) => parseReview(Buffer.from(JSON.stringify(value)));
const one = (part: object = {}) => ({ severity: "blocking", title: "t", detail: "d", ...part });

describe("parseReview", () => {
	it("keeps valid findings, text cleaned", () => {
		expect(
			parse({ findings: [one({ title: "off‮by one\u0000", path: "src/a.ts", line: 3 })] }),
		).toEqual({
			kind: "findings",
			findings: [
				{ severity: "blocking", title: "offby one", detail: "d", path: "src/a.ts", line: 3 },
			],
		});
		expect(parse({ findings: [] })).toEqual({ kind: "findings", findings: [] });
	});

	it("refuses the whole review for one bad finding, an unknown key or too many", () => {
		const invalid = { kind: "none", why: "invalid" };
		expect(parse({ findings: [one(), one({ severity: "urgent" })] })).toEqual(invalid);
		expect(parse({ findings: [one({ extra: 1 })] })).toEqual(invalid);
		expect(parse({ findings: [], verdict: "ok" })).toEqual(invalid);
		expect(parse({ findings: Array.from({ length: MAX_FINDINGS + 1 }, () => one()) })).toEqual(
			invalid,
		);
		expect(parse({ findings: [one({ title: "x".repeat(201) })] })).toEqual(invalid);
		expect(parse({ findings: [one({ detail: "   " })] })).toEqual(invalid);
		expect(parse({ findings: [one({ path: "" })] })).toEqual(invalid);
		expect(parse({ findings: [one({ line: 0 })] })).toEqual(invalid);
		expect(parse({ findings: [one({ line: 1.5 })] })).toEqual(invalid);
		expect(parse([])).toEqual(invalid);
		expect(parseReview(Buffer.from([0x7b, 0xff]))).toEqual(invalid);
		expect(parseReview(Buffer.alloc(16 * 1024 + 1, 0x20))).toEqual({
			kind: "none",
			why: "too_large",
		});
	});
});

describe("readReview", () => {
	const out = tempDir("hull-review-");
	const file = () => path.join(out(), "review.json");

	it("reads a missing file as no review", async () => {
		expect(await readReview(out())).toEqual({ kind: "none", why: "missing" });
	});

	it("reads the file", async () => {
		writeFileSync(file(), JSON.stringify({ findings: [one()] }));
		expect(await readReview(out())).toMatchObject({ kind: "findings", findings: [one()] });
	});

	it("reads a link as no review", async () => {
		const elsewhere = path.join(out(), "real.json");
		writeFileSync(elsewhere, JSON.stringify({ findings: [] }));
		symlinkSync(elsewhere, file());
		expect(await readReview(out())).toEqual({ kind: "none", why: "not_a_file" });
	});
});

describe("weigh", () => {
	const finding = (severity: Finding["severity"], at?: string): Finding => ({
		severity,
		title: `${severity} ${at}`,
		detail: "d",
		...(at !== undefined && { path: at }),
	});

	it("keeps blocking only on a touched path, and puts blocking first", () => {
		const weighed = weigh(
			[
				finding("non_blocking", "a.ts"),
				finding("blocking", "untouched.ts"),
				finding("blocking"),
				finding("blocking", "./src/b.ts"),
				finding("blocking", "/workspace/a.ts"),
			],
			["a.ts", "src/b.ts"],
		);
		expect(weighed.map((one) => [one.severity, one.path])).toEqual([
			["blocking", "./src/b.ts"],
			["blocking", "/workspace/a.ts"],
			["non_blocking", "a.ts"],
			["non_blocking", "untouched.ts"],
			["non_blocking", undefined],
		]);
	});

	it("strips only a leading ./ or /workspace/", () => {
		expect(repoPath("././a")).toBe("a");
		expect(repoPath("/workspace/x/y")).toBe("x/y");
		expect(repoPath("../a")).toBe("../a");
		expect(repoPath("/etc/passwd")).toBe("/etc/passwd");
	});
});
