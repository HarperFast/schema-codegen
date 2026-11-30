import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	coverageTables,
	coverageTypes,
	spikeProfiles,
	spikeTables,
} from '../../test/fixtures/clientSchema.js';
import { buildSchemaIR } from './buildSchemaIR.js';
import {
	applyClientContract,
	loadClientContractFile,
	parseClientContract,
} from './clientContract.js';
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
		expect(parseClientContract(undefined)).toEqual({ app: null, build: null, select: null });
		expect(parseClientContract({ app: 'com.example.shop', build: 212 })).toEqual({
			app: 'com.example.shop',
			build: '212',
			select: null,
		});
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

	it("keeps a computed attribute's inputs and a kept sync profile's scope attributes", () => {
		const { ir: narrowed } = applyClientContract(spike(), { select: { Order: ['points'] } });
		const order = table(narrowed, 'Order');
		// points = Math.round((amount || 0) * (status == 'open' ? 10 : 25)); my-orders scopes by customerId.
		expect(order.attributes.map((attribute) => attribute.name).sort()).toEqual([
			'amount',
			'customerId',
			'id',
			'points',
			'status',
		]);
		expect(order.omitted).toBeUndefined();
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
