import { describe, expect, it } from 'vitest';
import {
	coverageTables,
	coverageTypes,
	functionProfiles,
} from '../../test/fixtures/clientSchema.js';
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

	it('fails a manifest that selects a field past its sunset date, and warns on the day itself', () => {
		const manifest = manifestOf(irAt('deprecated'), OLDER);
		const onTheDay = checkContractManifest(manifest, irAt('deprecated'), { date: SUNSET });
		expect(onTheDay.ok).toBe(true);
		expect(onTheDay.warnings.map((warning) => warning.code)).toEqual(['DEPRECATED']);
		const result = checkContractManifest(manifest, irAt('deprecated'), { date: '2027-03-02' });
		expect(result.ok).toBe(false);
		expect(result.errors).toEqual([
			expect.objectContaining({
				code: 'SUNSET_PASSED',
				attribute: 'name',
				message: `data.Product.name passed its sunset date ${SUNSET} and may be removed: ${REASON}`,
			}),
		]);
		expect(result.warnings).toEqual([]);
	});

	it('fails a selected field whose sunset date is not YYYY-MM-DD', () => {
		const manifest = manifestOf(irAt('deprecated'), OLDER);
		for (const sunset of [
			'2027-3-1',
			'2027/03/01',
			'March 1, 2027',
			'2027-03-01T00:00:00Z',
			'2027-02-30',
		]) {
			const ir = irAt('deprecated', (tables) => {
				tables[0].attributes.find((/** @type {any} */ a) => a.name === 'name').deprecated = {
					reason: REASON,
					sunset,
				};
			});
			const result = checkContractManifest(manifest, ir, { date: BEFORE_SUNSET });
			expect(result.errors).toEqual([
				expect.objectContaining({
					code: 'SUNSET_INVALID',
					attribute: 'name',
					message: `data.Product.name has the sunset date ${JSON.stringify(sunset)}, which is not YYYY-MM-DD, so it cannot be enforced`,
				}),
			]);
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

	it('reads a computed field that names a required attribute as required', () => {
		/** @param {any[]} tables */
		const requireName = (tables) => {
			tables[0].attributes.find((/** @type {any} */ a) => a.name === 'name').nullable = false;
		};
		const manifest = readOnlyField(
			manifestOf(irAt('active', requireName), { select: { Product: ['name'] } }),
			'Product',
			'name',
		);
		/** @param {string} expression */
		const errors = (expression) =>
			checkContractManifest(
				manifest,
				irAt('renamed', (tables) => {
					requireName(tables);
					const attributes = tables[0].attributes;
					attributes.find((/** @type {any} */ a) => a.name === 'title').nullable = false;
					attributes.find((/** @type {any} */ a) => a.name === 'name').computedFromExpression =
						expression;
				}),
				{ date: BEFORE_SUNSET },
			).errors.map((error) => error.code);
		expect(errors('this.title')).toEqual([]);
		expect(errors('title.trim()')).toEqual(['FIELD_NOW_OPTIONAL']);
	});

	it('warns when a field the client filters on is no longer indexed', () => {
		const manifest = manifestOf(irAt('active'), NEWER);
		const result = checkContractManifest(
			manifest,
			irAt('active', (tables) => {
				delete tables[0].attributes.find((/** @type {any} */ a) => a.name === 'category').indexed;
			}),
			{ date: BEFORE_SUNSET },
		);
		expect(result.ok).toBe(true);
		expect(result.warnings).toEqual([
			{
				level: 'warning',
				code: 'FILTER_NOT_INDEXED',
				database: 'data',
				table: 'Product',
				attribute: 'category',
				message: 'data.Product.category is no longer indexed, and this client filters on it',
			},
		]);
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
			['SUNSET_PASSED', 'Address', 'city'],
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

	it('fails a manifest that calls a function no sync profile declares any more', () => {
		const contract = {
			...OLDER,
			select: { Product: ['name', 'price'], Order: ['status'] },
			functions: ['priceBand', 'spendSummary'],
		};
		const declared = irAt('active', undefined, functionProfiles());
		const manifest = manifestOf(declared, contract);
		expect(manifest.functions).toEqual(['priceBand', 'spendSummary']);
		expect(checkContractManifest(manifest, declared, { date: BEFORE_SUNSET }).errors).toEqual([]);

		const profiles = functionProfiles();
		delete (/** @type {any} */ (profiles.profiles['my-orders'].functions).spendSummary);
		const result = checkContractManifest(manifest, irAt('active', undefined, profiles), {
			date: BEFORE_SUNSET,
		});
		expect(result.ok).toBe(false);
		expect(result.errors).toEqual([
			{
				level: 'error',
				code: 'FUNCTION_MISSING',
				function: 'spendSummary',
				message:
					'function spendSummary is not declared by any sync profile in the schema, and this client calls it',
			},
		]);
		expect(
			checkContractManifest(manifest, irAt('active'), { date: BEFORE_SUNSET }).errors.map(
				(error) => [error.code, error.function],
			),
		).toEqual([
			['FUNCTION_MISSING', 'priceBand'],
			['FUNCTION_MISSING', 'spendSummary'],
		]);
	});

	it('fails a manifest whose function list was edited after generation', () => {
		const ir = irAt('active', undefined, functionProfiles());
		const manifest = manifestOf(ir, { ...OLDER, functions: ['priceBand'] });
		const edited = { ...manifest, functions: ['priceBand', 'spendSummary'] };
		expect(
			checkContractManifest(edited, ir, { date: BEFORE_SUNSET }).errors.map((error) => error.code),
		).toContain('MANIFEST_HASH_MISMATCH');
	});

	it('accepts only functions that a profile the build keeps declares', () => {
		// The build selects Order but not Product, so it keeps my-orders and not storefront.
		const contract = {
			...OLDER,
			select: { Order: ['status'] },
			functions: ['spendSummary'],
		};
		const manifest = manifestOf(irAt('active', undefined, functionProfiles()), contract);
		const moved = functionProfiles();
		/** @type {any} */ (moved.profiles.storefront.functions).spendSummary = {
			reads: { Product: ['price'] },
		};
		delete (/** @type {any} */ (moved.profiles['my-orders'].functions).spendSummary);
		const result = checkContractManifest(manifest, irAt('active', undefined, moved), {
			date: BEFORE_SUNSET,
		});
		expect(result.errors).toEqual([
			{
				level: 'error',
				code: 'FUNCTION_MISSING',
				function: 'spendSummary',
				message:
					'this client calls function spendSummary, which only sync profiles it does not keep declare: "storefront" covers data.Product, which it does not select',
			},
		]);
		// A build that selects Product as well keeps storefront, and can call it there.
		const both = manifestOf(irAt('active', undefined, functionProfiles()), {
			...contract,
			select: { Order: ['status'], Product: ['price'] },
		});
		expect(
			checkContractManifest(both, irAt('active', undefined, moved), { date: BEFORE_SUNSET }).errors,
		).toEqual([]);
	});
});
