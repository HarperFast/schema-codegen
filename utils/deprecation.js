/**
 * A schema attribute's deprecation: `@deprecated(reason:)`, with an optional sunset date after
 * which the field may be removed.
 * @typedef {{ reason: string | null, sunset: string | null }} Deprecation
 */

/**
 * Reads the deprecation Harper keeps on an attribute (`attribute.deprecated`, `{ reason, sunset }`).
 * `true` and a bare reason string are accepted as well.
 * @param {any} attribute a live attribute or a nested type's field
 * @returns {Deprecation | null} null when the attribute is not deprecated
 */
export function deprecationOf(attribute) {
	const value = attribute?.deprecated;
	if (value === undefined || value === null || value === false) return null;
	if (value === true) return { reason: null, sunset: null };
	if (typeof value === 'string') return { reason: textOf(value), sunset: null };
	if (typeof value !== 'object') return null;
	return { reason: textOf(value.reason), sunset: textOf(value.sunset) };
}

/**
 * @param {unknown} value
 * @returns {string | null} a `Date` as its UTC day, `YYYY-MM-DD`, the form a sunset takes
 */
function textOf(value) {
	if (typeof value === 'string') return value.trim() === '' ? null : value;
	if (value instanceof Date && !Number.isNaN(value.getTime())) {
		return value.toISOString().slice(0, 10);
	}
	return null;
}

/**
 * The text of a deprecation annotation: the reason, then the sunset date when there is one.
 * @param {Deprecation} deprecation
 * @returns {string} empty when neither is known
 */
export function deprecationText({ reason, sunset }) {
	const text = (reason ?? '').replace(/\s+/g, ' ').trim();
	if (!sunset) return text;
	return `${text ? `${text} ` : ''}(sunset ${sunset.replace(/\s+/g, ' ').trim()})`;
}
