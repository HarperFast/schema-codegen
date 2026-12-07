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
import { applyClientContract } from './clientContract.js';
import {
	assertContractManifest,
	buildContractManifest,
	hashContractManifest,
	MANIFEST_VERSION,
	serializeContractManifest,
} from './contractManifest.js';
import { GENERATOR } from './generator.js';

/**
 * Generates a client the way the component and CLI do, from freshly built live-table fixtures.
 * @param {unknown} [contract] the parsed `harper-contract.yaml`
 * @param {{ tables?: any[], platform?: 'swift' | 'kotlin', build?: string, generator?: string }} [options]
 */
function manifestOf(contract, options = {}) {
	const ir = buildSchemaIR({
		tables: options.tables ?? spikeTables(),
		syncProfiles: functionProfiles(),
		generator: options.generator ?? '@harperfast/schema-codegen@test',
	});
	const client = applyClientContract(ir, contract, { build: options.build });
	return buildContractManifest(client.ir, {
		platform: options.platform ?? 'swift',
		app: client.app,
		build: client.build,
		schemaHash: client.schemaHash,
		functions: client.functions,
	});
}

/** The spike schema after the server added an attribute to Product. */
function withProductSku() {
	const tables = spikeTables();
	tables[0].attributes.push({ name: 'sku', type: 'String', indexed: {} });
	return tables;
}

const narrow = { app: 'com.example.shop', select: { Product: ['name', 'price'], Order: '*' } };

describe('buildContractManifest', () => {
	it('splits each table into the fields read, filtered and sorted on, and written', () => {
		const manifest = manifestOf(narrow, { build: '3.1 (40)' });
		expect(manifest).toMatchObject({
			// A manifest that calls no functions is version 1, as it always was.
			manifestVersion: 1,
			app: 'com.example.shop',
			platform: 'swift',
			build: '3.1 (40)',
			// The codegen that wrote the manifest, not the one that wrote the IR.
			generator: GENERATOR,
			irVersion: 1,
			schemaHash: buildSchemaIR({ tables: spikeTables(), syncProfiles: spikeProfiles() })
				.schemaHash,
			functions: [],
		});
		expect(manifest.tables.map((table) => table.name)).toEqual(['Order', 'Product']);
		const [order, product] = manifest.tables;
		expect(product).toEqual({
			database: 'data',
			name: 'Product',
			primaryKey: 'id',
			sealed: false,
			read: [
				{ name: 'id', type: { kind: 'scalar', scalar: 'ID' }, optional: false },
				{ name: 'name', type: { kind: 'scalar', scalar: 'String' }, optional: true },
				{ name: 'price', type: { kind: 'scalar', scalar: 'Float' }, optional: true },
			],
			filter: [],
			write: ['id', 'name', 'price'],
		});
		expect(order.read.map((field) => field.name)).toEqual([
			'amount',
			'customerId',
			'id',
			'points',
			'status',
		]);
		expect(order.filter).toEqual(['customerId', 'status']);
		// points is computed: read, never written.
		expect(order.write).toEqual(['amount', 'customerId', 'id', 'status']);
	});

	it('resolves the frozen default into an explicit list of every field', () => {
		const manifest = manifestOf(undefined);
		expect(manifest.app).toBeNull();
		expect(manifest.build).toBeNull();
		expect(
			manifest.tables.map((table) => [table.name, table.read.map((field) => field.name)]),
		).toEqual([
			['Order', ['amount', 'customerId', 'id', 'points', 'status']],
			['Product', ['category', 'id', 'name', 'price']],
			['Report', ['body', 'id', 'title']],
		]);
	});

	it('lists the nested types the selected fields reach', () => {
		const ir = buildSchemaIR({ tables: coverageTables(), types: coverageTypes() });
		const { ir: narrowed } = applyClientContract(ir, { select: { Customer: ['address'] } });
		const manifest = buildContractManifest(narrowed, { platform: 'kotlin' });
		expect(manifest.types).toEqual([
			{
				name: 'Address',
				attributes: [
					{ name: 'city', type: { kind: 'scalar', scalar: 'String' }, optional: false },
					{ name: 'geo', type: { kind: 'object', type: 'Geo' }, optional: true },
					{ name: 'street', type: { kind: 'scalar', scalar: 'String' }, optional: true },
				],
			},
			{
				name: 'Geo',
				attributes: [
					{ name: 'lat', type: { kind: 'scalar', scalar: 'Float' }, optional: true },
					{ name: 'lng', type: { kind: 'scalar', scalar: 'Float' }, optional: true },
				],
			},
		]);
	});

	it('serializes deterministically, with a hash anyone can recompute from the manifest', () => {
		const manifest = manifestOf(narrow);
		const text = serializeContractManifest(manifest);
		expect(text).toBe(serializeContractManifest(manifestOf(narrow)));
		const parsed = JSON.parse(text);
		expect(hashContractManifest(parsed)).toBe(manifest.hash);
		expect(manifest.hash).toMatch(/^[0-9a-f]{64}$/);
	});
});

describe('manifest hash', () => {
	it('is stable across regenerations when nothing changes, whatever the input order', () => {
		const reordered = spikeTables().reverse();
		for (const table of reordered) table.attributes.reverse();
		expect(manifestOf(narrow).hash).toBe(manifestOf(narrow).hash);
		expect(manifestOf(narrow, { tables: reordered }).hash).toBe(manifestOf(narrow).hash);
		expect(manifestOf(undefined, { tables: reordered }).hash).toBe(manifestOf(undefined).hash);
	});

	it('changes when the selection changes', () => {
		const base = manifestOf(narrow).hash;
		expect(manifestOf({ select: { Product: ['name'], Order: '*' } }).hash).not.toBe(base);
		expect(
			manifestOf({ select: { Product: ['name', 'price'], Order: '*', Report: ['title'] } }).hash,
		).not.toBe(base);
		expect(manifestOf(undefined).hash).not.toBe(base);
	});

	it('does not change when the server adds a field the client does not select', () => {
		expect(manifestOf(narrow, { tables: withProductSku() }).hash).toBe(manifestOf(narrow).hash);
		// The full schema did change, and the manifest records which one the client was built from.
		expect(manifestOf(narrow, { tables: withProductSku() }).schemaHash).not.toBe(
			manifestOf(narrow).schemaHash,
		);
		// Without a contract every field is selected, so a regeneration picks the new field up.
		expect(manifestOf(undefined, { tables: withProductSku() }).hash).not.toBe(
			manifestOf(undefined).hash,
		);
	});

	it('changes when a selected field changes type or nullability', () => {
		const retyped = spikeTables();
		retyped[0].attributes[2] = { name: 'price', type: 'Int' };
		expect(manifestOf(narrow, { tables: retyped }).hash).not.toBe(manifestOf(narrow).hash);
		const required = spikeTables();
		required[0].attributes[1] = { name: 'name', type: 'String', nullable: false };
		expect(manifestOf(narrow, { tables: required }).hash).not.toBe(manifestOf(narrow).hash);
	});

	it('identifies the fields, not who published them', () => {
		const base = manifestOf(narrow).hash;
		expect(manifestOf({ ...narrow, app: 'com.other' }).hash).toBe(base);
		expect(manifestOf(narrow, { platform: 'kotlin', build: '9', generator: 'other@1' }).hash).toBe(
			base,
		);
	});
});

describe('manifest functions', () => {
	const calling = (/** @type {string[]} */ functions) => manifestOf({ ...narrow, functions });

	it('lists the functions the client calls, sorted, without their reads', () => {
		const manifest = calling(['spendSummary', 'priceBand', 'ping']);
		expect(manifest.functions).toEqual(['ping', 'priceBand', 'spendSummary']);
		expect(JSON.stringify(manifest)).not.toContain('"reads"');
		expect(hashContractManifest(JSON.parse(serializeContractManifest(manifest)))).toBe(
			manifest.hash,
		);
	});

	it('changes the hash when the list changes, whatever its order', () => {
		const none = manifestOf(narrow).hash;
		const one = calling(['spendSummary']).hash;
		const two = calling(['spendSummary', 'ping']);
		expect(new Set([none, one, two.hash]).size).toBe(3);
		expect(calling(['ping', 'spendSummary']).hash).toBe(two.hash);
		expect(calling(['spendSummary', 'ping', 'ping']).hash).toBe(two.hash);
		// The hash sorts the list itself, so a list written in another order hashes the same.
		expect(hashContractManifest({ ...two, functions: ['spendSummary', 'ping'] })).toBe(two.hash);
	});

	it('is version 2 when it lists functions, and version 1, as before, when it lists none', () => {
		expect(MANIFEST_VERSION).toBe(2);
		expect(calling(['ping']).manifestVersion).toBe(2);
		expect(calling([]).manifestVersion).toBe(1);
		expect(manifestOf(narrow).manifestVersion).toBe(1);
	});

	it('hashes a manifest that calls no functions as 2.3.0 did, so existing builds keep their contracts', () => {
		const manifest = manifestOf(narrow);
		expect(manifest.functions).toEqual([]);
		const { manifestVersion, irVersion, tables, types } = manifest;
		expect(manifest.hash).toBe(hashCanonical({ manifestVersion, irVersion, tables, types }));
		// The hashes 2.3.0 computed for these selections of the fixture schema.
		expect(manifest.hash).toBe('43b772c0d94e028d0b5577fccb1dd95f312ac5245dd00ef7449edf9aebf118d0');
		expect(manifestOf(undefined).hash).toBe(
			'313de704e99649b5d4effcfeacf92d1054ccb847de17157566b39f8a3944f9f5',
		);
		// A manifest written before functions were listed has no member at all.
		const { functions: _, ...older } = manifest;
		expect(hashContractManifest(older)).toBe(manifest.hash);
	});

	it('records the codegen that wrote the manifest, not the one that wrote the IR', () => {
		expect(manifestOf(narrow, { generator: '@harperfast/schema-codegen@2.1.0' }).generator).toBe(
			GENERATOR,
		);
	});
});

describe('assertContractManifest', () => {
	/** @param {any} type a field's type */
	const withType = (type) => {
		const manifest = manifestOf(narrow);
		const [table, ...rest] = manifest.tables;
		const [field, ...fields] = table.read;
		return { ...manifest, tables: [{ ...table, read: [{ ...field, type }, ...fields] }, ...rest] };
	};

	it('accepts a manifest it built, and refuses one from a newer generator', () => {
		const manifest = manifestOf(narrow);
		expect(() => assertContractManifest(manifest, 'm')).not.toThrow();
		expect(() =>
			assertContractManifest({ ...manifest, manifestVersion: MANIFEST_VERSION + 1 }, 'm'),
		).toThrow('newer than this generator reads');
	});

	it('checks field types all the way down, so a malformed one fails with a message', () => {
		const at = 'Invalid contract manifest m at $.tables[0].read[0].type';
		expect(() => assertContractManifest(withType({ kind: 'tuple' }), 'm')).toThrow(
			`${at}: unknown type kind "tuple"`,
		);
		expect(() =>
			assertContractManifest(withType({ kind: 'array', elementNullable: false }), 'm'),
		).toThrow(`${at}.element: expected a type`);
		expect(() =>
			assertContractManifest(
				withType({
					kind: 'array',
					elementNullable: false,
					element: { kind: 'record', database: 'data' },
				}),
				'm',
			),
		).toThrow(`${at}.element: expected a database and a table`);
		expect(() => assertContractManifest(withType({ kind: 'object' }), 'm')).toThrow(
			`${at}: expected a type name`,
		);
		expect(() =>
			assertContractManifest(
				withType({ kind: 'array', element: { kind: 'scalar', scalar: 'Int' } }),
				'm',
			),
		).toThrow(`${at}: expected elementNullable to be a boolean`);
	});

	it('accepts a manifest without functions, and refuses malformed ones', () => {
		const { functions: _, ...older } = manifestOf(narrow);
		expect(() => assertContractManifest(older, 'm')).not.toThrow();
		const manifest = manifestOf({ ...narrow, functions: ['ping'] });
		for (const functions of ['ping', [1], ['spend-summary'], null]) {
			expect(() => assertContractManifest({ ...manifest, functions }, 'm')).toThrow(
				'Invalid contract manifest m at $.functions: expected an array of function names',
			);
		}
		expect(() => assertContractManifest({ ...manifest, functions: ['ping', 'ping'] }, 'm')).toThrow(
			'Invalid contract manifest m at $.functions: lists a function twice',
		);
	});

	it('refuses a version that does not match the functions, so a contract has one hash', () => {
		const message =
			'a manifest that lists functions is version 2, and one that lists none is version 1';
		const calling = manifestOf({ ...narrow, functions: ['ping'] });
		expect(() => assertContractManifest({ ...calling, manifestVersion: 1 }, 'm')).toThrow(
			`$.manifestVersion: expected 2: ${message}`,
		);
		const none = manifestOf(narrow);
		expect(() => assertContractManifest({ ...none, manifestVersion: 2 }, 'm')).toThrow(
			`$.manifestVersion: expected 1: ${message}`,
		);
		expect(() => assertContractManifest({ ...calling, functions: [] }, 'm')).toThrow(
			`$.manifestVersion: expected 1: ${message}`,
		);
	});

	it('refuses a field that is written but not read', () => {
		const manifest = manifestOf(narrow);
		const [table, ...rest] = manifest.tables;
		const unread = { ...table, write: [...table.write, 'ghost'] };
		expect(() => assertContractManifest({ ...manifest, tables: [unread, ...rest] }, 'm')).toThrow(
			'Invalid contract manifest m at $.tables[0].write: ghost is written but not read',
		);
	});
});
