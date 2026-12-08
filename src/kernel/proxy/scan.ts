/**
 * Passes bytes on, holding back what could be the start of `secret`. `hit` means it was seen, and
 * nothing more may be passed on.
 */
export function secretScanner(secret: string) {
	const needle = Buffer.from(secret);
	let tail = Buffer.alloc(0);
	return {
		push(chunk: Uint8Array): { out: Buffer; hit: boolean } {
			const all = Buffer.concat([tail, chunk]);
			if (all.includes(needle)) return { out: Buffer.alloc(0), hit: true };
			const keep = Math.min(all.length, needle.length - 1);
			tail = all.subarray(all.length - keep);
			return { out: all.subarray(0, all.length - keep), hit: false };
		},
		flush(): Buffer {
			const rest = tail;
			tail = Buffer.alloc(0);
			return rest;
		},
	};
}
