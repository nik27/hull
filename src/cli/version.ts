import { readFileSync } from "node:fs";
import path from "node:path";

/** The version in hull's own package.json, wherever hull is installed. */
export function packageVersion(
	file = path.join(import.meta.dirname, "../../package.json"),
): string {
	const { version } = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown };
	if (typeof version !== "string" || version === "") throw new Error(`no version in ${file}`);
	return version;
}
