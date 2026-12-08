const UNSEEN = /(?![\t\n])\p{Cc}|[؜‎‏‪-‮⁦-⁩]/gu;

/** Well-formed, NFC, with control and direction characters gone, NUL included. Tab and newline stay. */
export const cleanText = (text: string): string =>
	text.toWellFormed().normalize("NFC").replace(UNSEEN, "");

const encoder = new TextEncoder();
export const byteLength = (text: string): number => encoder.encode(text).length;

/** The longest start of `text` of at most `max` UTF-8 bytes, cut on a character. */
export function headBytes(text: string, max: number): string {
	if (byteLength(text) <= max) return text;
	const bytes = encoder.encode(text).subarray(0, max);
	// A cut character decodes to U+FFFD at the end; it is dropped.
	return new TextDecoder().decode(bytes).replace(/�$/, "");
}

/**
 * Escape sequences: OSC and the string ones to their terminator, CSI to its final byte, the rest
 * whole. One with no terminator loses only its introducer, so it hides none of what follows.
 */
const ESCAPES =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: escape sequences are what it matches.
	/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|\[[0-?]*[ -/]*[@-~]?|[ -/]*[0-~]?)/g;

/** Text a terminal may print: what an agent or a command wrote, with no sequence left to run. */
export const safeText = (text: string): string => cleanText(text.replace(ESCAPES, ""));
