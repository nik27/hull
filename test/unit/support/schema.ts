import type { Shape } from "../../../src/cli/json.ts";

const isArray = (shape: Shape): shape is readonly [Shape] => Array.isArray(shape);
const isNullable = (shape: Shape): shape is { readonly $nullable: Shape } =>
	typeof shape === "object" && !Array.isArray(shape) && "$nullable" in shape;

function typeOf(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	return typeof value;
}

/** Where `value` differs from `shape`: a missing or extra key, or a wrong type. */
export function conforms(value: unknown, shape: Shape, at = "$"): string[] {
	if (typeof shape === "string") {
		const types = shape.split("|");
		return types.includes(typeOf(value)) ? [] : [`${at}: ${typeOf(value)}, not ${shape}`];
	}
	if (isNullable(shape)) return value === null ? [] : conforms(value, shape.$nullable, at);
	if (isArray(shape)) {
		if (!Array.isArray(value)) return [`${at}: ${typeOf(value)}, not an array`];
		return value.flatMap((item, index) => conforms(item, shape[0], `${at}[${index}]`));
	}
	if (typeOf(value) !== "object") return [`${at}: ${typeOf(value)}, not an object`];
	const object = value as Record<string, unknown>;
	const wanted = shape as Readonly<Record<string, Shape>>;
	return [
		...Object.keys(object)
			.filter((key) => !(key in wanted))
			.map((key) => `${at}.${key}: not in the field list`),
		...Object.entries(wanted).flatMap(([key, inner]) =>
			key in object ? conforms(object[key], inner, `${at}.${key}`) : [`${at}.${key}: missing`],
		),
	];
}

const describe = (shape: Shape): string => {
	if (typeof shape === "string") return shape;
	if (isNullable(shape)) return `${describe(shape.$nullable)}|null`;
	if (isArray(shape)) return "array";
	return "object";
};

/**
 * Where `current` breaks `frozen`: a field removed or retyped. A field only `current` has is an
 * addition, and fine.
 */
export function widens(current: Shape, frozen: Shape, at = "$"): string[] {
	if (describe(current) !== describe(frozen)) {
		return [`${at}: ${describe(frozen)} became ${describe(current)}`];
	}
	if (typeof current === "string" || typeof frozen === "string") return [];
	if (isNullable(current) && isNullable(frozen)) {
		return widens(current.$nullable, frozen.$nullable, at);
	}
	if (isArray(current) && isArray(frozen)) return widens(current[0], frozen[0], `${at}[]`);
	const now = current as Readonly<Record<string, Shape>>;
	return Object.entries(frozen as Readonly<Record<string, Shape>>).flatMap(([key, inner]) => {
		const kept = now[key];
		return kept === undefined ? [`${at}.${key}: removed`] : widens(kept, inner, `${at}.${key}`);
	});
}

/** A field list as nested Markdown bullets; a leaf's text is printed as it is. */
export function reference(shape: Readonly<Record<string, Shape>>, depth = 0): string[] {
	const pad = "  ".repeat(depth);
	return Object.entries(shape).flatMap(([key, inner]) => {
		let shown = inner;
		let suffix = "";
		if (isNullable(shown)) {
			shown = shown.$nullable;
			suffix = " or null";
		}
		if (typeof shown === "string") {
			return [`${pad}- \`${key}\`: ${shown.split("|").join(" or ")}${suffix}`];
		}
		if (isArray(shown)) {
			const [item] = shown;
			if (typeof item === "string") return [`${pad}- \`${key}\`: list of ${item}${suffix}`];
			return [
				`${pad}- \`${key}\`: list${suffix}, each:`,
				...reference(item as Readonly<Record<string, Shape>>, depth + 1),
			];
		}
		return [
			`${pad}- \`${key}\`: object${suffix}:`,
			...reference(shown as Readonly<Record<string, Shape>>, depth + 1),
		];
	});
}
