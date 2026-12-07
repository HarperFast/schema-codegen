/** @import { IRProfile, IRType, SchemaIR } from './irTypes.js' */
import { hashCanonical } from './canonicalHash.js';
import { GENERATOR } from './generator.js';
import { compareText, FUNCTION_NAME } from './syncProfiles.js';

/**
 * The newest manifest format version this package reads and writes. It is part of the hash, so
 * bump it whenever what a manifest lists, or how its hash is computed, changes. A manifest records
 * the oldest version that can read it (`manifestVersionOf`), so one that does not use a newer
 * version's additions keeps the version, and the hash, it had before them, and a reader that
 * predates an addition a manifest uses refuses the manifest instead of ignoring the addition.
 *
 * - 1: tables and types.
 * - 2: adds `functions`, the sync profile functions the client calls.
 */
export const MANIFEST_VERSION = 2;

/**
 * The version a manifest that calls `functions` is written as: the oldest that can read it.
 * @param {string[] | undefined} functions
 * @returns {number}
 */
export function manifestVersionOf(functions) {
	return functions && functions.length > 0 ? 2 : 1;
}

/**
 * The manifest's file name, at the root of every generated package; distinct from the contract
 * file (`harper-contract.yaml` or `.json`) it is generated from.
 */
export const MANIFEST_FILE = 'harper-contract-manifest.json';

/**
 * @typedef {Object} ManifestField
 * @property {string} name
 * @property {IRType} type
 * @property {boolean} optional whether the client decodes a record without it
 *
 * @typedef {Object} ManifestTable
 * @property {string} database
 * @property {string} name
 * @property {string | null} primaryKey
 * @property {boolean} sealed
 * @property {ManifestField[]} read every field the client holds, by name
 * @property {string[]} filter the `read` fields the client can filter and sort on (indexed)
 * @property {string[]} write the `read` fields the client can send in an insert, upsert or patch
 *
 * @typedef {Object} ManifestType
 * @property {string} name the schema type name
 * @property {ManifestField[]} attributes
 *
 * @typedef {Object} ContractManifest
 * @property {number} manifestVersion
 * @property {string} hash `hashContractManifest` of this manifest
 * @property {string | null} app
 * @property {'swift' | 'kotlin'} platform
 * @property {string | null} build
 * @property {string | null} generator
 * @property {number} irVersion
 * @property {string} schemaHash the full schema's hash
 * @property {ManifestTable[]} tables sorted by database, then name
 * @property {ManifestType[]} types the nested types the fields reach, by name
 * @property {string[]} [functions] the sync profile functions the client calls, sorted; a
 *   version 2 manifest lists at least one, and a version 1 manifest lists none or lacks the member
 */

/**
 * The contract manifest of a client generated from `ir`: per table, the fields the client reads,
 * filters and sorts on, and writes, with their IR types, and the sync profile functions it calls.
 * A function's reads are left out: the server owns them. Everything is sorted, so equal
 * selections produce identical manifests.
 * @param {SchemaIR} ir the IR the client is generated from (narrowed by its contract)
 * @param {Object} options
 * @param {'swift' | 'kotlin'} options.platform
 * @param {string | null} [options.app]
 * @param {string | null} [options.build]
 * @param {string} [options.schemaHash] the full schema's hash; defaults to the IR's
 * @param {string[]} [options.functions] the functions the client calls, checked by
 *   `applyClientContract`
 * @returns {ContractManifest}
 */
export function buildContractManifest(
	ir,
	{ platform, app = null, build = null, schemaHash, functions = [] },
) {
	const tables = [...ir.tables]
		.sort((a, b) => compareText(a.database, b.database) || compareText(a.name, b.name))
		.map((table) => {
			const optional = new Map(
				table.projections.record.map((field) => [field.name, field.optional]),
			);
			const written = [
				...table.projections.insert,
				...(table.projections.upsert ?? []),
				...table.projections.patch,
			].map((field) => field.name);
			return {
				database: table.database,
				name: table.name,
				primaryKey: table.primaryKey,
				sealed: table.sealed,
				read: sortedByName(table.attributes).map((attribute) => ({
					name: attribute.name,
					type: attribute.type,
					optional: /** @type {boolean} */ (optional.get(attribute.name)),
				})),
				filter: table.projections.query.map((field) => field.name).sort(compareText),
				write: [...new Set(written)].sort(compareText),
			};
		});
	const types = sortedByName(ir.types).map((type) => ({
		name: type.name,
		attributes: sortedByName(type.attributes).map((attribute) => ({
			name: attribute.name,
			type: attribute.type,
			optional: attribute.nullable,
		})),
	}));
	const called = [...new Set(functions)].sort(compareText);
	const manifestVersion = manifestVersionOf(called);
	const contract = { manifestVersion, irVersion: ir.irVersion, tables, types, functions: called };
	return {
		manifestVersion,
		hash: hashContractManifest(contract),
		app,
		platform,
		build,
		// The codegen that wrote this manifest, which may be newer than the one that wrote the IR.
		generator: GENERATOR,
		irVersion: ir.irVersion,
		schemaHash: schemaHash ?? ir.schemaHash,
		tables,
		types,
		functions: called,
	};
}

/**
 * The manifest hash: SHA-256 of the canonical JSON of `{ manifestVersion, irVersion, tables,
 * types, functions }`, with `functions` sorted, and left out when it is empty or absent, so a
 * manifest that calls no functions hashes as version 1 manifests always have. The app, platform,
 * build, generator and full schema hash identify who published the manifest and are left out, so
 * builds that depend on the same fields and functions share a hash, and a field the client does not
 * select never changes it.
 * @param {Pick<ContractManifest, 'manifestVersion' | 'irVersion' | 'tables' | 'types' | 'functions'>} manifest
 * @returns {string}
 */
export function hashContractManifest({ manifestVersion, irVersion, tables, types, functions }) {
	return hashCanonical({
		manifestVersion,
		irVersion,
		tables,
		types,
		functions:
			functions && functions.length > 0 ? [...new Set(functions)].sort(compareText) : undefined,
	});
}

/**
 * The profiles a build generated with this manifest keeps: those whose every table it selects. A
 * profile covering any other table is left out of the build, as `applyClientContract` leaves it
 * out, so the build can neither sync through it nor call its functions.
 * @param {Pick<ContractManifest, 'tables'>} manifest
 * @param {IRProfile[]} profiles
 * @returns {IRProfile[]}
 */
export function profilesCoveredBy(manifest, profiles) {
	const selected = new Set(
		manifest.tables.map((table) => JSON.stringify([table.database, table.name])),
	);
	return profiles.filter((profile) =>
		profile.tables.every((entry) => selected.has(JSON.stringify([entry.database, entry.table]))),
	);
}

/**
 * Whether text is a manifest this package generated, so publishing never overwrites another file
 * that happens to have the manifest's name.
 * @param {string} text
 * @returns {boolean}
 */
export function isGeneratedManifest(text) {
	try {
		const parsed = JSON.parse(text);
		return (
			parsed !== null &&
			typeof parsed === 'object' &&
			typeof parsed.manifestVersion === 'number' &&
			typeof parsed.hash === 'string' &&
			Array.isArray(parsed.tables)
		);
	} catch {
		return false;
	}
}

/**
 * Checks that a value has the shape of a contract manifest this package can read, so the checks
 * that consume one fail with a message rather than a TypeError. Its hash is not checked here:
 * `hashContractManifest` recomputes it.
 * @param {unknown} value
 * @param {string} where where the manifest came from, for the message
 * @returns {asserts value is ContractManifest}
 */
export function assertContractManifest(value, where) {
	const fail = (/** @type {string} */ path, /** @type {string} */ problem) => {
		throw new Error(`Invalid contract manifest ${where} at ${path}: ${problem}`);
	};
	if (!isRecord(value)) fail('$', 'expected an object');
	const manifest = /** @type {Record<string, any>} */ (value);
	if (!Number.isInteger(manifest.manifestVersion)) fail('$.manifestVersion', 'expected a number');
	if (manifest.manifestVersion > MANIFEST_VERSION) {
		fail(
			'$.manifestVersion',
			`version ${manifest.manifestVersion} is newer than this generator reads (${MANIFEST_VERSION})`,
		);
	}
	if (typeof manifest.hash !== 'string' || manifest.hash === '')
		fail('$.hash', 'expected a string');
	if (!Number.isInteger(manifest.irVersion)) fail('$.irVersion', 'expected a number');
	for (const key of ['app', 'build', 'platform']) {
		if (manifest[key] !== undefined && manifest[key] !== null && typeof manifest[key] !== 'string')
			fail(`$.${key}`, 'expected a string or null');
	}
	if (!Array.isArray(manifest.tables)) fail('$.tables', 'expected an array');
	if (!Array.isArray(manifest.types)) fail('$.types', 'expected an array');
	if (manifest.functions !== undefined) {
		if (
			!Array.isArray(manifest.functions) ||
			!manifest.functions.every(
				(/** @type {unknown} */ name) => typeof name === 'string' && FUNCTION_NAME.test(name),
			)
		)
			fail('$.functions', 'expected an array of function names');
		if (new Set(manifest.functions).size !== manifest.functions.length)
			fail('$.functions', 'lists a function twice');
	}
	// One contract has one hash: a manifest is written as the oldest version that can read it.
	if (manifest.manifestVersion !== manifestVersionOf(manifest.functions)) {
		fail(
			'$.manifestVersion',
			`expected ${manifestVersionOf(manifest.functions)}: a manifest that lists functions is version 2, and one that lists none is version 1`,
		);
	}
	/**
	 * @param {unknown} fields
	 * @param {string} path
	 */
	const checkFields = (fields, path) => {
		if (!Array.isArray(fields)) fail(path, 'expected an array');
		/** @type {unknown[]} */ (fields).forEach((field, index) => {
			if (
				!isRecord(field) ||
				typeof field.name !== 'string' ||
				typeof field.optional !== 'boolean'
			) {
				fail(`${path}[${index}]`, 'expected { name, type, optional }');
			}
			checkType(/** @type {Record<string, any>} */ (field).type, `${path}[${index}].type`);
		});
	};
	/**
	 * @param {unknown} type
	 * @param {string} path
	 */
	const checkType = (type, path) => {
		if (!isRecord(type)) fail(path, 'expected a type');
		const entry = /** @type {Record<string, any>} */ (type);
		switch (entry.kind) {
			case 'scalar':
				if (typeof entry.scalar !== 'string') fail(path, 'expected a scalar name');
				return;
			case 'object':
				if (typeof entry.type !== 'string') fail(path, 'expected a type name');
				return;
			case 'record':
				if (typeof entry.database !== 'string' || typeof entry.table !== 'string')
					fail(path, 'expected a database and a table');
				return;
			case 'array':
				if (typeof entry.elementNullable !== 'boolean')
					fail(path, 'expected elementNullable to be a boolean');
				checkType(entry.element, `${path}.element`);
				return;
			default:
				fail(path, `unknown type kind ${JSON.stringify(entry.kind)}`);
		}
	};
	manifest.tables.forEach((/** @type {unknown} */ table, /** @type {number} */ index) => {
		const path = `$.tables[${index}]`;
		if (!isRecord(table) || typeof table.database !== 'string' || typeof table.name !== 'string')
			fail(path, 'expected a table with a database and a name');
		const entry = /** @type {Record<string, any>} */ (table);
		checkFields(entry.read, `${path}.read`);
		for (const key of ['filter', 'write']) {
			if (
				!Array.isArray(entry[key]) ||
				!entry[key].every((/** @type {unknown} */ name) => typeof name === 'string')
			)
				fail(`${path}.${key}`, 'expected an array of field names');
		}
		const readNames = new Set(
			entry.read.map((/** @type {{ name: string }} */ field) => field.name),
		);
		const unread = entry.write.find((/** @type {string} */ name) => !readNames.has(name));
		if (unread !== undefined) fail(`${path}.write`, `${unread} is written but not read`);
	});
	manifest.types.forEach((/** @type {unknown} */ type, /** @type {number} */ index) => {
		if (!isRecord(type) || typeof type.name !== 'string')
			fail(`$.types[${index}]`, 'expected a named type');
		checkFields(
			/** @type {Record<string, any>} */ (type).attributes,
			`$.types[${index}].attributes`,
		);
	});
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {ContractManifest} manifest
 * @returns {string}
 */
export function serializeContractManifest(manifest) {
	return `${JSON.stringify(manifest, null, '\t')}\n`;
}

/**
 * @template {{ name: string }} T
 * @param {T[]} entries
 * @returns {T[]}
 */
function sortedByName(entries) {
	return [...entries].sort((a, b) => compareText(a.name, b.name));
}
