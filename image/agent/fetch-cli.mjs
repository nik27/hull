// Runs inside the image build: downloads the pinned Claude Code CLI, verifies it, unpacks its one binary.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ARCHES = new Map([
	["amd64", "x64"],
	["arm64", "arm64"],
]);

/**
 * Throws unless `data` has exactly the pinned sha512.
 * @param {Uint8Array} data
 * @param {unknown} sha512 base64
 */
export function verify(data, sha512) {
	if (typeof sha512 !== "string" || Buffer.from(sha512, "base64").length !== 64) {
		throw new Error("no sha512 is pinned for this architecture");
	}
	const actual = createHash("sha512").update(data).digest("base64");
	if (actual !== sha512) throw new Error(`sha512 mismatch: pinned ${sha512}, got ${actual}`);
}

/**
 * @param {string | undefined} targetArch as the image builder names it
 * @param {string} dir where the binary goes
 */
async function main(targetArch, dir) {
	const arch = ARCHES.get(targetArch ?? "");
	if (!arch) throw new Error(`unsupported architecture ${targetArch}`);
	const pin = JSON.parse(readFileSync(path.join(import.meta.dirname, "cli-pin.json"), "utf8"));
	const name = `claude-code-linux-${arch}`;
	const url = `https://registry.npmjs.org/@anthropic-ai/${name}/-/${name}-${pin.version}.tgz`;
	const response = await fetch(url, { redirect: "error" });
	if (!response.ok) throw new Error(`${url}: ${response.status}`);
	const data = new Uint8Array(await response.arrayBuffer());
	verify(data, pin.sha512[arch]);
	const tarball = path.join(import.meta.dirname, "cli.tgz");
	writeFileSync(tarball, data);
	mkdirSync(dir, { recursive: true });
	execFileSync("tar", [
		"-xzf",
		tarball,
		"-C",
		dir,
		"--strip-components=1",
		"--no-same-owner",
		"package/claude",
	]);
}

if (import.meta.main) await main(process.argv[2], "/opt/claude");
