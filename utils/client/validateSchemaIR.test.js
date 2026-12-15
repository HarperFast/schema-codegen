import { describe, expect, it } from 'vitest';
import {
	coverageTables,
	coverageTypes,
	functionProfiles,
	spikeProfiles,
	spikeTables,
} from '../../test/fixtures/clientSchema.js';
import { buildSchemaIR } from './buildSchemaIR.js';
import { hashCanonical } from './canonicalHash.js';
import { assertSchemaIR } from './validateSchemaIR.js';

function validIR() {
	return /** @type {any} */ (
		JSON.parse(
			JSON.stringify(
				buildSchemaIR({
					tables: [...spikeTables(), ...coverageTables()],
					types: coverageTypes(),
					syncProfiles: spikeProfiles(),
				}),
			),
		)
	);
}

describe('assertSchemaIR', () => {
	it('accepts what buildSchemaIR produces', () => {
		expect(() => assertSchemaIR(validIR())).not.toThrow();
	});

	/** @type {[string, (ir: any) => void, RegExp][]} */
	const corruptions = [
		['an unsupported version', (ir) => (ir.irVersion = 2), /irVersion: version 2 is not supported/],
		['a missing table list', (ir) => delete ir.tables, /\$\.tables: expected an array/],
		[
			'a type name that is not an identifier',
			(ir) => (ir.tables[0].typeName = '../Escape'),
			/typeName: expected an identifier/,
		],
		[
			'a duplicated type name',
			(ir) => (ir.tables[1].typeName = ir.tables[0].typeName),
			/is used twice/,
		],
		[
			'an object type that is not declared',
			(ir) => (ir.types = ir.types.filter((/** @type {any} */ type) => type.name !== 'Address')),
			/object type "Address" is not in types/,
		],
		[
			'an unknown scalar',
			(ir) => (ir.tables[0].attributes[0].type = { kind: 'scalar', scalar: 'Decimal' }),
			/unknown scalar/,
		],
		[
			'an unknown type kind',
			(ir) => (ir.tables[0].attributes[0].type = { kind: 'union' }),
			/unknown kind/,
		],
		[
			'a duplicated attribute',
			(ir) => ir.tables[0].attributes.push(ir.tables[0].attributes[0]),
			/declared twice/,
		],
		[
			'a primary key that is not an attribute',
			(ir) => (ir.tables[0].primaryKey = 'nope'),
			/primaryKey: is not an attribute/,
		],
		[
			'a projection naming an unknown attribute',
			(ir) => ir.tables[0].projections.record.push({ name: 'ghost', optional: true }),
			/projections\.record/,
		],
		[
			'an upsert that contradicts unwritable',
			(ir) =>
				(ir.tables.find((/** @type {any} */ t) => t.name === 'Attachment').projections.upsert = []),
			/must be null exactly when/,
		],
		[
			'an overflow column on a sealed table',
			(ir) => (ir.tables.find((/** @type {any} */ t) => t.sealed).storage.extraColumn = '_extra'),
			/must be null exactly when the table is sealed/,
		],
		[
			'a metadata column colliding with an attribute',
			(ir) => (ir.tables[0].storage.versionColumn = 'id'),
			/metadata column collides/,
		],
		[
			'columns out of step with attributes',
			(ir) => ir.tables[0].storage.columns.pop(),
			/one column per attribute/,
		],
		[
			'an unknown affinity',
			(ir) => (ir.tables[0].storage.columns[0].affinity = 'NUMERIC'),
			/known affinity/,
		],
		[
			'a profile referencing an unknown table',
			(ir) => (ir.profiles[0].tables[0].table = 'Ghost'),
			/does not reference a table/,
		],
		['an unknown direction', (ir) => (ir.profiles[0].direction = 'sideways'), /unknown direction/],
		[
			'a generator that would break out of the header comment',
			(ir) => (ir.generator = 'x\nimport Evil'),
			/generator: expected a single-line string/,
		],
		[
			'a schema hash that is not a SHA-256',
			(ir) => (ir.schemaHash = `${ir.schemaHash}\nfun evil() {}`),
			/schemaHash: expected a lowercase hex SHA-256/,
		],
		['a table listed twice', (ir) => ir.tables.push({ ...ir.tables[0] }), /is listed twice/],
		[
			'a record projection that leaves out an attribute',
			(ir) => ir.tables[0].projections.record.pop(),
			/expected every attribute/,
		],
		[
			'a clearable attribute listed twice',
			(ir) => {
				const { clearable } = ir.tables.find(
					(/** @type {any} */ t) => t.projections.clearable.length > 0,
				).projections;
				clearable.push(clearable[0]);
			},
			/clearable: expected distinct attribute names/,
		],
		[
			'a relationship that shadows a stored attribute',
			(ir) =>
				(ir.tables.find((/** @type {any} */ t) => t.relations.length > 0).relations[0].name = 'id'),
			/is also a stored attribute/,
		],
		[
			'a match scope without conditions',
			(ir) => (ir.profiles[0].tables[0].scope = { type: 'match', conditions: [] }),
			/scope: expected/,
		],
		[
			'a scope on an attribute the table does not store',
			(ir) => (ir.profiles[0].tables[0].scope.conditions[0].attribute = 'ghost'),
			/expected a scalar attribute of the table/,
		],
		[
			'a scope reference without a field',
			(ir) => (ir.profiles[0].tables[0].scope.conditions[0].field = ''),
			/expected an equals condition/,
		],
		...['', 'customer-id', '__proto__', 'constructor', undefined].map(
			(param) =>
				/** @type {[string, (ir: any) => void, RegExp]} */ ([
					`a client parameter named ${JSON.stringify(param)}`,
					(ir) =>
						(ir.profiles[0].tables[0].scope.conditions[0] = {
							attribute: 'customerId',
							operator: 'equals',
							source: 'param',
							param,
						}),
					/expected an equals condition/,
				]),
		),
		[
			'a fractional retention',
			(ir) => (ir.profiles[0].retentionMs = 1.5),
			/retentionMs: expected a positive integer/,
		],
		[
			'a table hash that does not match the table',
			(ir) => (ir.tables[0].attributes[1].type = { kind: 'scalar', scalar: 'ID' }),
			/tables\[0\]\.hash: does not match the table/,
		],
		[
			'a reserved type name',
			(ir) => (ir.tables[0].typeName = 'HarperValue'),
			/"HarperValue" is reserved/,
		],
		[
			'a read-only flag that contradicts the attribute',
			(ir) => {
				const order = ir.tables.find((/** @type {any} */ t) => t.name === 'Order');
				order.attributes.find((/** @type {any} */ a) => a.computed).readOnly = false;
			},
			/readOnly: must hold exactly for server-managed and computed attributes/,
		],
		[
			'an affinity that contradicts the attribute type',
			(ir) => (ir.tables[0].storage.columns[0].affinity = 'INTEGER'),
			/affinity: does not match the attribute type/,
		],
		[
			'projections that do not follow from the attributes',
			(ir) => ir.tables[0].projections.insert.pop(),
			/projections: do not follow from the attributes/,
		],
		[
			'a schema hash that does not match the tables',
			(ir) => (ir.schemaHash = ir.tables[0].hash),
			/\$\.schemaHash: does not match the tables/,
		],
		[
			'a profile hash that does not match the profile',
			(ir) => (ir.profiles[0].retentionMs += 1),
			/profiles\[0\]\.hash: does not match the profile/,
		],
		[
			'a hello-frame hash that does not match the profile tables',
			(ir) => (ir.profiles[0].schemaHash = ir.schemaHash),
			/profiles\[0\]\.schemaHash: does not match/,
		],
		[
			'a deprecation that is not { reason, sunset }',
			(ir) => (ir.tables[0].attributes[1].deprecated = { reason: 7 }),
			/attributes\[1\]\.deprecated: expected \{ reason, sunset \}/,
		],
		[
			'a nested deprecation that is not an object',
			(ir) => (ir.types[0].attributes[0].deprecated = true),
			/types\[0\]\.attributes\[0\]\.deprecated: expected/,
		],
		[
			'an omitted attribute that is also stored',
			(ir) => (ir.tables[0].omitted = [{ name: ir.tables[0].attributes[1].name, readOnly: false }]),
			/omitted\[0\]: ".*" is also an attribute/,
		],
		[
			'an omitted attribute without readOnly',
			(ir) => (ir.tables[0].omitted = [{ name: 'gone' }]),
			/omitted\[0\]: expected \{ name, readOnly \}/,
		],
		[
			'a writable omitted attribute on a table still replaceable in full',
			(ir) => (ir.tables[1].omitted = [{ name: 'gone', readOnly: false }]),
			/tables\[1\]\.projections\.upsert: must be null exactly when/,
		],
		[
			'an omitted attribute the hash does not cover',
			(ir) => (ir.tables[0].omitted = [{ name: 'gone', readOnly: true }]),
			/tables\[0\]\.hash: does not match the table/,
		],
	];
	it.each(corruptions)('rejects %s', (_, corrupt, message) => {
		const ir = validIR();
		corrupt(ir);
		expect(() => assertSchemaIR(ir)).toThrow(message);
	});

	it('rejects values that are not an IR at all', () => {
		expect(() => assertSchemaIR(null)).toThrow(/expected an object/);
		expect(() => assertSchemaIR([])).toThrow(/expected an object/);
	});
});

describe('assertSchemaIR profile functions', () => {
	/** @returns {any} an IR whose profiles declare functions; profiles[0] is my-orders */
	const withFunctions = () =>
		JSON.parse(
			JSON.stringify(buildSchemaIR({ tables: spikeTables(), syncProfiles: functionProfiles() })),
		);

	it('accepts what buildSchemaIR produces, and hashes the functions into the profile', () => {
		const ir = withFunctions();
		expect(() => assertSchemaIR(ir)).not.toThrow();
		expect(ir.profiles[0].functions).toEqual([
			{ name: 'ping', reads: [] },
			{
				name: 'spendSummary',
				reads: [{ database: 'data', table: 'Order', attributes: ['amount', 'customerId'] }],
			},
		]);
		const plain = buildSchemaIR({ tables: spikeTables(), syncProfiles: spikeProfiles() });
		expect(ir.profiles[0].hash).not.toBe(plain.profiles[0].hash);
		// The profile's tables are the same, so the hello-frame hash is too.
		expect(ir.profiles[0].schemaHash).toBe(plain.profiles[0].schemaHash);
	});

	it('hashes a profile without functions as it did before functions were declared', () => {
		const [profile] = buildSchemaIR({
			tables: spikeTables(),
			syncProfiles: spikeProfiles(),
		}).profiles;
		expect(profile.hash).toBe(
			hashCanonical({
				irVersion: 1,
				profile: {
					name: profile.name,
					direction: profile.direction,
					retentionMs: profile.retentionMs,
					tables: profile.tables,
				},
			}),
		);
	});

	/** @type {[string, (ir: any) => void, RegExp][]} */
	const corruptions = [
		[
			'an empty function list',
			(ir) => (ir.profiles[0].functions = []),
			/functions: expected a non-empty array/,
		],
		[
			'a function name that is not an identifier',
			(ir) => (ir.profiles[0].functions[0].name = 'spend-summary'),
			/functions\[0\]: expected a function named by an identifier/,
		],
		[
			'a function listed twice',
			(ir) => ir.profiles[0].functions.push(ir.profiles[0].functions[0]),
			/function "ping" is listed twice/,
		],
		[
			'a read of a table outside the profile',
			(ir) => (ir.profiles[0].functions[1].reads[0].table = 'Product'),
			/reads\[0\]: does not reference one of the profile's tables/,
		],
		[
			'a table read twice',
			(ir) => ir.profiles[0].functions[1].reads.push(ir.profiles[0].functions[1].reads[0]),
			/reads\[1\]: reads a table twice/,
		],
		[
			'a read of no attributes',
			(ir) => (ir.profiles[0].functions[1].reads[0].attributes = []),
			/attributes: expected at least one attribute/,
		],
		[
			'a read of an unknown attribute',
			(ir) => ir.profiles[0].functions[1].reads[0].attributes.push('ghost'),
			/attributes: expected distinct attribute names/,
		],
		[
			'functions the profile hash does not cover',
			(ir) => ir.profiles[0].functions[1].reads[0].attributes.push('status'),
			/profiles\[0\]\.hash: does not match the profile/,
		],
	];
	it.each(corruptions)('rejects %s', (_, corrupt, message) => {
		const ir = withFunctions();
		corrupt(ir);
		expect(() => assertSchemaIR(ir)).toThrow(message);
	});
});
