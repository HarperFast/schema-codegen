/**
 * A field's lifecycle across schema versions, and the client builds that depend on it: the
 * fixture schema's `Product.name` while active, deprecated, removed, and renamed to `title` with
 * `name` kept as a `@deprecated @computed(from:)` shim; and `Product.price` retyped the same way.
 */
import { buildSchemaIR } from '../../utils/client/buildSchemaIR.js';
import { applyClientContract } from '../../utils/client/clientContract.js';
import {
	buildContractManifest,
	hashContractManifest,
} from '../../utils/client/contractManifest.js';
import { spikeProfiles, spikeTables } from './clientSchema.js';

export const SUNSET = '2027-03-01';
export const REASON = 'Use title';

export const OLDER = {
	app: 'com.example.shop',
	build: '1.0',
	select: { Product: ['name', 'price'] },
};
export const NEWER = {
	app: 'com.example.shop',
	build: '2.0',
	select: { Product: ['price', 'category'] },
};

/**
 * @typedef {'active' | 'deprecated' | 'removed' | 'renamed' | 'retyped'} Stage
 */

/**
 * @param {Stage} stage
 * @param {(tables: any[]) => void} [mutate]
 * @returns {any[]} live-table fixtures
 */
function lifecycleTables(stage, mutate) {
	const tables = spikeTables();
	const product = tables[0];
	const field = (/** @type {string} */ name) =>
		product.attributes.find((/** @type {any} */ attribute) => attribute.name === name);
	const deprecated = { reason: REASON, sunset: SUNSET };
	switch (stage) {
		case 'deprecated':
			field('name').deprecated = deprecated;
			break;
		case 'removed':
			product.attributes = product.attributes.filter(
				(/** @type {any} */ attribute) => attribute.name !== 'name',
			);
			break;
		case 'renamed':
			product.attributes.push({ name: 'title', type: 'String' });
			Object.assign(field('name'), {
				deprecated,
				computed: { from: () => null },
				computedFromExpression: 'title',
			});
			break;
		case 'retyped':
			product.attributes.push({ name: 'priceCents', type: 'Int' });
			Object.assign(field('price'), {
				deprecated: { reason: 'Use priceCents', sunset: SUNSET },
				computed: { from: () => null },
				computedFromExpression: 'priceCents / 100',
			});
			break;
	}
	mutate?.(tables);
	return tables;
}

/**
 * @param {Stage} stage
 * @param {(tables: any[]) => void} [mutate]
 * @param {unknown} [syncProfiles] the parsed `sync.yaml`; `spikeProfiles` by default
 */
export function irAt(stage, mutate, syncProfiles = spikeProfiles()) {
	return buildSchemaIR({ tables: lifecycleTables(stage, mutate), syncProfiles });
}

/**
 * The manifest a build generated from `ir` ships.
 * @param {import('../../utils/client/irTypes.js').SchemaIR} ir
 * @param {unknown} contract the parsed `harper-contract.yaml`
 * @param {'swift' | 'kotlin'} [platform]
 */
export function manifestOf(ir, contract, platform = 'swift') {
	const client = applyClientContract(ir, contract);
	return buildContractManifest(client.ir, {
		platform,
		app: client.app,
		build: client.build,
		schemaHash: client.schemaHash,
		functions: client.functions,
	});
}

/**
 * A manifest for a client that reads `field` but cannot write it, rehashed.
 * @param {import('../../utils/client/contractManifest.js').ContractManifest} manifest
 * @param {string} table
 * @param {string} field
 */
export function readOnlyField(manifest, table, field) {
	const tables = manifest.tables.map((entry) =>
		entry.name === table
			? { ...entry, write: entry.write.filter((name) => name !== field) }
			: entry,
	);
	const edited = { ...manifest, tables };
	return { ...edited, hash: hashContractManifest(edited) };
}

/**
 * A registry entry in the shared read format, for the manifests of one selection.
 * @param {import('../../utils/client/contractManifest.js').ContractManifest[]} manifests
 * @param {{ liveDevices?: number | null, status?: string, lastSeen?: string | null }} [options]
 */
export function registryEntry(
	manifests,
	{ liveDevices = 0, status = 'active', lastSeen = '2026-12-06T08:00:00.000Z' } = {},
) {
	return {
		hash: manifests[0].hash,
		manifest: manifests[0],
		builds: manifests.map((manifest) => ({
			app: manifest.app,
			platform: manifest.platform,
			build: manifest.build,
			publishedAt: '2026-11-02T10:00:00.000Z',
		})),
		liveDevices,
		lastSeen,
		status,
		reasonCode: status === 'retired' ? 'build.unsupported' : null,
		reason: status === 'retired' ? 'This version is no longer supported.' : null,
	};
}
