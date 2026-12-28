import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	coverageTables,
	coverageTypes,
	functionProfiles,
	spikeProfiles,
	spikeTables,
} from '../../test/fixtures/clientSchema.js';
import { buildSchemaIR } from './buildSchemaIR.js';
import { emitKotlinModule } from './emitKotlin.js';
import { emitSwiftPackage } from './emitSwift.js';
import {
	applyClientContract,
	loadClientContractFile,
	parseClientContract,
} from './clientContract.js';
import { buildContractManifest } from './contractManifest.js';
import { assertSchemaIR } from './validateSchemaIR.js';

const spike = () => buildSchemaIR({ tables: spikeTables(), syncProfiles: spikeProfiles() });
const coverage = () => buildSchemaIR({ tables: coverageTables(), types: coverageTypes() });

/**
 * @param {import('./irTypes.js').SchemaIR} ir
 * @param {string} name
 */
function table(ir, name) {
	const found = ir.tables.find((candidate) => candidate.name === name);
	if (!found) throw new Error(`no table ${name}`);
	return found;
}

describe('parseClientContract', () => {
	it('defaults to no app, no build and every field', () => {
		expect(parseClientContract(undefined)).toEqual({
			app: null,
			build: null,
			select: null,
			functions: [],
		});
		expect(parseClientContract({ app: 'com.example.shop', build: '1.10' })).toEqual({
			app: 'com.example.shop',
			build: '1.10',
			select: null,
			functions: [],
		});
	});

	it('refuses an unquoted numeric build, which YAML would have rounded', () => {
		expect(() => parseClientContract({ build: 1.1 })).toThrow(/build must be a quoted string/);
	});

	it('refuses an empty select instead of guessing whether it means everything or nothing', () => {
		expect(() => parseClientContract({ select: null })).toThrow(
			/select must map at least one table[\s\S]*leave it out to select every field/,
		);
		expect(() => parseClientContract({ select: {} })).toThrow(/select must map at least one table/);
	});

	it('reports every problem at once and never treats a typo as "select everything"', () => {
		expect(() =>
			parseClientContract({
				app: 'two\nlines',
				selct: { Product: ['name'] },
				select: { Product: 'name', Order: [1], Report: '*' },
			}),
		).toThrow(
			/unknown key "selct"[\s\S]*app must be a single-line string[\s\S]*select\.Product must be a list[\s\S]*select\.Order must be a list/,
		);
		expect(() => parseClientContract(['Product'])).toThrow(/expected a mapping/);
		expect(() => parseClientContract({ select: ['Product'] })).toThrow(/select must map/);
	});
});

describe('applyClientContract', () => {
	it('uses the schema as it is when nothing is selected, the frozen default', () => {
		const ir = spike();
		const client = applyClientContract(ir, { app: 'shop' }, { build: '1.0 (7)' });
		expect(client.ir).toBe(ir);
		expect(client).toMatchObject({ app: 'shop', build: '1.0 (7)', schemaHash: ir.schemaHash });
		expect(client.diagnostics).toEqual([]);
		expect(() => applyClientContract(ir, undefined, { build: 'two\nlines' })).toThrow(
			/build must be a single-line string/,
		);
	});

	it('narrows tables to the selected fields plus the primary key, as a valid IR', () => {
		const ir = spike();
		const { ir: narrowed, schemaHash } = applyClientContract(ir, {
			select: { Product: ['name'], Report: '*' },
		});
		assertSchemaIR(narrowed);
		expect(schemaHash).toBe(ir.schemaHash);
		expect(narrowed.schemaHash).not.toBe(ir.schemaHash);
		expect(narrowed.tables.map((entry) => entry.name)).toEqual(['Product', 'Report']);
		const product = table(narrowed, 'Product');
		expect(product.attributes.map((attribute) => attribute.name)).toEqual(['id', 'name']);
		expect(product.omitted).toEqual([
			{ name: 'price', readOnly: false },
			{ name: 'category', readOnly: false },
		]);
		expect(product.storage.columns.map((column) => column.name)).toEqual(['id', 'name']);
		expect(product.projections.patch).toEqual([{ name: 'name', optional: true }]);
		expect(product.projections.query).toEqual([]);
		// A full replacement would erase the price and category the client never holds.
		expect(product.projections.upsert).toBeNull();
		// Everything selected: the table is unchanged, hash included.
		expect(table(narrowed, 'Report')).toEqual(table(ir, 'Report'));
	});

	it('keeps a table replaceable when it omits only read-only attributes', () => {
		const { ir: narrowed } = applyClientContract(spike(), {
			select: { Order: ['customerId', 'status', 'amount'] },
		});
		const order = table(narrowed, 'Order');
		expect(order.omitted).toEqual([{ name: 'points', readOnly: true }]);
		expect(order.projections.upsert).not.toBeNull();
	});

	it("keeps a computed attribute's inputs, whether named plainly or as a string", () => {
		const { ir: narrowed } = applyClientContract(spike(), { select: { Order: ['points'] } });
		const order = table(narrowed, 'Order');
		// points = Math.round((amount || 0) * (status == 'open' ? 10 : 25))
		expect(order.attributes.map((attribute) => attribute.name).sort()).toEqual([
			'amount',
			'id',
			'points',
			'status',
		]);
		expect(order.omitted).toEqual([{ name: 'customerId', readOnly: false }]);

		const people = buildSchemaIR({
			tables: [
				{
					tableName: 'Person',
					primaryKey: 'id',
					attributes: [
						{ name: 'id', type: 'ID', isPrimaryKey: true },
						{ name: 'first-name', type: 'String' },
						{ name: 'last\u00e9', type: 'String' },
						{ name: 'nickname', type: 'String' },
						{
							name: 'label',
							type: 'String',
							computed: { from: () => '' },
							computedFromExpression: 'this[\'first-name\'] + " " + this["last\\u00e9"]',
						},
					],
				},
			],
		});
		const person = table(
			applyClientContract(people, { select: { Person: ['label'] } }).ir,
			'Person',
		);
		expect(person.attributes.map((attribute) => attribute.name)).toEqual([
			'id',
			'first-name',
			'last\u00e9',
			'label',
		]);
	});

	it('never lets a sync profile change add or remove a selected field', () => {
		const narrow = { select: { Order: ['amount'] } };
		const before = applyClientContract(spike(), narrow).ir;
		assertSchemaIR(before);
		// my-orders scopes Order by customerId, which the contract leaves out: still a valid profile.
		expect(before.profiles.map((profile) => profile.name)).toEqual(['my-orders']);
		expect(table(before, 'Order').attributes.map((attribute) => attribute.name)).toEqual([
			'id',
			'amount',
		]);

		// The server adds a table to my-orders: the profile no longer applies, the fields stay.
		const tables = [
			...spikeTables(),
			{
				tableName: 'Payment',
				primaryKey: 'id',
				attributes: [
					{ name: 'id', type: 'ID', isPrimaryKey: true },
					{ name: 'customerId', type: 'ID', indexed: {} },
				],
			},
		];
		const profiles = spikeProfiles();
		profiles.profiles['my-orders'].tables.push('Payment');
		const after = applyClientContract(buildSchemaIR({ tables, syncProfiles: profiles }), narrow);
		expect(after.ir.profiles).toEqual([]);
		expect(after.diagnostics.map((diagnostic) => diagnostic.profile)).toContain('my-orders');
		const { profiles: _, ...orderAfter } = table(after.ir, 'Order');
		const { profiles: __, ...orderBefore } = table(before, 'Order');
		expect(orderAfter).toEqual(orderBefore);
		expect(buildContractManifest(after.ir, { platform: 'swift' }).hash).toBe(
			buildContractManifest(before, { platform: 'swift' }).hash,
		);
	});

	it('leaves out a sync profile that covers a table the contract does not select', () => {
		const { ir: narrowed, diagnostics } = applyClientContract(spike(), {
			select: { Order: ['status'] },
		});
		expect(narrowed.profiles.map((profile) => profile.name)).toEqual(['my-orders']);
		expect(table(narrowed, 'Order').profiles).toEqual(['my-orders']);
		expect(diagnostics).toEqual([
			expect.objectContaining({
				level: 'warning',
				code: 'CONTRACT_PROFILE_DROPPED',
				profile: 'storefront',
			}),
		]);
		// The profile's hello hash follows the narrowed table it covers.
		const original = spike().profiles.find((profile) => profile.name === 'my-orders');
		const kept = narrowed.profiles[0];
		expect(kept.hash).toBe(original?.hash);
		expect(kept.schemaHash).not.toBe(original?.schemaHash);
	});

	it('drops nested types only omitted fields reach, and warns about an omitted required field', () => {
		const { ir: narrowed, diagnostics } = applyClientContract(coverage(), {
			select: { Customer: ['email'], Purchase: ['customerId'] },
		});
		assertSchemaIR(narrowed);
		expect(narrowed.types).toEqual([]);
		expect(diagnostics.every((diagnostic) => diagnostic.code === 'CONTRACT_REQUIRED_OMITTED')).toBe(
			true,
		);
		expect(
			diagnostics.map((diagnostic) => `${diagnostic.table}.${diagnostic.attribute}`).sort(),
		).toEqual(['Customer.name', 'Purchase.lines', 'Purchase.total']);
		const kept = applyClientContract(coverage(), { select: { Customer: ['address'] } }).ir;
		expect(kept.types.map((type) => type.name)).toEqual(['Address', 'Geo']);
	});

	it('refuses unknown tables, unknown fields and relationships, all at once', () => {
		expect(() =>
			applyClientContract(spike(), {
				select: { Prodcut: ['name'], Order: ['amount', 'total'] },
			}),
		).toThrow(
			/select\.Prodcut: no generated table is named "Prodcut"[\s\S]*select\.Order: "total" is not a field of data\.Order/,
		);
		expect(() => applyClientContract(coverage(), { select: { Customer: ['purchases'] } })).toThrow(
			/"purchases" is a relationship/,
		);
	});

	it('resolves database.Table keys and refuses ambiguous or duplicate ones', () => {
		const tables = [...spikeTables(), { ...spikeTables()[0], databaseName: 'archive' }];
		const ir = buildSchemaIR({ tables });
		expect(() => applyClientContract(ir, { select: { Product: ['name'] } })).toThrow(
			/names a table in more than one database \(archive, data\); write it as database\.Product/,
		);
		const { ir: narrowed } = applyClientContract(ir, { select: { 'archive.Product': ['price'] } });
		expect(narrowed.tables.map((entry) => `${entry.database}.${entry.name}`)).toEqual([
			'archive.Product',
		]);
		expect(() =>
			applyClientContract(spike(), { select: { Product: '*', 'data.Product': ['name'] } }),
		).toThrow(/data\.Product is selected twice/);
	});

	describe('a table embedding a narrowed table', () => {
		const embedding = () =>
			buildSchemaIR({
				tables: [
					{
						tableName: 'Product',
						primaryKey: 'id',
						attributes: [
							{ name: 'id', type: 'ID', isPrimaryKey: true },
							{ name: 'name', type: 'String' },
							{ name: 'secret', type: 'String' },
						],
					},
					{
						tableName: 'Order',
						primaryKey: 'id',
						attributes: [
							{ name: 'id', type: 'ID', isPrimaryKey: true },
							{ name: 'product', type: 'Product' },
							{ name: 'history', type: 'array', elements: { type: 'Product' } },
							{ name: 'note', type: 'String' },
						],
					},
					{
						tableName: 'Shipment',
						primaryKey: 'id',
						attributes: [
							{ name: 'id', type: 'ID', isPrimaryKey: true },
							{ name: 'order', type: 'Order' },
						],
					},
				],
				types: new Map([
					['Product', { table: 'Product', database: 'data', attributes: [] }],
					['Order', { table: 'Order', database: 'data', attributes: [] }],
				]),
			});
		const narrow = { select: { Product: ['name'], Order: '*', Shipment: '*' } };

		it('keeps the embedding attributes out of every write, transitively, with a warning', () => {
			const { ir: narrowed, diagnostics } = applyClientContract(embedding(), narrow);
			assertSchemaIR(narrowed);
			const order = table(narrowed, 'Order');
			expect(order.projections.unwritable).toEqual(['product', 'history']);
			// The upsert path: no full replacement.
			expect(order.projections.upsert).toBeNull();
			// The patch and insert paths: neither body carries the embedded value.
			expect(order.projections.patch.map((field) => field.name)).toEqual(['note']);
			expect(order.projections.insert.map((field) => field.name)).toEqual(['id', 'note']);
			// Still read.
			expect(order.projections.record.map((field) => field.name)).toContain('product');
			const shipment = table(narrowed, 'Shipment');
			expect(shipment.projections.unwritable).toEqual(['order']);
			expect(shipment.projections.patch).toEqual([]);
			expect(
				diagnostics
					.filter((diagnostic) => diagnostic.code === 'CONTRACT_EMBEDDED_UNWRITABLE')
					.map((diagnostic) => `${diagnostic.table}.${diagnostic.attribute}`),
			).toEqual(['Order.product', 'Order.history', 'Shipment.order']);
		});

		it('generates no upsert or patch that could send the narrowed value', () => {
			const { ir: narrowed } = applyClientContract(embedding(), narrow);
			const swift =
				emitSwiftPackage(narrowed).find((file) => file.path.endsWith('Models.swift'))?.content ??
				'';
			const order = swift.slice(
				swift.indexOf('public struct Order: '),
				swift.indexOf('\nextension HarperTableSchema.Fields where HarperTable == Order '),
			);
			expect(order).toContain(
				'throw HarperEncodingError.replacementUnsupported(type: "Order", attribute: "product")',
			);
			const patch = order.slice(order.indexOf('public struct Patch'));
			expect(patch).toContain('public var note: String?');
			expect(patch).not.toContain('product');
			expect(patch).not.toContain('history');
			const kotlin =
				emitKotlinModule(narrowed).find((file) => file.path.endsWith('Models.kt'))?.content ?? '';
			const kotlinOrder = kotlin.slice(kotlin.indexOf('public data class Order('));
			expect(kotlinOrder).toContain(
				'throw HarperEncodingError.ReplacementUnsupported("Order", "product")',
			);
			const kotlinPatch = kotlinOrder.slice(
				kotlinOrder.indexOf('public data class Patch('),
				kotlinOrder.indexOf('public companion object'),
			);
			expect(kotlinPatch).not.toContain('product');
		});

		it('stays writable when the embedded table is selected whole', () => {
			const { ir: whole, diagnostics } = applyClientContract(embedding(), {
				select: { Product: '*', Order: '*' },
			});
			expect(table(whole, 'Order').projections.unwritable).toEqual([]);
			expect(table(whole, 'Order').projections.upsert).not.toBeNull();
			expect(diagnostics).toEqual([]);
		});
	});

	it('refuses a field that embeds a table the contract does not select', () => {
		const tables = [
			...spikeTables(),
			{
				tableName: 'Shelf',
				databaseName: 'data',
				primaryKey: 'id',
				attributes: [
					{ name: 'id', type: 'ID', isPrimaryKey: true },
					{ name: 'featured', type: 'Product' },
				],
			},
		];
		const types = new Map([['Product', { table: 'Product', database: 'data', attributes: [] }]]);
		const ir = buildSchemaIR({ tables, types });
		expect(() => applyClientContract(ir, { select: { Shelf: ['featured'] } })).toThrow(
			/Shelf\.featured embeds table data\.Product, which the client contract does not select/,
		);
		const { ir: narrowed } = applyClientContract(ir, {
			select: { Shelf: ['featured'], Product: ['name'] },
		});
		assertSchemaIR(narrowed);
	});

	it('selecting everything leaves every hash as the schema has it', () => {
		const ir = spike();
		const { ir: narrowed } = applyClientContract(ir, {
			select: { Product: '*', Order: '*', Report: '*' },
		});
		expect(narrowed.schemaHash).toBe(ir.schemaHash);
		expect(narrowed.profiles).toEqual(ir.profiles);
	});
});

describe('client contract functions', () => {
	const withFunctions = () =>
		buildSchemaIR({ tables: spikeTables(), syncProfiles: functionProfiles() });

	it('parses the functions a client calls into a sorted list, [] when it calls none', () => {
		expect(
			parseClientContract({ functions: ['spendSummary', 'ping', 'spendSummary'] }).functions,
		).toEqual(['ping', 'spendSummary']);
		expect(parseClientContract({ functions: [] }).functions).toEqual([]);
		expect(parseClientContract({ app: 'shop' }).functions).toEqual([]);
	});

	it('refuses functions that are not a list of function names', () => {
		for (const functions of ['spendSummary', null, { spendSummary: true }, [1]]) {
			expect(() => parseClientContract({ functions })).toThrow(
				/functions must be a list of function names/,
			);
		}
		expect(() => parseClientContract({ functions: ['spend-summary', 'ping'] })).toThrow(
			/functions: "spend-summary" is not a function name/,
		);
		expect(() => parseClientContract({ function: ['ping'] })).toThrow(/unknown key "function"/);
	});

	it('checks each function against the profiles the client keeps', () => {
		const ir = withFunctions();
		const all = applyClientContract(ir, { functions: ['spendSummary', 'priceBand'] });
		expect(all.functions).toEqual(['priceBand', 'spendSummary']);
		expect(all.ir).toBe(ir);
		const narrowed = applyClientContract(ir, {
			select: { Order: ['status'] },
			functions: ['spendSummary'],
		});
		expect(narrowed.functions).toEqual(['spendSummary']);
		// spendSummary reads Order.amount and customerId, which the client omits: the server owns
		// the reads, so the narrowed IR keeps them and stays valid.
		assertSchemaIR(narrowed.ir);
		expect(narrowed.ir.profiles.map((profile) => profile.name)).toEqual(['my-orders']);
		expect(narrowed.ir.profiles[0].functions).toEqual(ir.profiles[0].functions);
	});

	it('refuses a function no profile declares, naming the ones that are', () => {
		expect(() => applyClientContract(withFunctions(), { functions: ['spendSumary'] })).toThrow(
			'no sync profile declares a function named "spendSumary" (declared: ping, priceBand, spendSummary)',
		);
		expect(() => applyClientContract(spike(), { functions: ['spendSummary'] })).toThrow(
			'no sync profile declares a function named "spendSummary" (no profile the client keeps declares functions)',
		);
	});

	it('refuses a function whose profile the selection leaves out', () => {
		expect(() =>
			applyClientContract(withFunctions(), {
				select: { Order: '*' },
				functions: ['priceBand', 'spendSummary'],
			}),
		).toThrow(
			'functions: "priceBand" is declared by sync profile "storefront", which the client leaves out because it covers a table the contract does not select',
		);
	});

	it('refuses a function whose profile has errors, and says so', () => {
		const document = functionProfiles();
		document.profiles['my-orders'].functions.spendSummary.reads.Order.push('amout');
		const ir = buildSchemaIR({ tables: spikeTables(), syncProfiles: document });
		expect(() => applyClientContract(ir, { functions: ['spendSummary'] })).toThrow(
			'(declared: priceBand; sync profile "my-orders" has errors and is left out)',
		);
	});
});

describe('loadClientContractFile', () => {
	it('reads YAML or JSON, and refuses a missing file rather than widening the client', async () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-contract-'));
		try {
			const yaml = path.join(directory, 'harper-contract.yaml');
			fs.writeFileSync(
				yaml,
				"app: com.example.shop\nselect:\n  Product: [id, name]\n  Order: '*'\n",
			);
			expect(await loadClientContractFile(yaml)).toEqual({
				app: 'com.example.shop',
				select: { Product: ['id', 'name'], Order: '*' },
			});
			const json = path.join(directory, 'contract.json');
			fs.writeFileSync(json, '{"select":{"Report":["title"]}}');
			expect(await loadClientContractFile(json)).toEqual({ select: { Report: ['title'] } });
			const empty = path.join(directory, 'empty.yaml');
			fs.writeFileSync(empty, '');
			expect(await loadClientContractFile(empty)).toEqual({});
			await expect(loadClientContractFile(path.join(directory, 'nope.yaml'))).rejects.toThrow(
				/does not exist/,
			);
		} finally {
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});
});
