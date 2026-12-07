/** @import { IRAttribute, IRDeprecation, IRTable, IRType, SchemaIR } from './irTypes.js' */
/** @import { ContractManifest, ManifestField } from './contractManifest.js' */
import { deprecationText } from '../deprecation.js';
import { canonicalJSON } from './canonicalHash.js';
import { hashContractManifest, profilesCoveredBy } from './contractManifest.js';
import { assertSchemaIR } from './validateSchemaIR.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DIRECT_REFERENCE =
	/^\s*(?:this\s*\.\s*)?([A-Za-z_$][\w$]*)\s*$|^\s*this\s*\[\s*(['"])((?:(?!\2)[^\\])*)\2\s*\]\s*$/;

/**
 * @typedef {Object} ContractFinding
 * @property {'error' | 'warning'} level
 * @property {string} code
 * @property {string} [database]
 * @property {string} [table]
 * @property {string} [type] the nested type, for a finding inside one
 * @property {string} [attribute]
 * @property {string} [function] the sync profile function, for a finding about one
 * @property {string} message
 *
 * @typedef {Object} ContractCheck
 * @property {string} hash the manifest's hash
 * @property {boolean} ok whether there are no errors
 * @property {ContractFinding[]} errors
 * @property {ContractFinding[]} warnings
 */

/**
 * Checks a client's contract manifest against a schema IR: whether the schema still serves every
 * table and field the client selects, with the type and optionality the client was generated
 * with, and still accepts the writes the client can send, and whether a sync profile the client
 * keeps (one whose every table it selects) still declares every function the client calls. A selected field past its sunset date, or whose sunset is not
 * `YYYY-MM-DD`, is an error; a deprecated one is a warning that carries the reason and sunset date.
 * @param {ContractManifest} manifest a manifest that passed `assertContractManifest`
 * @param {SchemaIR} ir the schema the client will meet
 * @param {{ date?: string }} [options] the day, `YYYY-MM-DD`, to judge sunset dates against;
 *   today (UTC) by default
 * @returns {ContractCheck}
 */
export function checkContractManifest(manifest, ir, { date = todayUTC() } = {}) {
	return checkContractManifests([manifest], ir, { date })[0];
}

/**
 * `checkContractManifest` for several manifests against one schema, which is validated once.
 * @param {ContractManifest[]} manifests manifests that passed `assertContractManifest`
 * @param {SchemaIR} ir
 * @param {{ date?: string }} [options]
 * @returns {ContractCheck[]}
 */
export function checkContractManifests(manifests, ir, { date = todayUTC() } = {}) {
	assertSchemaIR(ir);
	assertISODate(date);
	return manifests.map((manifest) => checkValidated(manifest, ir, date));
}

/**
 * @param {ContractManifest} manifest
 * @param {SchemaIR} ir a validated schema
 * @param {string} date
 * @returns {ContractCheck}
 */
function checkValidated(manifest, ir, date) {
	/** @type {ContractFinding[]} */
	const findings = [];
	/**
	 * @param {'error' | 'warning'} level
	 * @param {string} code
	 * @param {Omit<ContractFinding, 'level' | 'code'>} details
	 */
	const report = (level, code, details) => findings.push({ level, code, ...details });

	const recomputed = hashContractManifest(manifest);
	if (recomputed !== manifest.hash) {
		report('error', 'MANIFEST_HASH_MISMATCH', {
			message: `the manifest's hash ${manifest.hash} does not match its contents (${recomputed}); regenerate it rather than editing it`,
		});
	}

	/**
	 * @param {Omit<ContractFinding, 'level' | 'code' | 'message'>} where
	 * @param {string} name the field's display name
	 * @param {IRDeprecation | undefined} deprecated
	 */
	const checkDeprecation = (where, name, deprecated) => {
		if (!deprecated) return;
		const { sunset } = deprecated;
		if (sunset !== null && !isISODate(sunset)) {
			report('error', 'SUNSET_INVALID', {
				...where,
				message: `${name} has the sunset date ${JSON.stringify(sunset)}, which is not YYYY-MM-DD, so it cannot be enforced`,
			});
			return;
		}
		if (sunset !== null && sunset < date) {
			const reason = deprecated.reason ? `: ${deprecated.reason}` : '';
			report('error', 'SUNSET_PASSED', {
				...where,
				message: `${name} passed its sunset date ${sunset} and may be removed${reason}`,
			});
			return;
		}
		const text = deprecationText(deprecated);
		report('warning', 'DEPRECATED', {
			...where,
			message: `${name} is deprecated${text ? `: ${text}` : ''}`,
		});
	};

	const tables = new Map(
		ir.tables.map((table) => [JSON.stringify([table.database, table.name]), table]),
	);
	for (const selected of manifest.tables) {
		const tableName = `${selected.database}.${selected.name}`;
		const tableWhere = { database: selected.database, table: selected.name };
		const table = tables.get(JSON.stringify([selected.database, selected.name]));
		if (!table) {
			report('error', 'TABLE_MISSING', {
				...tableWhere,
				message: `${tableName} is not in the schema`,
			});
			continue;
		}
		if (selected.primaryKey !== undefined && selected.primaryKey !== table.primaryKey) {
			report('error', 'PRIMARY_KEY_CHANGED', {
				...tableWhere,
				message: `${tableName} is keyed by ${table.primaryKey}, not ${selected.primaryKey}`,
			});
		}
		const attributes = new Map(table.attributes.map((attribute) => [attribute.name, attribute]));
		const optional = new Map(table.projections.record.map((field) => [field.name, field.optional]));
		for (const field of selected.read) {
			const where = { ...tableWhere, attribute: field.name };
			const name = `${tableName}.${field.name}`;
			const attribute = attributes.get(field.name);
			if (!attribute) {
				report('error', 'FIELD_MISSING', { ...where, message: `${name} is not in the schema` });
				continue;
			}
			const mayBeMissing =
				Boolean(optional.get(field.name)) && !computedServesNonNull(attribute, table);
			compareField(field, attribute.type, mayBeMissing, name, where, report);
			checkDeprecation(where, name, attribute.deprecated);
		}
		const writable = new Set(
			[
				...table.projections.insert,
				...(table.projections.upsert ?? []),
				...table.projections.patch,
			].map((field) => field.name),
		);
		const sent = new Set(selected.write);
		const unsent = table.projections.insert.filter(
			(field) => !field.optional && !sent.has(field.name),
		);
		for (const field of sent.size > 0 ? unsent : []) {
			report('warning', 'INSERT_REJECTED', {
				...tableWhere,
				attribute: field.name,
				message: `${tableName}.${field.name} is required on insert and this client does not send it, so its inserts into ${tableName} are rejected`,
			});
		}
		const indexed = new Set(table.projections.query.map((field) => field.name));
		for (const field of selected.filter) {
			if (!attributes.has(field) || indexed.has(field)) continue;
			report('warning', 'FILTER_NOT_INDEXED', {
				...tableWhere,
				attribute: field,
				message: `${tableName}.${field} is no longer indexed, and this client filters on it`,
			});
		}
		for (const field of selected.write) {
			if (!attributes.has(field) || writable.has(field)) continue;
			report('error', 'FIELD_NOT_WRITABLE', {
				...tableWhere,
				attribute: field,
				message: `${tableName}.${field} is no longer writable, and this client can write it`,
			});
		}
	}

	const types = new Map(ir.types.map((type) => [type.name, type]));
	for (const selected of manifest.types) {
		const type = types.get(selected.name);
		if (!type) {
			report('error', 'TYPE_MISSING', {
				type: selected.name,
				message: `nested type ${selected.name} is not in the schema`,
			});
			continue;
		}
		const attributes = new Map(type.attributes.map((attribute) => [attribute.name, attribute]));
		for (const field of selected.attributes) {
			const where = { type: selected.name, attribute: field.name };
			const name = `${selected.name}.${field.name}`;
			const attribute = attributes.get(field.name);
			if (!attribute) {
				report('error', 'FIELD_MISSING', { ...where, message: `${name} is not in the schema` });
				continue;
			}
			compareField(field, attribute.type, attribute.nullable, name, where, report);
			checkDeprecation(where, name, attribute.deprecated);
		}
	}

	// A build can call only the functions of the profiles it keeps: those whose every table it
	// selects, as when it was generated.
	const covered = new Set(profilesCoveredBy(manifest, ir.profiles));
	for (const name of manifest.functions ?? []) {
		const declaring = ir.profiles.filter((profile) =>
			(profile.functions ?? []).some((entry) => entry.name === name),
		);
		if (declaring.some((profile) => covered.has(profile))) continue;
		const where = declaring
			.map((profile) => {
				const unselected = profile.tables
					.filter(
						(entry) =>
							!manifest.tables.some(
								(table) => table.database === entry.database && table.name === entry.table,
							),
					)
					.map((entry) => `${entry.database}.${entry.table}`);
				return `"${profile.name}" covers ${unselected.join(', ')}, which it does not select`;
			})
			.join('; ');
		report('error', 'FUNCTION_MISSING', {
			function: name,
			message:
				declaring.length === 0
					? `function ${name} is not declared by any sync profile in the schema, and this client calls it`
					: `this client calls function ${name}, which only sync profiles it does not keep declare: ${where}`,
		});
	}

	const errors = findings.filter((finding) => finding.level === 'error');
	return {
		hash: manifest.hash,
		ok: errors.length === 0,
		errors,
		warnings: findings.filter((finding) => finding.level === 'warning'),
	};
}

/**
 * @param {ManifestField} field what the client was generated with
 * @param {IRType} type the schema's type now
 * @param {boolean} optional whether the schema may now leave it out
 * @param {string} name
 * @param {Omit<ContractFinding, 'level' | 'code' | 'message'>} where
 * @param {(level: 'error' | 'warning', code: string, details: Omit<ContractFinding, 'level' | 'code'>) => void} report
 */
function compareField(field, type, optional, name, where, report) {
	if (canonicalJSON(field.type) !== canonicalJSON(type)) {
		report('error', 'FIELD_TYPE_CHANGED', {
			...where,
			message: `${name} is ${typeText(type)} in the schema, and this client reads it as ${typeText(field.type)}`,
		});
	}
	if (!field.optional && optional) {
		report('error', 'FIELD_NOW_OPTIONAL', {
			...where,
			message: `${name} may now be missing, and this client requires it`,
		});
	}
}

/**
 * @param {IRType} type
 * @returns {string}
 */
function typeText(type) {
	switch (type.kind) {
		case 'scalar':
			return type.scalar;
		case 'array':
			return `[${typeText(type.element)}${type.elementNullable ? '' : '!'}]`;
		case 'object':
			return type.type;
		case 'record':
			return `${type.database}.${type.table}`;
		default:
			return JSON.stringify(type);
	}
}

/**
 * Whether a computed attribute always has a value. The IR marks every computed attribute nullable,
 * since an expression may yield null, but one that only names another non-null attribute of its
 * table (`title`, `this.title`, `this['title']`) serves that attribute's value. Any other
 * expression counts as nullable.
 * @param {IRAttribute} attribute
 * @param {IRTable} table
 * @returns {boolean}
 */
export function computedServesNonNull(attribute, table) {
	const expression = attribute.computed?.from;
	const match = expression ? DIRECT_REFERENCE.exec(expression) : null;
	const name = match ? (match[1] ?? match[3]) : undefined;
	if (name === undefined || name === attribute.name) return false;
	const source = table.attributes.find((candidate) => candidate.name === name);
	return Boolean(source && !source.nullable);
}

/**
 * @param {Date} [now]
 * @returns {string} `YYYY-MM-DD`
 */
export function todayUTC(now = new Date()) {
	return now.toISOString().slice(0, 10);
}

/**
 * @param {string} date
 */
export function assertISODate(date) {
	if (!isISODate(date)) throw new Error(`expected a date as YYYY-MM-DD, got "${date}"`);
}

/**
 * @param {string} date
 * @returns {boolean} whether it is a real calendar day written `YYYY-MM-DD`
 */
function isISODate(date) {
	if (!ISO_DATE.test(date)) return false;
	const parsed = new Date(`${date}T00:00:00Z`);
	return !Number.isNaN(parsed.getTime()) && todayUTC(parsed) === date;
}
