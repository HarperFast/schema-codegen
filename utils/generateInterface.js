/** @typedef {import('harperdb').Table} Table */
import { dbTypePrefix } from './dbTypePrefix.js';
import { deprecationOf, deprecationText } from './deprecation.js';
import { escapeSingleQuoted } from './escapeSingleQuoted.js';
import { isNullable } from './isNullable.js';
import { mapType } from './mapType.js';
import { safeKey } from './safeKey.js';
import { singularize } from './singularize.js';
import { toIdentifier } from './toIdentifier.js';

/**
 * @param {Table & { databaseName?: string }} table
 */
export function generateInterface(table) {
	const pluralRaw = toIdentifier(table.tableName);
	const singularRaw = toIdentifier(singularize(table.tableName));
	const dbPrefix = dbTypePrefix(table.databaseName);
	const plural = `${dbPrefix}${pluralRaw}`;
	const singular = `${dbPrefix}${singularRaw}`;
	const isDifferent = plural !== singular;

	let code = `\nexport interface ${singular} {\n`;
	/** @type {string[]} */
	const primaryKeys = [];
	for (const attribute of table.attributes || []) {
		const type = mapType(attribute);
		const primaryKey = !!attribute.isPrimaryKey;
		const nullable = !primaryKey && isNullable(attribute);
		const deprecation = deprecationOf(attribute);
		if (deprecation) code += `\t${deprecatedTag(deprecationText(deprecation))}\n`;
		code += `\t${safeKey(attribute.name)}${nullable ? '?' : ''}: ${type};\n`;
		if (primaryKey) {
			primaryKeys.push(attribute.name);
		}
	}
	code += `}\n\n`;

	const hasPks = primaryKeys.length > 0;
	const pks = hasPks ? primaryKeys.map((pk) => `'${escapeSingleQuoted(pk)}'`).join(' | ') : null;

	if (hasPks) {
		code += `export type ${dbPrefix}New${singularRaw} = Omit<${singular}, ${pks}>;\n`;
	}

	if (isDifferent) {
		code += `export type ${plural} = ${singular}[];\n`;
	}

	// Regardless
	if (singular !== `${singular}Record`) {
		code += `export type { ${singular} as ${singular}Record };\n`;
	}
	code += `export type ${singular}Records = ${singular}[];\n`;
	if (hasPks) {
		code += `export type ${dbPrefix}New${singularRaw}Record = Omit<${singular}, ${pks}>;\n`;
	}

	return code;
}

/**
 * @param {string} text
 * @returns {string} a single-line `@deprecated` doc comment the text cannot close early
 */
function deprecatedTag(text) {
	const body = text.replace(/\*\//g, '* /');
	return `/** @deprecated${body ? ` ${body}` : ''} */`;
}
