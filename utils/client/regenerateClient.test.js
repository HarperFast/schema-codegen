import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spikeTables } from '../../test/fixtures/clientSchema.js';
import { setLogger } from '../logger.js';
import { regenerateClient } from './regenerateClient.js';

describe('regenerateClient', () => {
	/** @type {string} */
	let directory;
	const logger = {
		error: vi.fn(),
		warn: vi.fn(),
		info: vi.fn(),
		debug: vi.fn(),
		trace: vi.fn(),
		notify: vi.fn(),
		fatal: vi.fn(),
	};
	beforeEach(() => {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-regenerate-'));
		setLogger(/** @type {any} */ (logger));
	});
	afterEach(() => {
		vi.clearAllMocks();
		fs.rmSync(directory, { recursive: true, force: true });
	});

	const options = (/** @type {object} */ overrides = {}) => ({
		baseDirectory: directory,
		schemaIR: 'client/harper-schema.json',
		syncProfiles: 'sync.yaml',
		swift: 'ios/HarperModels',
		kotlin: 'android/harper-models',
		...overrides,
	});
	const warnings = () => logger.warn.mock.calls.map((call) => String(call[0]));

	it('publishes nothing once its signal is aborted', async () => {
		fs.writeFileSync(path.join(directory, 'sync.yaml'), 'profiles: {}\n');
		const closing = new AbortController();
		const run = regenerateClient(spikeTables(), options({ signal: closing.signal }));
		closing.abort();
		expect(await run).toBeUndefined();
		expect(fs.readdirSync(directory)).toEqual(['sync.yaml']);
	});

	it('writes the IR, Swift and Kotlin from the app directory, with profiles from sync.yaml', async () => {
		fs.writeFileSync(
			path.join(directory, 'sync.yaml'),
			'profiles:\n  storefront:\n    tables: [Product]\n',
		);
		const ir = await regenerateClient(spikeTables(), options());
		expect(ir.profiles.map((profile) => profile.name)).toEqual(['storefront']);
		const written = JSON.parse(
			fs.readFileSync(path.join(directory, 'client', 'harper-schema.json'), 'utf8'),
		);
		expect(written.schemaHash).toBe(ir.schemaHash);
		expect(written.generator).toMatch(/^@harperfast\/schema-codegen@/);
		expect(
			fs.existsSync(
				path.join(directory, 'ios', 'HarperModels', 'Sources', 'HarperModels', 'Models.swift'),
			),
		).toBe(true);
		expect(
			fs.existsSync(
				path.join(
					directory,
					'android',
					'harper-models',
					'src',
					'main',
					'kotlin',
					'harper',
					'models',
					'Models.kt',
				),
			),
		).toBe(true);
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it('logs profile errors and warnings', async () => {
		fs.writeFileSync(
			path.join(directory, 'sync.yaml'),
			'profiles:\n  broken:\n    scope: { custmerId: $token.sub }\n    tables: [Order]\n  slow:\n    scope: { amount: 5 }\n    tables: [Order]\n',
		);
		const ir = await regenerateClient(spikeTables(), options());
		expect(ir.profiles.map((profile) => profile.name)).toEqual(['slow']);
		expect(logger.error).toHaveBeenCalledWith(
			expect.stringContaining('"custmerId", which is not a stored attribute'),
		);
		expect(warnings()).toContainEqual(expect.stringContaining('which is not @indexed'));
	});

	it('warns when sync.yaml is configured but missing', async () => {
		await regenerateClient(spikeTables(), options());
		expect(warnings()).toContainEqual(
			expect.stringContaining('does not exist; no profiles are generated'),
		);
	});

	it('warns when a regeneration breaks clients generated from the published IR', async () => {
		await regenerateClient(spikeTables(), options({ syncProfiles: undefined }));
		const changed = spikeTables();
		changed[0].attributes[2].type = 'String';
		await regenerateClient(changed, options({ syncProfiles: undefined }));
		const warning = warnings().find((message) =>
			message.includes('breaks read, write, storage compatibility'),
		);
		expect(warning).toContain(
			'data.Product.price type changed from Float to String (breaks read, write)',
		);
	});

	it('ignores a published IR it cannot read, and says so', async () => {
		fs.mkdirSync(path.join(directory, 'client'));
		fs.writeFileSync(path.join(directory, 'client', 'harper-schema.json'), '{"irVersion": 0}');
		await regenerateClient(spikeTables(), options({ syncProfiles: undefined }));
		expect(warnings()).toContainEqual(expect.stringContaining('ignoring the existing'));
		expect(
			JSON.parse(fs.readFileSync(path.join(directory, 'client', 'harper-schema.json'), 'utf8'))
				.irVersion,
		).toBe(1);
	});

	it('warns when the existing Package.swift does not declare the module, and about stale sources', async () => {
		await regenerateClient(spikeTables(), options({ syncProfiles: undefined }));
		await regenerateClient(
			spikeTables(),
			options({ syncProfiles: undefined, swiftModule: 'SpikeModels' }),
		);
		expect(warnings()).toContainEqual(
			expect.stringContaining('does not declare the "SpikeModels" target'),
		);
		expect(warnings()).toContainEqual(
			expect.stringContaining(
				`${path.join('Sources', 'HarperModels', 'Models.swift')} was generated for a different module`,
			),
		);
	});

	it('warns when a package that moves to a shared runtime does not depend on it, and about its old copy', async () => {
		await regenerateClient(spikeTables(), options({ syncProfiles: undefined }));
		const shared = options({
			syncProfiles: undefined,
			swiftRuntime: 'SharedRuntime',
			swiftRuntimePackage: '../shared-runtime',
		});
		await regenerateClient(spikeTables(), shared);
		expect(warnings()).toContainEqual(
			expect.stringContaining(
				'does not depend on "SharedRuntime", which the generated models import',
			),
		);
		expect(warnings()).toContainEqual(
			expect.stringMatching(/HarperRuntime\.swift is no longer generated/),
		);

		fs.rmSync(path.join(directory, 'ios'), { recursive: true });
		await regenerateClient(spikeTables(), shared);
		vi.clearAllMocks();
		await regenerateClient(spikeTables(), shared);
		expect(warnings().filter((message) => /SharedRuntime|HarperRuntime/.test(message))).toEqual([]);
	});

	it('writes nothing when an option is invalid', async () => {
		await expect(
			regenerateClient(
				spikeTables(),
				options({ syncProfiles: undefined, kotlinPackage: '../escape' }),
			),
		).rejects.toThrow(/dot-separated identifiers/);
		expect(fs.readdirSync(directory)).toEqual([]);
	});

	it('narrows the packages to harper-contract.yaml while the IR file keeps the whole schema', async () => {
		fs.writeFileSync(
			path.join(directory, 'harper-contract.yaml'),
			'app: com.example.shop\nselect:\n  Product: [name]\n',
		);
		const ir = await regenerateClient(
			spikeTables(),
			options({ syncProfiles: undefined, contract: 'harper-contract.yaml' }),
		);
		const written = JSON.parse(
			fs.readFileSync(path.join(directory, 'client', 'harper-schema.json'), 'utf8'),
		);
		expect(written.tables.map((/** @type {any} */ table) => table.name)).toEqual([
			'Order',
			'Product',
			'Report',
		]);
		const manifest = JSON.parse(
			fs.readFileSync(
				path.join(directory, 'ios', 'HarperModels', 'harper-contract-manifest.json'),
				'utf8',
			),
		);
		expect(manifest).toMatchObject({ app: 'com.example.shop', schemaHash: ir?.schemaHash });
		expect(manifest.tables).toHaveLength(1);
		expect(manifest.tables[0].read.map((/** @type {any} */ field) => field.name)).toEqual([
			'id',
			'name',
		]);
	});

	it('logs contract warnings, and publishes nothing when the contract is invalid or missing', async () => {
		fs.writeFileSync(path.join(directory, 'harper-contract.yaml'), 'select:\n  Order: [status]\n');
		fs.writeFileSync(
			path.join(directory, 'sync.yaml'),
			'profiles:\n  storefront:\n    tables: [Product]\n',
		);
		await regenerateClient(spikeTables(), options({ contract: 'harper-contract.yaml' }));
		expect(warnings()).toContainEqual(
			expect.stringContaining('sync profile "storefront" covers data.Product'),
		);

		fs.rmSync(path.join(directory, 'client'), { recursive: true });
		fs.writeFileSync(path.join(directory, 'harper-contract.yaml'), 'select:\n  Order: [total]\n');
		await expect(
			regenerateClient(spikeTables(), options({ contract: 'harper-contract.yaml' })),
		).rejects.toThrow(/"total" is not a field of data\.Order/);
		await expect(
			regenerateClient(spikeTables(), options({ contract: 'missing.yaml' })),
		).rejects.toThrow(/does not exist/);
		expect(fs.existsSync(path.join(directory, 'client'))).toBe(false);
	});

	it('ignores the contract when no package is generated', async () => {
		await regenerateClient(
			spikeTables(),
			options({ swift: undefined, kotlin: undefined, contract: 'missing.yaml' }),
		);
		expect(fs.existsSync(path.join(directory, 'client', 'harper-schema.json'))).toBe(true);
	});
});
