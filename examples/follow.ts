/**
 * Follows a hull run and prints what it costs, as it happens. It uses only hull's JSON output:
 *
 *   hull run "<task>" --json | node examples/follow.ts
 *   hull show <id> --follow --json | node examples/follow.ts
 *
 * Exit codes: 0 the run ended, 1 the stream closed without an `end` (the run's state is unknown:
 * ask `hull show <id> --json`), 3 a line it cannot read, such as an unknown schema.
 */
import { createInterface } from "node:readline";

/** The schema this script was written against. */
const SCHEMA = 1;

interface Line {
	readonly schema: number;
	readonly type: string;
	readonly [field: string]: unknown;
}

interface Call {
	readonly n: number;
	readonly kind: string;
	readonly ended: string;
	readonly spentUsd: number | null;
}

interface Run {
	readonly outcome: string | null;
	readonly reason: string | null;
	readonly spentUsd: number | null;
}

/**
 * Untrusted text, safe for a terminal: quoted, and every character outside printable ASCII
 * escaped, so no escape sequence, line break or direction mark reaches the screen.
 */
export function escaped(text: string): string {
	return JSON.stringify(text).replace(
		/[^\x20-\x7e]/g,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

const money = (usd: number | null): string => (usd === null ? "not metered" : `$${usd.toFixed(2)}`);

class Unreadable extends Error {}

function parse(text: string): Line {
	let line: unknown;
	try {
		line = JSON.parse(text);
	} catch {
		throw new Unreadable("a line that is not JSON");
	}
	if (typeof line !== "object" || line === null)
		throw new Unreadable("a line that is not an object");
	const { schema, type } = line as Record<string, unknown>;
	if (schema !== SCHEMA) {
		throw new Unreadable(`schema ${String(schema)}; this script reads schema ${SCHEMA}`);
	}
	if (typeof type !== "string") throw new Unreadable("a line without a type");
	return line as Line;
}

/** One line for a person, or nothing for a type this script does not know (a newer hull's). */
function render(line: Line): string | undefined {
	switch (line.type) {
		case "started":
			return `run ${line.id} · ${line.pipeline} · ${line.model} · cap ${money(line.capUsd as number | null)}`;
		case "event": {
			const text = (line.untrusted as { text: string }).text;
			return `${String(line.at).slice(11, 19)}  ${line.step}  ${escaped(text)}`;
		}
		case "spend":
			return `spent ${money(line.spentUsd as number)}`;
		case "call": {
			const call = line.call as Call;
			return `call ${call.n} ${call.kind}: ${call.ended} · ${money(call.spentUsd)}`;
		}
		case "end": {
			const run = line.run as Run;
			const how = [run.outcome, run.reason].filter((part) => part !== null).join(": ");
			return `${how} · spent ${money(run.spentUsd)}`;
		}
		default:
			return undefined;
	}
}

/** Reads the stream to its end; returns the exit code. */
export async function follow(
	lines: AsyncIterable<string> | Iterable<string>,
	out: (text: string) => void,
	err: (text: string) => void,
): Promise<number> {
	try {
		for await (const text of lines) {
			if (text.trim() === "") continue;
			const line = parse(text);
			const shown = render(line);
			if (shown !== undefined) out(`${shown}\n`);
			if (line.type === "end") return 0;
		}
	} catch (error) {
		if (!(error instanceof Unreadable)) throw error;
		err(`follow: hull printed ${error.message}\n`);
		return 3;
	}
	err("follow: the stream closed without an end; the run's state is unknown\n");
	return 1;
}

if (import.meta.main) {
	process.exitCode = await follow(
		createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY }),
		(text) => process.stdout.write(text),
		(text) => process.stderr.write(text),
	);
}
