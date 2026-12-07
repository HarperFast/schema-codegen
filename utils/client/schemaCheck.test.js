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
	registryEntry,
} from '../../test/fixtures/contractLifecycle.js';
import { buildSchemaIR } from './buildSchemaIR.js';
import { contractsFromManifests, parseContractRegistry } from './contractSources.js';
import { checkSchemaAgainstContracts } from './schemaCheck.js';

const older = [
	manifestOf(irAt('active'), OLDER, 'swift'),
	manifestOf(irAt('active'), OLDER, 'kotlin'),
];
const newer = [manifestOf(irAt('active'), NEWER, 'swift')];

/** @param {(tables: any[], types: Map<string, any>) => void} [mutate] */
function coverageIR(mutate) {
	const tables = coverageTables();
	const types = coverageTypes();
	mutate?.(tables, types);
	return buildSchemaIR({ tables, types });
}

/**
 * Each manifest as its own live contract, with `index + 1` devices.
 * @param {import('./contractManifest.js').ContractManifest[]} manifests
 */
function live(manifests) {
	return parseContractRegistry(
		manifests.map((manifest, index) => registryEntry([manifest], { liveDevices: index + 1 })),
		'r',
	).contracts;
}

/**
 * @param {any[]} attributes
 * @param {string} name
 */
const named = (attributes, name) => attributes.find((attribute) => attribute.name === name);

/**
 * @param {{ olderStatus?: string | null }} [options] null leaves the older contract out
 */
function registry({ olderStatus = 'active' } = {}) {
	return parseContractRegistry(
		[
			...(olderStatus === null
				? []
				: [registryEntry(older, { liveDevices: 120, status: olderStatus })]),
			registryEntry(newer, { liveDevices: 900 }),
		],
		'registry',
	).contracts;
}

/**
 * @param {import('./schemaCheck.js').SchemaCheck} report
 * @param {string} kind
 * @param {string} [attribute]
 */
function changeOf(report, kind, attribute) {
	const change = report.changes.find(
		(candidate) =>
			candidate.kind === kind && (attribute === undefined || candidate.attribute === attribute),
	);
	if (!change) throw new Error(`no ${kind} change in ${JSON.stringify(report.changes)}`);
	return change;
}

describe('checkSchemaAgainstContracts', () => {
	it('reports deprecating a field as safe: deprecation changes no hash', () => {
		const report = checkSchemaAgainstContracts(irAt('active'), irAt('deprecated'), registry());
		expect(report).toMatchObject({ status: 'safe', changes: [] });
	});

	it('reports removing a field only an older live build selects as breaking for that build', () => {
		const report = checkSchemaAgainstContracts(irAt('deprecated'), irAt('removed'), registry());
		expect(report.status).toBe('breaking');
		const removed = changeOf(report, 'attributeRemoved', 'name');
		expect(removed).toMatchObject({
			status: 'breaking',
			liveDevices: 120,
			builds: [
				expect.objectContaining({ app: 'com.example.shop', platform: 'swift', build: '1.0' }),
				expect.objectContaining({ app: 'com.example.shop', platform: 'kotlin', build: '1.0' }),
			],
			contracts: [
				{
					hash: older[0].hash,
					status: 'breaking',
					breaks: ['read'],
					reason: 'it selects this field',
					liveDevices: 120,
					builds: expect.any(Array),
				},
			],
		});
		expect(report.contracts.map((contract) => [contract.hash, contract.live])).toEqual([
			[older[0].hash, true],
			[newer[0].hash, true],
		]);
	});

	it('reports the removal as safe once the older contract is retired or absent', () => {
		for (const olderStatus of ['retired', null]) {
			const report = checkSchemaAgainstContracts(
				irAt('deprecated'),
				irAt('removed'),
				registry({ olderStatus }),
			);
			expect(report.status).toBe('safe');
			expect(changeOf(report, 'attributeRemoved', 'name')).toMatchObject({
				status: 'safe',
				contracts: [],
				liveDevices: 0,
				builds: [],
			});
		}
		const retired = checkSchemaAgainstContracts(
			irAt('deprecated'),
			irAt('removed'),
			registry({ olderStatus: 'retired' }),
		);
		expect(retired.contracts.map((contract) => contract.live)).toEqual([false, true]);
	});

	it('skips a contract whose devices have all moved on, but not one no device has sent yet', () => {
		const withOlder = (/** @type {{ lastSeen: string | null }} */ older_) =>
			parseContractRegistry(
				[
					registryEntry(older, { liveDevices: 0, ...older_ }),
					registryEntry(newer, { liveDevices: 900 }),
				],
				'registry',
			).contracts;
		const idle = checkSchemaAgainstContracts(
			irAt('deprecated'),
			irAt('removed'),
			withOlder({ lastSeen: '2026-10-01T00:00:00.000Z' }),
		);
		expect(idle.status).toBe('safe');
		expect(idle.contracts.map((contract) => contract.live)).toEqual([false, true]);

		const unshipped = checkSchemaAgainstContracts(
			irAt('deprecated'),
			irAt('removed'),
			withOlder({ lastSeen: null }),
		);
		expect(changeOf(unshipped, 'attributeRemoved', 'name')).toMatchObject({
			status: 'breaking',
			liveDevices: 0,
		});
	});

	it('has no device counts for contracts read from manifest files', () => {
		const { contracts } = contractsFromManifests(
			[...older, ...newer].map((manifest) => ({ manifest, origin: 'test' })),
		);
		expect(contracts).toHaveLength(2);
		const report = checkSchemaAgainstContracts(irAt('deprecated'), irAt('removed'), contracts);
		expect(changeOf(report, 'attributeRemoved', 'name')).toMatchObject({
			status: 'breaking',
			liveDevices: null,
			builds: [
				expect.objectContaining({ platform: 'swift', build: '1.0' }),
				expect.objectContaining({ platform: 'kotlin', build: '1.0' }),
			],
		});
	});

	it('classifies a rename kept as a @deprecated @computed shim as safe for a build that reads it', () => {
		const reader = readOnlyField(older[0], 'Product', 'name');
		const contracts = parseContractRegistry(
			[registryEntry([reader], { liveDevices: 40 }), registryEntry(newer, { liveDevices: 900 })],
			'registry',
		).contracts;
		const report = checkSchemaAgainstContracts(irAt('active'), irAt('renamed'), contracts);
		expect(report.status).toBe('shim');
		expect(changeOf(report, 'attributeAdded', 'title').status).toBe('safe');
		expect(changeOf(report, 'attributeShimmed', 'name')).toMatchObject({
			status: 'shim',
			replaces: ['title'],
			message:
				'data.Product.name is now @deprecated and @computed(from: "title"), serving reads in place of title',
			liveDevices: 40,
			contracts: [{ hash: reader.hash, status: 'shim', breaks: [] }],
		});
		expect(report.changes.map((change) => change.kind)).not.toContain('attributeBecameReadOnly');
	});

	it('reports the shim as breaking writes for a build that can write the old field', () => {
		const report = checkSchemaAgainstContracts(irAt('active'), irAt('renamed'), registry());
		expect(report.status).toBe('breaking');
		expect(changeOf(report, 'attributeShimmed', 'name')).toMatchObject({
			status: 'breaking',
			liveDevices: 120,
			contracts: [
				expect.objectContaining({
					hash: older[0].hash,
					status: 'breaking',
					breaks: ['write'],
					reason:
						'it can write name, and a computed attribute rejects writes; the shim serves only reads',
				}),
			],
		});
	});

	it('classifies a retype kept as a shim, and a shim of another type as breaking reads', () => {
		const reader = readOnlyField(newer[0], 'Product', 'price');
		const contracts = parseContractRegistry(
			[registryEntry([reader], { liveDevices: 5 })],
			'r',
		).contracts;
		const retyped = checkSchemaAgainstContracts(irAt('active'), irAt('retyped'), contracts);
		expect(changeOf(retyped, 'attributeShimmed', 'price')).toMatchObject({
			status: 'shim',
			replaces: ['priceCents'],
		});

		const changedType = checkSchemaAgainstContracts(
			irAt('active'),
			irAt('retyped', (tables) => {
				tables[0].attributes.find((/** @type {any} */ a) => a.name === 'price').type = 'Int';
			}),
			contracts,
		);
		expect(changedType.status).toBe('breaking');
		expect(changeOf(changedType, 'attributeTypeChanged', 'price')).toMatchObject({
			status: 'breaking',
			contracts: [expect.objectContaining({ breaks: ['read'], reason: 'it reads price' })],
		});
	});

	it('judges a change by the fields each contract selects', () => {
		const report = checkSchemaAgainstContracts(
			irAt('active'),
			irAt('active', (tables) => {
				const product = tables[0];
				product.attributes.find((/** @type {any} */ a) => a.name === 'category').type = 'Int';
				product.attributes.push({ name: 'sku', type: 'String' });
				tables[1].attributes.find((/** @type {any} */ a) => a.name === 'status').type = 'Int';
			}),
			registry(),
		);
		expect(changeOf(report, 'attributeTypeChanged', 'category')).toMatchObject({
			status: 'breaking',
			liveDevices: 900,
			contracts: [expect.objectContaining({ hash: newer[0].hash, breaks: ['read', 'write'] })],
		});
		expect(changeOf(report, 'columnAffinityChanged', 'category').liveDevices).toBe(900);
		expect(changeOf(report, 'attributeAdded', 'sku').status).toBe('safe');
		expect(changeOf(report, 'attributeTypeChanged', 'status').status).toBe('safe');
	});

	it('breaks every build that writes a table when an attribute becomes required on insert', () => {
		const report = checkSchemaAgainstContracts(
			irAt('active'),
			irAt('active', (tables) =>
				tables[0].attributes.push({ name: 'sku', type: 'String', nullable: false }),
			),
			registry(),
		);
		expect(changeOf(report, 'attributeAdded', 'sku')).toMatchObject({
			status: 'breaking',
			liveDevices: 1020,
		});
	});

	it('reports a removed table as breaking for the contracts that select it', () => {
		const reports = manifestOf(irAt('active'), { select: { Report: '*' } });
		const contracts = parseContractRegistry(
			[registryEntry(newer, { liveDevices: 900 }), registryEntry([reports], { liveDevices: 3 })],
			'r',
		).contracts;
		const report = checkSchemaAgainstContracts(
			irAt('active'),
			irAt('active', (tables) => tables.splice(2, 1)),
			contracts,
		);
		expect(changeOf(report, 'tableRemoved')).toMatchObject({
			status: 'breaking',
			liveDevices: 3,
			contracts: [expect.objectContaining({ hash: reports.hash, reason: 'it selects this table' })],
		});
	});

	it('judges a nested type change by the type, whichever field the diff reports it under', () => {
		const types = coverageTypes();
		const withShipping = () => {
			const tables = coverageTables();
			tables[0].attributes.push({ name: 'shipping', type: 'Address' });
			return tables;
		};
		const before = buildSchemaIR({ tables: withShipping(), types });
		const shipping = manifestOf(before, { select: { Customer: ['shipping'] } });
		const name = manifestOf(before, { select: { Customer: ['name'] } });
		const contracts = parseContractRegistry(
			[registryEntry([shipping], { liveDevices: 7 }), registryEntry([name], { liveDevices: 11 })],
			'r',
		).contracts;
		const changed = coverageTypes();
		const address = changed.get('Address');
		address.attributes = address.attributes.filter((/** @type {any} */ a) => a.name !== 'street');
		address.attributes.push({ name: 'country', type: 'String', nullable: false });
		const report = checkSchemaAgainstContracts(
			before,
			buildSchemaIR({ tables: withShipping(), types: changed }),
			contracts,
		);
		const removed = changeOf(report, 'nestedAttributeRemoved');
		expect(removed.path).toBe('address.street');
		expect(removed).toMatchObject({
			status: 'breaking',
			liveDevices: 7,
			contracts: [
				expect.objectContaining({
					hash: shipping.hash,
					breaks: ['read'],
					reason: 'it reads Address, which it selects whole',
				}),
			],
		});
		expect(changeOf(report, 'nestedAttributeAdded')).toMatchObject({
			status: 'breaking',
			contracts: [expect.objectContaining({ breaks: ['write'], reason: 'it can write Address' })],
		});
	});
	it('judges a field rebound to another type by that field alone', () => {
		/** @param {any[]} tables */
		const addShipping = (tables) =>
			tables[0].attributes.push({ name: 'shipping', type: 'Address' });
		const before = coverageIR(addShipping);
		const after = coverageIR((tables, types) => {
			addShipping(tables);
			named(tables[0].attributes, 'shipping').type = 'Location';
			types.set('Location', {
				attributes: types
					.get('Address')
					.attributes.filter((/** @type {any} */ attribute) => attribute.name !== 'street')
					.map((/** @type {any} */ attribute) => ({ ...attribute })),
			});
		});
		const shipping = manifestOf(before, { select: { Customer: ['shipping'] } });
		const address = manifestOf(before, { select: { Customer: ['address'] } });
		const report = checkSchemaAgainstContracts(before, after, live([shipping, address]));
		expect(changeOf(report, 'nestedAttributeRemoved')).toMatchObject({
			path: 'shipping.street',
			status: 'breaking',
			liveDevices: 1,
			contracts: [
				expect.objectContaining({
					hash: shipping.hash,
					breaks: ['read'],
					reason: 'it reads Address, which it selects whole',
				}),
			],
		});
	});

	it('judges a nested type change on each table by the fields that reach the type there', () => {
		/** @param {any[]} tables */
		const addBilling = (tables) => tables[2].attributes.push({ name: 'billing', type: 'Address' });
		const before = coverageIR(addBilling);
		const after = coverageIR((tables, types) => {
			addBilling(tables);
			types.get('Address').attributes.shift();
		});
		const reader = manifestOf(before, { select: { Customer: ['address'], Attachment: ['label'] } });
		const report = checkSchemaAgainstContracts(before, after, live([reader]));
		expect(
			report.changes
				.filter((change) => change.kind === 'nestedAttributeRemoved')
				.map((change) => [change.table, change.path, change.status])
				.sort(),
		).toEqual([
			['Attachment', 'billing.street', 'safe'],
			['Customer', 'address.street', 'breaking'],
		]);
	});

	it('ignores a nested member a build was generated without', () => {
		const original = coverageIR();
		const zipped = coverageIR((_, types) =>
			types.get('Address').attributes.push({ name: 'zip', type: 'String' }),
		);
		const olderBuild = manifestOf(original, { select: { Customer: ['address'] } });
		const newerBuild = manifestOf(zipped, { select: { Customer: ['address'] } });
		const report = checkSchemaAgainstContracts(zipped, original, live([olderBuild, newerBuild]));
		expect(changeOf(report, 'nestedAttributeRemoved')).toMatchObject({
			path: 'address.zip',
			status: 'breaking',
			liveDevices: 2,
			contracts: [expect.objectContaining({ hash: newerBuild.hash })],
		});
	});

	it('spares a build that reads a field as optional when the field becomes nullable', () => {
		const required = (/** @type {any[]} */ tables) => {
			named(tables[0].attributes, 'name').nullable = false;
		};
		const optionalBuild = manifestOf(irAt('active'), OLDER);
		const requiredBuild = manifestOf(irAt('active', required), { ...OLDER, build: '1.1' });
		const report = checkSchemaAgainstContracts(
			irAt('active', required),
			irAt('active'),
			live([optionalBuild, requiredBuild]),
		);
		expect(changeOf(report, 'attributeBecameNullable', 'name')).toMatchObject({
			status: 'breaking',
			liveDevices: 2,
			contracts: [expect.objectContaining({ hash: requiredBuild.hash, breaks: ['read'] })],
		});
	});

	it('reports a field that leaves every write projection as breaking for builds that write it', () => {
		const before = coverageIR();
		const after = coverageIR((_, types) =>
			types.get('Address').attributes.push({ name: 'photo', type: 'Blob' }),
		);
		const writer = manifestOf(before, { select: { Customer: ['address'] } });
		const reader = readOnlyField(writer, 'Customer', 'address');
		const report = checkSchemaAgainstContracts(before, after, live([writer, reader]));
		expect(changeOf(report, 'attributeBecameUnwritable', 'address')).toMatchObject({
			status: 'breaking',
			breaks: ['write'],
			message: 'coverage.Customer.address can no longer be written by clients',
			liveDevices: 1,
			contracts: [
				expect.objectContaining({
					hash: writer.hash,
					breaks: ['write'],
					reason: 'it can write address',
				}),
			],
		});
	});

	it('names as replaced only the attributes a shim reads, not string literals', () => {
		const contracts = live([readOnlyField(older[0], 'Product', 'name')]);
		/** @param {string} expression */
		const shimmed = (expression) =>
			changeOf(
				checkSchemaAgainstContracts(
					irAt('active'),
					irAt('renamed', (tables) => {
						named(tables[0].attributes, 'name').computedFromExpression = expression;
					}),
					contracts,
				),
				'attributeShimmed',
				'name',
			);
		expect(shimmed("this['title']").replaces).toEqual(['title']);
		expect(shimmed('`${title}`').replaces).toEqual(['title']);
		expect(shimmed('`${ {a: title}.a }`').replaces).toEqual(['title']);
		expect(shimmed(`"this['title']"`).replaces).toEqual([]);
		expect(shimmed("'title'")).toMatchObject({
			status: 'shim',
			replaces: [],
			message: `data.Product.name is now @deprecated and @computed(from: "'title'")`,
		});
	});
	it('keeps a required field required through a shim that names a required replacement', () => {
		/** @param {any[]} tables */
		const requireName = (tables) => {
			named(tables[0].attributes, 'name').nullable = false;
		};
		const before = irAt('active', requireName);
		const reader = ['id', 'name', 'price'].reduce(
			(manifest, field) => readOnlyField(manifest, 'Product', field),
			manifestOf(before, OLDER),
		);
		const contracts = live([reader]);
		/** @param {string} expression */
		const check = (expression) =>
			checkSchemaAgainstContracts(
				before,
				irAt('renamed', (tables) => {
					requireName(tables);
					named(tables[0].attributes, 'title').nullable = false;
					named(tables[0].attributes, 'name').computedFromExpression = expression;
				}),
				contracts,
			);
		for (const expression of ['title', ' this.title ', "this['title']", 'this["title"]']) {
			const report = check(expression);
			expect(report.status).toBe('shim');
			expect(report.changes.map((change) => change.kind)).not.toContain('attributeBecameNullable');
		}
		expect(changeOf(check("title ?? ''"), 'attributeBecameNullable', 'name')).toMatchObject({
			status: 'breaking',
			contracts: [expect.objectContaining({ breaks: ['read'] })],
		});
	});

	it('warns when a field live contracts filter on loses its index', () => {
		const unindexed = irAt('active', (tables) => {
			delete named(tables[0].attributes, 'category').indexed;
		});
		const report = checkSchemaAgainstContracts(irAt('active'), unindexed, registry());
		expect(report.status).toBe('safe');
		expect(changeOf(report, 'indexChanged', 'category').status).toBe('safe');
		expect(report.warnings).toEqual([
			{
				code: 'FILTER_NOT_INDEXED',
				database: 'data',
				table: 'Product',
				attribute: 'category',
				message: 'data.Product.category is no longer indexed, and live contracts filter on it',
				contracts: [newer[0].hash],
				liveDevices: 900,
				builds: [expect.objectContaining({ build: '2.0', platform: 'swift' })],
			},
		]);
		expect(checkSchemaAgainstContracts(unindexed, irAt('active'), registry()).warnings).toEqual([]);
		expect(
			checkSchemaAgainstContracts(irAt('active'), unindexed, registry({ olderStatus: null }))
				.warnings,
		).toHaveLength(1);
	});

	it('checks an entry of unknown status as live, whatever its device count', () => {
		const contracts = parseContractRegistry(
			[
				registryEntry(older, { liveDevices: 0, status: 'paused' }),
				registryEntry(newer, { liveDevices: 900 }),
			],
			'r',
		).contracts;
		const report = checkSchemaAgainstContracts(irAt('deprecated'), irAt('removed'), contracts);
		expect(report.status).toBe('breaking');
		expect(report.contracts.map((contract) => contract.live)).toEqual([true, true]);
	});

	it('does not match a field moved to an identical type against changes to its old type', () => {
		/** @param {any[]} tables */
		const addShipping = (tables) =>
			tables[0].attributes.push({ name: 'shipping', type: 'Address' });
		const before = coverageIR(addShipping);
		const after = coverageIR((tables, types) => {
			addShipping(tables);
			named(tables[0].attributes, 'shipping').type = 'ShippingAddress';
			types.set('ShippingAddress', {
				attributes: types.get('Address').attributes.map((/** @type {any} */ a) => ({ ...a })),
			});
			types.get('Address').attributes.shift();
		});
		const shipping = manifestOf(before, { select: { Customer: ['shipping'] } });
		const address = manifestOf(before, { select: { Customer: ['address'] } });
		const report = checkSchemaAgainstContracts(before, after, live([shipping, address]));
		expect(changeOf(report, 'nestedAttributeRemoved')).toMatchObject({
			path: 'address.street',
			status: 'breaking',
			liveDevices: 2,
			contracts: [expect.objectContaining({ hash: address.hash })],
		});
	});

	describe('a type swap below the root', () => {
		/**
		 * @param {any[]} tables
		 * @param {Map<string, any>} types
		 */
		const addWrapper = (tables, types) => {
			tables[0].attributes.push({ name: 'wrapper', type: 'Wrapper' });
			types.set('Wrapper', { attributes: [{ name: 'child', type: 'Address' }] });
		};
		const before = coverageIR(addWrapper);
		const wrapper = manifestOf(before, { select: { Customer: ['wrapper'] } });

		it('reaches a build that reaches the swapped type only through the nested path', () => {
			const after = coverageIR((tables, types) => {
				addWrapper(tables, types);
				types.set('Location', {
					attributes: types
						.get('Address')
						.attributes.slice(1)
						.map((/** @type {any} */ a) => ({ ...a })),
				});
				named(tables[0].attributes, 'address').type = 'Location';
				named(types.get('Wrapper').attributes, 'child').type = 'Location';
			});
			const report = checkSchemaAgainstContracts(before, after, live([wrapper]));
			expect(changeOf(report, 'nestedAttributeRemoved')).toMatchObject({
				path: 'address.street',
				status: 'breaking',
				liveDevices: 1,
			});
		});

		it("judges a leaf by the build's own field, not the parent member", () => {
			const after = coverageIR((tables, types) => {
				addWrapper(tables, types);
				types.set('Location', {
					attributes: types
						.get('Address')
						.attributes.map((/** @type {any} */ a) =>
							a.name === 'city' ? { ...a, nullable: true } : { ...a },
						),
				});
				named(types.get('Wrapper').attributes, 'child').type = 'Location';
			});
			const report = checkSchemaAgainstContracts(before, after, live([wrapper]));
			expect(changeOf(report, 'nestedAttributeBecameNullable')).toMatchObject({
				path: 'wrapper.child.city',
				status: 'breaking',
				contracts: [expect.objectContaining({ breaks: ['read'] })],
			});
		});
	});

	it('breaks writes from a build without a nested member when the member becomes required', () => {
		const original = coverageIR();
		/** @param {boolean} nullable */
		const withZip = (nullable) =>
			coverageIR((_, types) =>
				types.get('Address').attributes.push({ name: 'zip', type: 'String', nullable }),
			);
		const writer = manifestOf(original, { select: { Customer: ['address'] } });
		const reader = readOnlyField(writer, 'Customer', 'address');
		const report = checkSchemaAgainstContracts(
			withZip(true),
			withZip(false),
			live([writer, reader]),
		);
		expect(changeOf(report, 'nestedAttributeBecameRequired')).toMatchObject({
			path: 'address.zip',
			status: 'breaking',
			liveDevices: 1,
			contracts: [
				expect.objectContaining({
					hash: writer.hash,
					breaks: ['write'],
					reason: 'it can write Address',
				}),
			],
		});
	});
	it("follows the build's own types when a type was renamed after it shipped", () => {
		const build = manifestOf(coverageIR(), { select: { Customer: ['address'] } });
		/** @param {(attributes: any[]) => any[]} shape */
		const asLocation = (shape) =>
			coverageIR((tables, types) => {
				named(tables[0].attributes, 'address').type = 'Location';
				types.set('Location', {
					attributes: shape(
						types.get('Address').attributes.map((/** @type {any} */ a) => ({ ...a })),
					),
				});
			});
		const renamed = asLocation((attributes) => attributes);
		const removed = asLocation((attributes) => attributes.slice(1));
		expect(checkSchemaAgainstContracts(coverageIR(), renamed, live([build])).status).toBe('safe');
		expect(
			changeOf(
				checkSchemaAgainstContracts(renamed, removed, live([build])),
				'nestedAttributeRemoved',
			),
		).toMatchObject({
			path: 'address.street',
			status: 'breaking',
			contracts: [expect.objectContaining({ breaks: ['read'] })],
		});
	});

	it('judges a nested member by what the build has on the path that reaches the change', () => {
		/**
		 * @param {Map<string, any>} types
		 * @param {string} name
		 * @param {boolean} zip
		 */
		const define = (types, name, zip) =>
			types.set(name, {
				attributes: [
					...types.get('Address').attributes.map((/** @type {any} */ a) => ({ ...a })),
					...(zip ? [{ name: 'zip', type: 'String' }] : []),
				],
			});
		/**
		 * @param {string} billing
		 */
		const schema = (billing) =>
			coverageIR((tables, types) => {
				define(types, 'Location', true);
				define(types, 'NoZip', false);
				tables[0].attributes.push(
					{ name: 'billing', type: billing },
					{ name: 'shipping', type: 'Location' },
				);
			});
		const build = manifestOf(schema('Address'), { select: { Customer: ['billing', 'shipping'] } });
		const report = checkSchemaAgainstContracts(schema('Location'), schema('NoZip'), live([build]));
		expect(changeOf(report, 'nestedAttributeRemoved')).toMatchObject({
			path: 'billing.zip',
			status: 'safe',
		});
	});

	it('spares a build that reads list elements as nullable when they become nullable', () => {
		/** @param {boolean} nullable */
		const tags = (nullable) =>
			coverageIR((tables) => {
				named(tables[0].attributes, 'tags').elements.nullable = nullable;
			});
		const nullableBuild = manifestOf(tags(true), { select: { Customer: ['tags'] } });
		const requiredBuild = manifestOf(tags(false), { select: { Customer: ['tags'] } });
		const report = checkSchemaAgainstContracts(
			tags(false),
			tags(true),
			live([nullableBuild, requiredBuild]),
		);
		expect(changeOf(report, 'elementBecameNullable', 'tags')).toMatchObject({
			status: 'breaking',
			liveDevices: 2,
			contracts: [expect.objectContaining({ hash: requiredBuild.hash, breaks: ['read'] })],
		});
	});
});

describe('checkSchemaAgainstContracts profiles and functions', () => {
	// Builds that select Order but not Product keep my-orders and not storefront.
	const contract = {
		app: 'com.example.shop',
		build: '3.0',
		select: { Order: ['status'] },
		functions: ['spendSummary'],
	};
	const from = irAt('active', undefined, functionProfiles());
	const calls = manifestOf(from, contract);
	const plain = manifestOf(from, { ...contract, build: '3.1', functions: [] });

	/** @param {(profiles: Record<string, any>) => void} change */
	const profilesWith = (change) => {
		const document = functionProfiles();
		change(document.profiles);
		return irAt('active', undefined, document);
	};
	const withoutSpendSummary = profilesWith(
		(profiles) => delete profiles['my-orders'].functions.spendSummary,
	);

	it('breaks the contracts that call a function no profile declares any more', () => {
		const report = checkSchemaAgainstContracts(from, withoutSpendSummary, live([calls, plain]));
		expect(report.status).toBe('breaking');
		expect(report.changes).toEqual([
			{
				kind: 'functionRemoved',
				function: 'spendSummary',
				profiles: ['my-orders'],
				breaks: ['call'],
				message:
					'function spendSummary is no longer declared by sync profile "my-orders" (no longer in its functions); no sync profile declares it now',
				status: 'breaking',
				contracts: [
					expect.objectContaining({
						hash: calls.hash,
						status: 'breaking',
						breaks: ['call'],
						reason: 'it calls spendSummary, and no profile it keeps declares it now',
						liveDevices: 1,
					}),
				],
				liveDevices: 1,
				builds: [expect.objectContaining({ app: 'com.example.shop', build: '3.0' })],
			},
		]);
	});

	it('reports the removal as safe when no live contract calls the function', () => {
		const report = checkSchemaAgainstContracts(from, withoutSpendSummary, live([plain]));
		expect(report.status).toBe('safe');
		expect(report.changes).toEqual([
			expect.objectContaining({ kind: 'functionRemoved', status: 'safe', contracts: [] }),
		]);
	});

	it('judges a function that moves to another profile by the profiles each contract keeps', () => {
		const moved = profilesWith((profiles) => {
			profiles.storefront.functions.spendSummary = { reads: { Product: ['price'] } };
			delete profiles['my-orders'].functions.spendSummary;
		});
		// storefront covers Product, which this build does not select, so it cannot call it there.
		const report = checkSchemaAgainstContracts(from, moved, live([calls]));
		expect(report.status).toBe('breaking');
		expect(report.changes).toEqual([
			expect.objectContaining({
				kind: 'functionRemoved',
				message:
					'function spendSummary is no longer declared by sync profile "my-orders" (no longer in its functions); it is declared only by "storefront" now',
				status: 'breaking',
			}),
		]);
		// A build that selects Product as well keeps storefront.
		const both = manifestOf(from, {
			...contract,
			select: { Order: ['status'], Product: ['price'] },
		});
		expect(checkSchemaAgainstContracts(from, moved, live([both])).status).toBe('safe');
	});

	it('breaks the contracts that keep a removed profile, whether or not they call its functions', () => {
		const removed = profilesWith((profiles) => delete profiles['my-orders']);
		const report = checkSchemaAgainstContracts(from, removed, live([calls, plain]));
		expect(report.changes.map((change) => [change.kind, change.message, change.status])).toEqual([
			['profileRemoved', 'sync profile "my-orders" was removed', 'breaking'],
			[
				'functionRemoved',
				'function ping is no longer declared by sync profile "my-orders" (profile removed); no sync profile declares it now',
				'safe',
			],
			[
				'functionRemoved',
				'function spendSummary is no longer declared by sync profile "my-orders" (profile removed); no sync profile declares it now',
				'breaking',
			],
		]);
		expect(report.changes[0]).toMatchObject({
			profile: 'my-orders',
			tables: [{ database: 'data', table: 'Order' }],
			breaks: ['sync'],
			contracts: [
				expect.objectContaining({
					hash: calls.hash,
					breaks: ['sync'],
					reason: 'it keeps this profile: it selects data.Order',
				}),
				expect.objectContaining({ hash: plain.hash, breaks: ['sync'] }),
			],
		});
		// A build that does not select Order never kept the profile.
		const products = manifestOf(from, { select: { Product: ['price'] } });
		expect(checkSchemaAgainstContracts(from, removed, live([products])).status).toBe('safe');
	});

	it('breaks the contracts that keep a profile the proposed schema refuses for errors', () => {
		const withoutAmount = irAt(
			'active',
			(tables) => {
				const order = tables.find((/** @type {any} */ table) => table.tableName === 'Order');
				order.attributes = order.attributes.filter(
					(/** @type {any} */ attribute) => attribute.name !== 'amount',
				);
			},
			functionProfiles(),
		);
		// A build that syncs Order without calling spendSummary still loses the whole profile.
		const report = checkSchemaAgainstContracts(from, withoutAmount, live([plain]));
		expect(report.status).toBe('breaking');
		expect(changeOf(report, 'attributeRemoved', 'amount').status).toBe('safe');
		expect(changeOf(report, 'profileRemoved')).toMatchObject({
			status: 'breaking',
			message:
				'sync profile "my-orders" is left out for errors: profile "my-orders" function "spendSummary" reads "Order.amount", which is not a stored attribute',
			contracts: [expect.objectContaining({ hash: plain.hash, breaks: ['sync'] })],
		});
		expect(
			report.changes
				.filter((change) => change.kind === 'functionRemoved')
				.map((change) => [change.message, change.status]),
		).toEqual([
			[
				'function ping is no longer declared by sync profile "my-orders" (profile left out for errors); no sync profile declares it now',
				'safe',
			],
			[
				'function spendSummary is no longer declared by sync profile "my-orders" (profile left out for errors); no sync profile declares it now',
				'safe',
			],
		]);
	});
});
