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
