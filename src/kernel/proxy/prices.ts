// Self-contained: the proxy image holds this directory only.

/** Dollars per million tokens, which is micro-dollars per token. */
export interface Rates {
	readonly input: number;
	readonly cacheWrite5m: number;
	readonly cacheWrite1h: number;
	readonly cacheRead: number;
	readonly output: number;
}

export interface ModelPrice {
	readonly rates: Rates;
	readonly maxOutput: number;
	/** Dearer rates for a prompt over `over` tokens. */
	readonly longPrompt?: { readonly over: number; readonly rates: Rates };
}

export interface Usage {
	readonly input: number;
	readonly cacheWrite5m: number;
	readonly cacheWrite1h: number;
	readonly cacheRead: number;
	readonly output: number;
}

const rates = (
	input: number,
	cacheWrite5m: number,
	cacheWrite1h: number,
	cacheRead: number,
	output: number,
): Rates => ({ input, cacheWrite5m, cacheWrite1h, cacheRead, output });

const LARGE = { maxOutput: 128_000 };

/**
 * Anthropic API list prices, published 2026-12-02 (platform.claude.com/docs/en/about-claude/pricing).
 * A model that is not here is refused: its cost could not be known.
 */
export const PRICES: ReadonlyMap<string, ModelPrice> = new Map([
	["claude-fable-5-2", { ...LARGE, rates: rates(8, 10, 16, 0.2, 40) }],
	["claude-opus-5-5", { ...LARGE, rates: rates(4, 5, 8, 0.2, 20) }],
	["claude-sonnet-5-5", { ...LARGE, rates: rates(2, 2.5, 4, 0.1, 10) }],
	[
		"claude-haiku-5-5",
		{
			...LARGE,
			rates: rates(0.1, 0.125, 0.2, 0.01, 0.5),
			longPrompt: { over: 100_000, rates: rates(0.5, 0.625, 1, 0.05, 2.5) },
		},
	],
]);

const prompt = (u: Usage) => u.input + u.cacheWrite5m + u.cacheWrite1h + u.cacheRead;

/** In micro-dollars. */
export function costOf(price: ModelPrice, usage: Usage): number {
	const long = price.longPrompt && prompt(usage) > price.longPrompt.over;
	const r = long && price.longPrompt ? price.longPrompt.rates : price.rates;
	return (
		usage.input * r.input +
		usage.cacheWrite5m * r.cacheWrite5m +
		usage.cacheWrite1h * r.cacheWrite1h +
		usage.cacheRead * r.cacheRead +
		usage.output * r.output
	);
}

/**
 * The most a request can cost, in micro-dollars: every byte of its body a prompt token at the
 * dearest prompt rate, and all of `maxTokens` as output. A token is never shorter than a byte.
 */
export function worstCost(price: ModelPrice, bodyBytes: number, maxTokens: number): number {
	const r = price.longPrompt?.rates ?? price.rates;
	return bodyBytes * Math.max(r.input, r.cacheWrite1h) + maxTokens * r.output;
}
