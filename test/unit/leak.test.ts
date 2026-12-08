import { describe, expect, it } from "vitest";
import { REDACTED, secretForms, secretMatcher } from "../../src/kernel/leak.ts";

/** As long as a real `sk-ant-oat01-…` token, so encodings of it wrap. */
const TOKEN = `sk-ant-oat01-${"Zq8_x-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789".repeat(2)}-${"a".repeat(10)}AA`;
const matcher = secretMatcher(TOKEN);
const b64 = (text: string) => Buffer.from(text).toString("base64");
const b64url = (text: string) => Buffer.from(text).toString("base64url");
const wrap = (text: string, width: number) =>
	text.replace(new RegExp(`(.{${width}})`, "g"), "$1\n");

describe("secretMatcher", () => {
	it.each<[string, string]>([
		["raw", `export T=${TOKEN}`],
		["reversed", [...TOKEN].reverse().join("")],
		["hex", Buffer.from(TOKEN).toString("hex")],
		["upper-case hex", Buffer.from(TOKEN).toString("hex").toUpperCase()],
		["base64 at offset 0", b64(TOKEN)],
		["base64 at offset 1", b64(`a${TOKEN}`)],
		["base64 at offset 2", b64(`ab${TOKEN}`)],
		["base64 after a line", b64(`token=${TOKEN}\n`)],
		["base64url at offset 0", b64url(TOKEN)],
		["base64url at offset 1", b64url(`a${TOKEN}`)],
		["base64url at offset 2", b64url(`ab${TOKEN}`)],
		// As `base64` (76 columns) and `xxd -p` (60 columns) write them.
		["base64 wrapped at 76", wrap(b64(`${TOKEN}\n`), 76)],
		["base64 wrapped at 76 at offset 1", wrap(b64(`a${TOKEN}`), 76)],
		["hex wrapped at 60", wrap(Buffer.from(TOKEN).toString("hex"), 60)],
		["raw across lines", `${TOKEN.slice(0, 20)}\r\n${TOKEN.slice(20)}`],
	])("finds it %s", (_, text) => {
		expect(matcher.inText(text)).toBe(true);
		expect(matcher.inBytes(Buffer.from(`prefix ${text} suffix`))).toBe(true);
		expect(matcher.redact(text)).toContain(REDACTED);
		expect(matcher.inText(matcher.redact(text))).toBe(false);
	});

	it("redacts text that holds it only across lines whole, and keeps other text", () => {
		expect(matcher.redact(`a ${TOKEN} b`)).toBe(`a ${REDACTED} b`);
		expect(matcher.redact(`x\n${wrap(b64(TOKEN), 40)}`)).toBe(REDACTED);
	});

	it("passes text without it, including part of it", () => {
		expect(matcher.inText("ordinary output")).toBe(false);
		expect(matcher.inText(TOKEN.slice(0, -1))).toBe(false);
		expect(matcher.inText(b64(TOKEN.slice(1)).slice(0, 20))).toBe(false);
	});

	it("refuses a secret too short to scan for", () => {
		expect(() => secretForms("short")).toThrow();
	});
});
