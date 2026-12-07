/** @import { IRAttribute, IRDiagnostic, IRObjectType, IRProfile, IRTable, IRType, SchemaIR } from './irTypes.js' */
import fs from 'node:fs';
import path from 'node:path';
import { projectionsOf, requiredOnInsert } from './buildSchemaIR.js';
import { hashContracts, hashProfile } from './contractHash.js';
import { compareText, FUNCTION_NAME } from './syncProfiles.js';

const CONTRACT_KEYS = new Set(['app', 'build', 'select', 'functions']);
const SINGLE_LINE = /^[^\p{Cc}\u2028\u2029]+$/u;
const IDENTIFIER_TOKEN = /[A-Za-z_$][A-Za-z0-9_$]*/g;
const STRING_LITERAL = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;

/**
 * A client contract (`harper-contract.yaml`) after validation.
 * @typedef {Object} ContractDocument
 * @property {string | null} app the application id recorded in the manifest
 * @property {string | null} build the build recorded in the manifest
 * @property {Record<string, string[] | '*'> | null} select per table, the fields the client
 *   depends on; null selects every field of every table
 * @property {string[]} functions the sync profile functions the client calls, sorted
 */

/**
 * What a client is generated from: the schema narrowed to the contract's selection, and the
 * metadata its manifest records.
 * @typedef {Object} ClientContract
 * @property {SchemaIR} ir the IR to emit from: the schema IR itself when nothing is narrowed
 * @property {string | null} app
 * @property {string | null} build
 * @property {string} schemaHash the full schema's hash, before narrowing
 * @property {string[]} functions the functions the client calls, sorted; each one is declared by a
 *   profile the client keeps
 * @property {IRDiagnostic[]} diagnostics warnings about the selection
 */

/**
 * Reads a client contract file (YAML, or JSON by extension). The YAML parser is loaded only when
 * this is called. A missing file is an error: silently generating every field would widen a
 * narrowed client.
 * @param {string} filePath
 * @returns {Promise<unknown>} the parsed document
 */
export async function loadClientContractFile(filePath) {
	if (!fs.existsSync(filePath)) {
		throw new Error(`client contract ${filePath} does not exist`);
	}
	const text = fs.readFileSync(filePath, 'utf8');
	if (path.extname(filePath).toLowerCase() === '.json') return JSON.parse(text);
	const { parse } = await import('yaml');
	return parse(text) ?? {};
}

/**
 * Validates a parsed client contract. Every problem is reported at once; an unknown key is an
 * error, so a misspelled `select` can never fall back to selecting everything.
 * @param {unknown} document undefined or null when there is no contract
 * @returns {ContractDocument}
 */
export function parseClientContract(document) {
	if (document === undefined || document === null)
		return { app: null, build: null, select: null, functions: [] };
	/** @type {string[]} */
	const problems = [];
	if (!isPlainObject(document)) {
		throw new Error(
			'invalid client contract: expected a mapping with app, build, select and functions',
		);
	}
	for (const key of Object.keys(document)) {
		if (!CONTRACT_KEYS.has(key))
			problems.push(`unknown key "${key}" (expected app, build, select, functions)`);
	}
	const app = singleLine(document.app, 'app', problems);
	// YAML reads an unquoted 1.10 as the number 1.1, so a build must be written as a string.
	const build =
		typeof document.build === 'number'
			? (problems.push('build must be a quoted string (YAML reads 1.10 as the number 1.1)'), null)
			: singleLine(document.build, 'build', problems);
	/** @type {Record<string, string[] | '*'> | null} */
	let select = null;
	if ('select' in document) {
		// An empty select is refused rather than read as "every field" or as "nothing".
		if (!isPlainObject(document.select) || Object.keys(document.select).length === 0) {
			problems.push(
				'select must map at least one table name to a list of fields or "*"; leave it out to select every field',
			);
		} else {
			select = {};
			for (const [table, fields] of Object.entries(document.select)) {
				if (fields === '*') {
					select[table] = '*';
				} else if (
					Array.isArray(fields) &&
					fields.every((field) => typeof field === 'string' && field !== '')
				) {
					select[table] = [...new Set(fields)];
				} else {
					problems.push(`select.${table} must be a list of field names or "*"`);
				}
			}
		}
	}
	/** @type {string[]} */
	let functions = [];
	if ('functions' in document) {
		const listed = document.functions;
		if (!Array.isArray(listed) || !listed.every((name) => typeof name === 'string')) {
			problems.push('functions must be a list of function names ([] when the client calls none)');
		} else {
			for (const name of listed) {
				if (!FUNCTION_NAME.test(name))
					problems.push(`functions: "${name}" is not a function name (an identifier)`);
			}
			functions = [...new Set(listed)].sort(compareText);
		}
	}
	if (problems.length > 0) throw contractError(problems);
	return { app, build, select, functions };
}

/**
 * Applies a client contract to a schema IR. Without a `select`, the client depends on every field
 * of every table, and the IR is used as it is. With one, the IR is narrowed: only the selected
 * tables remain, each with its selected fields plus the primary key and the attributes a selected
 * client-side `@computed` attribute is computed from. Nothing else decides the selection, so a
 * server-side change to a sync profile never adds or removes a field. A profile that covers a
 * table the contract does not select is left out. Selecting an unknown table or field is an error,
 * and so is calling a function that no profile the client keeps declares.
 * @param {SchemaIR} ir a valid schema IR
 * @param {unknown} [document] the parsed contract file
 * @param {{ build?: string | null }} [overrides] `build` replaces the contract's
 * @returns {ClientContract}
 */
export function applyClientContract(ir, document, overrides = {}) {
	const contract = parseClientContract(document);
	/** @type {string[]} */
	const problems = [];
	const build = singleLine(overrides.build, 'build', problems) ?? contract.build;
	if (problems.length > 0) throw contractError(problems);
	const { ir: client, diagnostics } =
		contract.select === null ? { ir, diagnostics: [] } : narrowSchemaIR(ir, contract.select);
	checkFunctions(contract.functions, client, ir);
	return {
		ir: client,
		app: contract.app,
		build,
		schemaHash: ir.schemaHash,
		functions: contract.functions,
		diagnostics,
	};
}

/**
 * Checks that every function the contract calls is declared by a profile the client keeps.
 * @param {string[]} functions
 * @param {SchemaIR} client the IR the client is generated from
 * @param {SchemaIR} ir the whole schema, to say why a function is not available
 */
function checkFunctions(functions, client, ir) {
	/**
	 * @param {SchemaIR} schema
	 * @returns {Map<string, string[]>} function name → the profiles that declare it
	 */
	const declared = (schema) => {
		/** @type {Map<string, string[]>} */
		const byName = new Map();
		for (const profile of schema.profiles) {
			for (const entry of profile.functions ?? []) {
				byName.set(entry.name, [...(byName.get(entry.name) ?? []), profile.name]);
			}
		}
		return byName;
	};
	const available = declared(client);
	const everywhere = declared(ir);
	/** @type {string[]} */
	const problems = [];
	for (const name of functions) {
		if (available.has(name)) continue;
		const dropped = everywhere.get(name);
		if (dropped) {
			problems.push(
				`functions: "${name}" is declared by sync profile ${dropped.map((profile) => `"${profile}"`).join(', ')}, which the client leaves out because it covers a table the contract does not select`,
			);
			continue;
		}
		// A profile with an error is left out of the IR, its functions with it.
		const invalid = [
			...new Set(
				ir.diagnostics
					.filter((diagnostic) => diagnostic.level === 'error' && diagnostic.profile)
					.map((diagnostic) => `"${diagnostic.profile}"`),
			),
		];
		const known = [...available.keys()].sort(compareText);
		const left =
			invalid.length === 0
				? ''
				: invalid.length === 1
					? `; sync profile ${invalid[0]} has errors and is left out`
					: `; sync profiles ${invalid.join(', ')} have errors and are left out`;
		problems.push(
			`functions: no sync profile declares a function named "${name}" (${known.length > 0 ? `declared: ${known.join(', ')}` : 'no profile the client keeps declares functions'}${left})`,
		);
	}
	if (problems.length > 0) throw contractError(problems);
}

/**
 * @param {SchemaIR} ir
 * @param {Record<string, string[] | '*'>} select
 * @returns {{ ir: SchemaIR, diagnostics: IRDiagnostic[] }}
 */
export function narrowSchemaIR(ir, select) {
	/** @type {string[]} */
	const problems = [];
	/** @type {IRDiagnostic[]} */
	const diagnostics = [];
	/** @type {Map<string, Set<string>>} table key → the attributes kept */
	const keep = new Map();

	for (const [key, fields] of Object.entries(select)) {
		const table = resolveTable(ir.tables, key, problems);
		if (!table) continue;
		const tableId = tableKey(table.database, table.name);
		if (keep.has(tableId)) {
			problems.push(`select.${key}: ${table.database}.${table.name} is selected twice`);
			continue;
		}
		const stored = new Set(table.attributes.map((attribute) => attribute.name));
		const kept = new Set(fields === '*' ? stored : []);
		if (fields !== '*') {
			for (const field of fields) {
				if (stored.has(field)) kept.add(field);
				else if (table.relations.some((relation) => relation.name === field))
					problems.push(
						`select.${key}: "${field}" is a relationship; relationships are not model fields`,
					);
				else
					problems.push(
						`select.${key}: "${field}" is not a field of ${table.database}.${table.name} (fields: ${[...stored].join(', ')})`,
					);
			}
		}
		if (table.primaryKey !== null) kept.add(table.primaryKey);
		keep.set(tableId, kept);
	}

	/** @type {IRProfile[]} */
	const profiles = [];
	for (const profile of ir.profiles) {
		const missing = profile.tables.filter(
			(entry) => !keep.has(tableKey(entry.database, entry.table)),
		);
		if (missing.length > 0) {
			diagnostics.push({
				level: 'warning',
				code: 'CONTRACT_PROFILE_DROPPED',
				profile: profile.name,
				message: `sync profile "${profile.name}" covers ${missing.map((entry) => `${entry.database}.${entry.table}`).join(', ')}, which the client contract does not select, so the profile is left out of the client`,
			});
			continue;
		}
		// Scope attributes are not kept: the server filters by them, and the client never reads
		// them for the profile, so a scope may name an omitted attribute.
		profiles.push(profile);
	}

	const tablesByKey = new Map(
		ir.tables.map((table) => [tableKey(table.database, table.name), table]),
	);
	for (const [tableId, kept] of keep) {
		keepComputedInputs(/** @type {IRTable} */ (tablesByKey.get(tableId)), kept);
	}

	const typesByName = new Map(ir.types.map((type) => [type.name, type]));
	const reachedTypes = new Set();
	/**
	 * @param {IRType} type
	 * @param {string} where
	 */
	const reach = (type, where) => {
		switch (type.kind) {
			case 'array':
				reach(type.element, where);
				return;
			case 'object': {
				if (reachedTypes.has(type.type)) return;
				reachedTypes.add(type.type);
				for (const attribute of typesByName.get(type.type)?.attributes ?? []) {
					reach(attribute.type, `${type.type}.${attribute.name}`);
				}
				return;
			}
			case 'record':
				if (!keep.has(tableKey(type.database, type.table))) {
					problems.push(
						`${where} embeds table ${type.database}.${type.table}, which the client contract does not select; select it as well`,
					);
				}
				return;
		}
	};
	for (const table of ir.tables) {
		const kept = keep.get(tableKey(table.database, table.name));
		if (!kept) continue;
		for (const attribute of table.attributes) {
			if (kept.has(attribute.name)) reach(attribute.type, `${table.name}.${attribute.name}`);
		}
	}
	if (problems.length > 0) throw contractError(problems);

	const profileNames = new Set(profiles.map((profile) => profile.name));
	/** @type {IRTable[]} */
	const tables = [];
	for (const table of ir.tables) {
		const kept = keep.get(tableKey(table.database, table.name));
		if (!kept) continue;
		/** @type {IRAttribute[]} */
		const attributes = [];
		/** @type {{ name: string, readOnly: boolean }[]} */
		const omitted = [];
		for (const attribute of table.attributes) {
			if (kept.has(attribute.name)) {
				attributes.push(attribute);
				continue;
			}
			omitted.push({ name: attribute.name, readOnly: attribute.readOnly });
			if (requiredOnInsert(attribute)) {
				diagnostics.push({
					level: 'warning',
					code: 'CONTRACT_REQUIRED_OMITTED',
					table: table.name,
					attribute: attribute.name,
					message: `${table.name}.${attribute.name} is required on insert, but the client contract does not select it, so client inserts into ${table.name} are rejected`,
				});
			}
		}
		tables.push({
			database: table.database,
			name: table.name,
			typeName: table.typeName,
			primaryKey: table.primaryKey,
			sealed: table.sealed,
			hash: '',
			profiles: table.profiles.filter((name) => profileNames.has(name)),
			attributes,
			...(omitted.length > 0 ? { omitted } : {}),
			relations: table.relations,
			projections: table.projections,
			storage: {
				versionColumn: table.storage.versionColumn,
				extraColumn: table.storage.extraColumn,
				columns: table.storage.columns.filter((column) => kept.has(column.name)),
			},
		});
	}
	const types = ir.types.filter((type) => reachedTypes.has(type.name));
	/** @type {Map<string, IRObjectType>} */
	const objectTypes = new Map(types.map((type) => [type.name, type]));
	const narrowedByKey = new Map(
		tables.map((table) => [tableKey(table.database, table.name), table]),
	);
	for (const table of tables) {
		// The schema's own diagnostics (a required Blob) were reported when it was built.
		const blobs = new Set(table.projections.unwritable);
		table.projections = projectionsOf(table, objectTypes, narrowedByKey, []);
		for (const name of table.projections.unwritable) {
			if (blobs.has(name)) continue;
			diagnostics.push({
				level: 'warning',
				code: 'CONTRACT_EMBEDDED_UNWRITABLE',
				table: table.name,
				attribute: name,
				message: `${table.name}.${name} embeds a table the client contract narrows, so the client cannot write it: the value it would send lacks the fields the contract leaves out. Select the embedded table with '*' to write ${table.name}.${name}`,
			});
		}
	}
	const { tableHashes, schemaHash } = hashContracts(tables, types);
	for (const table of tables) {
		table.hash = /** @type {string} */ (tableHashes.get(tableKey(table.database, table.name)));
	}
	return {
		ir: {
			irVersion: ir.irVersion,
			...(ir.generator ? { generator: ir.generator } : {}),
			schemaHash,
			tables,
			types,
			profiles: profiles.map((profile) => ({ ...profile, ...hashProfile(profile, tableHashes) })),
			diagnostics: [...ir.diagnostics, ...diagnostics],
		},
		diagnostics,
	};
}

/**
 * Keeps every attribute a kept client-side `@computed` attribute is computed from, transitively.
 * The inputs are the attribute names its expression mentions, as plain names or as string
 * literals (`this['first-name']`): an expression reads the record's fields as plain names, and
 * keeping a name it only mentions in passing costs a field, never data.
 * @param {IRTable} table
 * @param {Set<string>} kept
 */
function keepComputedInputs(table, kept) {
	const stored = new Set(table.attributes.map((attribute) => attribute.name));
	const pending = table.attributes.filter((attribute) => kept.has(attribute.name));
	for (let attribute = pending.pop(); attribute; attribute = pending.pop()) {
		const expression = attribute.computed?.from;
		if (!expression) continue;
		const mentioned = [
			...[...expression.matchAll(IDENTIFIER_TOKEN)].map((match) => match[0]),
			...[...expression.matchAll(STRING_LITERAL)].map((match) => unquote(match[2])),
		];
		for (const name of mentioned) {
			if (!stored.has(name) || kept.has(name)) continue;
			kept.add(name);
			pending.push(
				/** @type {IRAttribute} */ (table.attributes.find((candidate) => candidate.name === name)),
			);
		}
	}
}

/**
 * The text of a JavaScript string literal's body, with its escapes resolved well enough to name an
 * attribute.
 * @param {string} body
 * @returns {string}
 */
function unquote(body) {
	return body.replace(
		/\\(u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|.)/g,
		(_, escape, braced, unicode, hex) => {
			const code = braced ?? unicode ?? hex;
			if (code) return String.fromCodePoint(Number.parseInt(code, 16));
			return { n: '\n', r: '\r', t: '\t' }[/** @type {string} */ (escape)] ?? escape;
		},
	);
}

/**
 * Resolves a `select` key: a table name, or `database.Table` when the name alone is ambiguous or
 * the table is outside `data`.
 * @param {IRTable[]} tables
 * @param {string} key
 * @param {string[]} problems
 * @returns {IRTable | undefined}
 */
function resolveTable(tables, key, problems) {
	let matches = tables.filter((table) => table.name === key);
	const dot = key.indexOf('.');
	if (matches.length === 0 && dot > 0) {
		const database = key.slice(0, dot);
		const name = key.slice(dot + 1);
		matches = tables.filter((table) => table.database === database && table.name === name);
	}
	if (matches.length === 1) return matches[0];
	if (matches.length === 0) {
		problems.push(`select.${key}: no generated table is named "${key}"`);
	} else {
		problems.push(
			`select.${key}: "${key}" names a table in more than one database (${matches.map((table) => table.database).join(', ')}); write it as database.${key}`,
		);
	}
	return undefined;
}

/**
 * @param {unknown} value
 * @param {string} key
 * @param {string[]} problems
 * @returns {string | null}
 */
function singleLine(value, key, problems) {
	if (value === undefined || value === null) return null;
	if (typeof value === 'string' && SINGLE_LINE.test(value)) return value;
	problems.push(`${key} must be a single-line string`);
	return null;
}

/**
 * @param {string[]} problems
 * @returns {Error}
 */
function contractError(problems) {
	return new Error(`invalid client contract:\n  ${problems.join('\n  ')}`);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} database
 * @param {string} table
 * @returns {string}
 */
function tableKey(database, table) {
	return `${database}\u0000${table}`;
}
