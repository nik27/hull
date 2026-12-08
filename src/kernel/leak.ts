import type { Git } from "./git.ts";
import { SCAN_LIMITS } from "./result.ts";
import { type Input, listTree, readBlob } from "./workspace.ts";

export const REDACTED = "[redacted]";
const MIN_SECRET = 16;

/** Base64 characters that hold only the secret's bits, with `skew` bytes before it. */
function base64Core(secret: Buffer, skew: number): string {
	const text = Buffer.concat([Buffer.alloc(skew), secret]).toString("base64");
	const start = Math.ceil((8 * skew) / 6);
	const end = Math.floor((8 * (skew + secret.length)) / 6);
	return text.slice(start, end);
}

/**
 * The secret as an agent could plausibly write it out: raw, reversed, hex, base64 and base64url at
 * every byte alignment. Not proof against a determined agent; the accepted gap is that it can
 * reach the API itself.
 */
export function secretForms(secret: string): string[] {
	if (secret.length < MIN_SECRET) throw new Error(`a secret to scan for is ${MIN_SECRET}+ chars`);
	const bytes = Buffer.from(secret, "utf8");
	const hex = bytes.toString("hex");
	const forms = [secret, [...secret].reverse().join(""), hex, hex.toUpperCase()];
	for (const skew of [0, 1, 2]) {
		const core = base64Core(bytes, skew);
		forms.push(core, core.replace(/\+/g, "-").replace(/\//g, "_"));
	}
	return [...new Set(forms)];
}

export interface SecretMatcher {
	inText(text: string): boolean;
	inBytes(bytes: Uint8Array): boolean;
	/** Every form replaced; text that holds it only across line breaks is replaced whole. */
	redact(text: string): string;
}

/** `base64` and `xxd -p` wrap their output, so forms are also looked for with no whitespace. */
const SPACE = new Set([0x09, 0x0a, 0x0d, 0x20]);
const unspaced = (text: string): string => text.replace(/[\t\n\r ]+/g, "");

function unspacedBytes(buffer: Buffer): Buffer {
	const out = Buffer.allocUnsafe(buffer.length);
	let length = 0;
	for (const byte of buffer) if (!SPACE.has(byte)) out[length++] = byte;
	return out.subarray(0, length);
}

export function secretMatcher(secret: string): SecretMatcher {
	const forms = secretForms(secret);
	const needles = forms.map((form) => Buffer.from(form, "utf8"));
	const found = (text: string) => forms.some((form) => text.includes(form));
	const inText = (text: string) => found(text) || found(unspaced(text));
	return {
		inText,
		inBytes(bytes) {
			const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			if (needles.some((needle) => buffer.includes(needle))) return true;
			const packed = unspacedBytes(buffer);
			return needles.some((needle) => packed.includes(needle));
		},
		redact(text) {
			const out = forms.reduce((part, form) => part.replaceAll(form, REDACTED), text);
			return inText(out) ? REDACTED : out;
		},
	};
}

/**
 * The first changed path at `commit` whose name or content holds the secret. A blob too big to read
 * counts as a hit: it was not cleared.
 */
export async function leakedPath(
	git: Git,
	input: Input,
	commit: string,
	changed: readonly string[],
	matcher: SecretMatcher,
): Promise<string | undefined> {
	const named = changed.find((file) => matcher.inText(file));
	if (named !== undefined) return named;
	if (changed.length === 0) return undefined;
	// Deleted paths are not listed.
	for (const entry of await listTree(git, input.hostGit, commit, changed)) {
		const blob = await readBlob(git, input.hostGit, entry.id, SCAN_LIMITS.bytes);
		if (blob === undefined || matcher.inBytes(blob)) return entry.path;
	}
	return undefined;
}
