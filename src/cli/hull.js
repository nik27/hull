#!/usr/bin/env node
// Plain JavaScript: a Node too old to read TypeScript can't load main.ts, so main.ts can't say so.
if (process.features.typescript) {
	await import("./main.ts");
} else {
	process.stderr.write(
		`hull: Node ${process.version} (${process.execPath}) is not supported; hull needs Node >=26.13 <27\n`,
	);
	process.exitCode = 1;
}
