import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig, readConfig } from "../../src/kernel/config.ts";
import { gitRunner } from "../../src/kernel/git.ts";
import { DEFAULT_BASE } from "../../src/kernel/image.ts";
import { inputWith, tempDir } from "./support/repo.ts";

const PIN = `ghcr.io/astral-sh/uv:python3.13-bookworm-slim@sha256:${"a".repeat(64)}`;
const parse = (value: unknown) => parseConfig(Buffer.from(JSON.stringify(value)));

describe("parseConfig", () => {
	it("fills in the defaults", () => {
		expect(parse({ verify: ["pnpm test"] })).toEqual({
			image: DEFAULT_BASE,
			setup: [],
			verify: ["pnpm test"],
			refused: [],
		});
	});

	it("keeps every field", () => {
		const config = {
			image: PIN,
			setup: ["uv sync"],
			verify: ["uv run pytest"],
			refused: ["infra/**"],
		};
		expect(parse(config)).toEqual(config);
	});

	it.each<[string, unknown, string]>([
		["no verify", { setup: ["x"] }, "needs verify"],
		["an empty verify", { verify: [] }, "verify must be a list of 1–20"],
		["21 verify commands", { verify: Array(21).fill("x") }, "verify must be a list of 1–20"],
		[
			"21 setup commands",
			{ verify: ["x"], setup: Array(21).fill("x") },
			"setup must be a list of 0–20",
		],
		["a blank command", { verify: [" "] }, "verify[0] must be a non-empty"],
		["a NUL", { verify: ["a\0b"] }, "verify[0] must be a non-empty"],
		["a long command", { verify: ["x".repeat(4097)] }, "verify[0] must be at most 4096"],
		["a non-string", { verify: [1] }, "verify[0] must be"],
		["a string for a list", { verify: "pnpm test" }, "verify must be a list"],
		["an unknown key", { verify: ["x"], env: {} }, "unknown key"],
		["a tag", { verify: ["x"], image: "node:26" }, "pinned by digest"],
		[
			"an image that reads as a flag",
			{ verify: ["x"], image: `--x@sha256:${"a".repeat(64)}` },
			"pinned",
		],
		["a non-string glob", { verify: ["x"], refused: [{}] }, "refused[0]"],
		["an array", [], "must be a JSON object"],
		["null", null, "must be a JSON object"],
	])("refuses %s", (_, value, message) => {
		expect(() => parse(value)).toThrow(ConfigError);
		expect(() => parse(value)).toThrow(message);
	});

	it.each([
		["a comment", '{"verify":["x"]} // no'],
		["a trailing comma", '{"verify":["x"],}'],
		["bad UTF-8", Buffer.from([0x7b, 0xff, 0x7d])],
	])("refuses %s", (_, text) => {
		expect(() => parseConfig(Buffer.from(text))).toThrow("must be UTF-8 JSON");
	});

	it("refuses more than 64 KiB", () => {
		const big = Buffer.from(JSON.stringify({ verify: ["x"], refused: Array(70_000).fill("") }));
		expect(() => parseConfig(big)).toThrow("at most 65536 bytes");
	});
});

describe("readConfig", () => {
	const dir = tempDir("hull-config-");

	it("reads the committed file, not the working tree's", async () => {
		const input = await inputWith(dir(), (root) =>
			writeFileSync(path.join(root, ".hull.json"), '{"verify":["pnpm test"]}'),
		);
		writeFileSync(path.join(dir(), "src", ".hull.json"), '{"verify":["true"]}');
		expect((await readConfig(gitRunner(), input)).verify).toEqual(["pnpm test"]);
	});

	it("refuses a missing file, naming verify", async () => {
		const input = await inputWith(dir(), () => {});
		await expect(readConfig(gitRunner(), input)).rejects.toThrow(
			"is missing; a repository needs one with verify",
		);
	});

	it("refuses a link and a directory", async () => {
		const linked = await inputWith(dir(), (root) => {
			writeFileSync(path.join(root, "real.json"), '{"verify":["x"]}');
			symlinkSync("real.json", path.join(root, ".hull.json"));
		});
		await expect(readConfig(gitRunner(), linked)).rejects.toThrow("not a link");
		const asDir = await inputWith(
			dir(),
			(root) => {
				mkdirSync(path.join(root, ".hull.json"));
				writeFileSync(path.join(root, ".hull.json", "x"), "{}");
			},
			"as-dir",
		);
		await expect(readConfig(gitRunner(), asDir)).rejects.toThrow("is missing");
	});

	it("refuses a blob over 64 KiB without reading all of it", async () => {
		const input = await inputWith(dir(), (root) =>
			writeFileSync(path.join(root, ".hull.json"), " ".repeat(65_537)),
		);
		await expect(readConfig(gitRunner(), input)).rejects.toThrow("at most 65536 bytes");
	});
});

describe("hull's own .hull.json", () => {
	it("parses, pinned to the trixie Node base that hull's own setup and verify need", () => {
		const config = parseConfig(readFileSync(path.join(import.meta.dirname, "../../.hull.json")));
		expect(config.image).toMatch(/^node:26\.13\.1-trixie@sha256:[0-9a-f]{64}$/);
		expect(config.setup).toEqual(["pnpm install --frozen-lockfile"]);
		expect(config.verify).toEqual(["pnpm fast"]);
	});
});
