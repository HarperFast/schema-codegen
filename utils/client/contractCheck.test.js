import { describe, expect, it } from 'vitest';
import { coverageTables, coverageTypes } from '../../test/fixtures/clientSchema.js';
import {
	irAt,
	manifestOf,
	NEWER,
	OLDER,
	readOnlyField,
	REASON,
	SUNSET,
} from '../../test/fixtures/contractLifecycle.js';
import { buildSchemaIR } from './buildSchemaIR.js';
import { checkContractManifest, todayUTC } from './contractCheck.js';

const BEFORE_SUNSET = '2027-02-28';

describe('checkContractManifest', () => {
	it('passes a manifest the schema still serves', () => {
		const manifest = manifestOf(irAt('active'), OLDER);
		expect(checkContractManifest(manifest, irAt('active'), { date: BEFORE_SUNSET })).toEqual({
			hash: manifest.hash,
			ok: true,
			errors: [],
			warnings: [],
		});
	});

	it('warns on a deprecated field with its reason and sunset date', () => {
		const manifest = manifestOf(irAt('active'), OLDER);
		const result = checkContractManifest(manifest, irAt('deprecated'), { date: BEFORE_SUNSET });
		expect(result.ok).toBe(true);
		expect(result.warnings).toEqual([
			{
				level: 'warning',
				code: 'DEPRECATED',
				database: 'data',
				table: 'Product',
				attribute: 'name',
				message: `data.Product.name is deprecated: ${REASON} (sunset ${SUNSET})`,
			},
		]);
		expect(
			checkContractManifest(manifestOf(irAt('active'), NEWER), irAt('deprecated'), {
				date: BEFORE_SUNSET,
			}).warnings,
		).toEqual([]);
	});

	it('fails a manifest that selects a field whose sunset date has arrived', () => {
		const manifest = manifestOf(irAt('deprecated'), OLDER);
		for (const date of [SUNSET, '2027-03-02']) {
			const result = checkContractManifest(manifest, irAt('deprecated'), { date });
			expect(result.ok).toBe(false);
			expect(result.errors).toEqual([
				expect.objectContaining({
					code: 'SUNSET_REACHED',
					attribute: 'name',
					message: `data.Product.name reached its sunset date ${SUNSET} and may be removed: ${REASON}`,
				}),
			]);
			expect(result.warnings).toEqual([]);
		}
	});

	it('fails a manifest that selects a table or field the schema no longer has', () => {
		const manifest = manifestOf(irAt('active'), {
			select: { Product: ['name', 'price'], Report: '*' },
		});
		const ir = irAt('removed', (tables) => tables.splice(2, 1));
		expect(
			checkContractManifest(manifest, ir, { date: BEFORE_SUNSET }).errors.map((error) => [
				error.code,
				error.message,
			]),
		).toEqual([
			['FIELD_MISSING', 'data.Product.name is not in the schema'],
			['TABLE_MISSING', 'data.Report is not in the schema'],
		]);
	});

	it('fails on a retyped field, one that may now be missing, and one it can no longer write', () => {
		const manifest = manifestOf(
			irAt('active', (tables) => {
				tables[0].attributes.find((/** @type {any} */ a) => a.name === 'category').nullable = false;
			}),
			{ select: { Product: ['name', 'price', 'category'] } },
		);
		const result = checkContractManifest(
			manifest,
			irAt('renamed', (tables) => {
				tables[0].attributes.find((/** @type {any} */ a) => a.name === 'price').type = 'Int';
			}),
			{ date: BEFORE_SUNSET },
		);
		expect(result.errors.map((error) => [error.code, error.message])).toEqual([
			[
				'FIELD_NOW_OPTIONAL',
				'data.Product.category may now be missing, and this client requires it',
			],
			[
				'FIELD_TYPE_CHANGED',
				'data.Product.price is Int in the schema, and this client reads it as Float',
			],
			[
				'FIELD_NOT_WRITABLE',
				'data.Product.name is no longer writable, and this client can write it',
			],
		]);
		expect(result.warnings.map((warning) => warning.code)).toEqual(['DEPRECATED']);
	});

	it('checks the nested types a manifest selects whole', () => {
		const ir = buildSchemaIR({ tables: coverageTables(), types: coverageTypes() });
		const manifest = manifestOf(ir, { select: { Customer: ['address'] } });
		const types = coverageTypes();
		const address = types.get('Address');
		address.attributes = address.attributes.filter((/** @type {any} */ a) => a.name !== 'street');
		address.attributes.find((/** @type {any} */ a) => a.name === 'city').deprecated = {
			reason: 'Use locality',
			sunset: '2026-01-01',
		};
		const result = checkContractManifest(
			manifest,
			buildSchemaIR({ tables: coverageTables(), types }),
			{ date: BEFORE_SUNSET },
		);
		expect(result.errors.map((error) => [error.code, error.type, error.attribute])).toEqual([
			['SUNSET_REACHED', 'Address', 'city'],
			['FIELD_MISSING', 'Address', 'street'],
		]);
	});

	it('fails a manifest whose contents do not match its hash', () => {
		const manifest = manifestOf(irAt('active'), OLDER);
		const edited = {
			...manifest,
			tables: manifest.tables.map((table) => ({ ...table, write: [] })),
		};
		expect(checkContractManifest(edited, irAt('active')).errors).toEqual([
			expect.objectContaining({ code: 'MANIFEST_HASH_MISMATCH' }),
		]);
	});

	it('judges sunsets against today by default and refuses a malformed date', () => {
		expect(todayUTC(new Date('2026-12-07T23:59:59Z'))).toBe('2026-12-07');
		const manifest = manifestOf(irAt('active'), OLDER);
		expect(checkContractManifest(manifest, irAt('active')).ok).toBe(true);
		expect(() => checkContractManifest(manifest, irAt('active'), { date: '2027-02-30' })).toThrow(
			'expected a date as YYYY-MM-DD',
		);
		expect(() => checkContractManifest(manifest, irAt('active'), { date: 'tomorrow' })).toThrow(
			'expected a date as YYYY-MM-DD',
		);
	});

	it('warns that inserts are rejected when a required field the client does not send appears', () => {
		const manifest = manifestOf(irAt('active'), OLDER);
		const result = checkContractManifest(
			manifest,
			irAt('active', (tables) =>
				tables[0].attributes.push({ name: 'sku', type: 'String', nullable: false }),
			),
			{ date: BEFORE_SUNSET },
		);
		expect(result.ok).toBe(true);
		expect(result.warnings.map((warning) => [warning.code, warning.message])).toEqual([
			[
				'INSERT_REJECTED',
				'data.Product.sku is required on insert and this client does not send it, so its inserts into data.Product are rejected',
			],
		]);
		const reader = ['id', 'name', 'price'].reduce(
			(narrowed, field) => readOnlyField(narrowed, 'Product', field),
			manifest,
		);
		expect(
			checkContractManifest(
				reader,
				irAt('active', (tables) =>
					tables[0].attributes.push({ name: 'sku', type: 'String', nullable: false }),
				),
				{ date: BEFORE_SUNSET },
			).warnings,
		).toEqual([]);
	});
});
