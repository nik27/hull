// Runs inside the image build: downloads the pinned pnpm, verifies it, unpacks it.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { verify } from "./fetch-cli.mjs";

/** @param {string} dir where the package goes */
async function main(dir) {
	const pin = JSON.parse(readFileSync(path.join(import.meta.dirname, "pnpm-pin.json"), "utf8"));
	const url = `https://registry.npmjs.org/pnpm/-/pnpm-${pin.version}.tgz`;
	const response = await fetch(url, { redirect: "error" });
	if (!response.ok) throw new Error(`${url}: ${response.status}`);
	const data = new Uint8Array(await response.arrayBuffer());
	verify(data, pin.sha512);
	const tarball = path.join(import.meta.dirname, "pnpm.tgz");
	writeFileSync(tarball, data);
	mkdirSync(dir, { recursive: true });
	execFileSync("tar", ["-xzf", tarball, "-C", dir, "--strip-components=1", "--no-same-owner"]);
}

if (import.meta.main) await main("/opt/pnpm");
