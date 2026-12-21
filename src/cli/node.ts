/** The Node versions hull runs on. package.json `engines` says the same. */
export const NODE_RANGE = ">=26.13 <27";

/** `v26.13.0` or `26.13.0`. */
export function supportedNode(version: string): boolean {
	const [major = 0, minor = 0] = version.replace(/^v/, "").split(".").map(Number);
	return major === 26 && minor >= 13;
}
