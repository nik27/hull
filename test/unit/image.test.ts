import { describe, expect, it } from "vitest";
import { assertPinned } from "../../src/kernel/image.ts";

describe("assertPinned", () => {
	it.each([`debian@sha256:${"a".repeat(64)}`, `ghcr.io/astral-sh/uv:py@sha256:${"0".repeat(64)}`])(
		"accepts %s",
		(ref) => assertPinned(ref),
	);

	it.each(["debian", "debian:bookworm", "debian@sha256:abc", `--x@sha256:${"a".repeat(64)}`])(
		"refuses %j",
		(ref) => {
			expect(() => assertPinned(ref)).toThrow("pinned by digest");
		},
	);
});
