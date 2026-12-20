const UNSEEN = /(?![\t\n])\p{Cc}|[؜‎‏‪-‮⁦-⁩]/gu;

/** Well-formed NFC; drops control and direction characters, NUL included. Keeps tab and newline. */
export const cleanText = (text: string): string =>
	text.toWellFormed().normalize("NFC").replace(UNSEEN, "");

const encoder = new TextEncoder();
export const byteLength = (text: string): number => encoder.encode(text).length;

/** At most `max` UTF-8 bytes, cut on a character boundary. */
export function headBytes(text: string, max: number): string {
	if (byteLength(text) <= max) return text;
	const bytes = encoder.encode(text).subarray(0, max);
	// A cut character decodes to a trailing U+FFFD; drop it.
	return new TextDecoder().decode(bytes).replace(/�$/, "");
}

/**
 * OSC and string sequences to their terminator, CSI to its final byte. An unterminated one loses
 * only its introducer, so it hides none of what follows.
 */
const ESCAPES =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences are what it matches.
	/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|\[[0-?]*[ -/]*[@-~]?|[ -/]*[0-~]?)/g;

/** Safe for a terminal: no escape sequence left to run. */
export const safeText = (text: string): string => cleanText(text.replace(ESCAPES, ""));

/**
 * A Markdown code block that `text` cannot close: its fence is longer than any backtick run in it.
 * Inside, nothing renders: no mention, link, image or HTML.
 */
export function codeBlock(text: string): string {
	const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((run) => run[0].length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}text\n${text}\n${fence}`;
}

const TEST_DIRS = new Set(["test", "tests", "__tests__"]);
const TEST_NAME = [/\.test\./, /\.spec\./, /^test_.*\.py$/, /_test\.py$/, /_test\.go$/];

/** A path under test/, tests/ or __tests__/, or named like a test file. */
export function isTestFile(path: string): boolean {
	const parts = path
		.replace(/\\/g, "/")
		.split("/")
		.filter((p) => p !== "" && p !== ".");
	const name = parts.at(-1);
	if (name === undefined) return false;
	if (parts.slice(0, -1).some((dir) => TEST_DIRS.has(dir))) return true;
	return TEST_NAME.some((pattern) => pattern.test(name));
}
