import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { functionProfiles, spikeProfiles, spikeTables } from '../../test/fixtures/clientSchema.js';
import {
	irAt,
	manifestOf,
	NEWER,
	OLDER,
	REASON,
	registryEntry,
	SUNSET,
} from '../../test/fixtures/contractLifecycle.js';
import { buildSchemaIR } from './buildSchemaIR.js';
import { serializeSchemaIR } from './clientOutputs.js';
import { runCli } from './cli.js';

describe('schema-codegen CLI', () => {
	/** @type {string} */
	let directory;
	/** @type {string[]} */
	let stdout;
	/** @type {string[]} */
	let stderr;
	beforeEach(() => {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-cli-'));
		stdout = [];
		stderr = [];
	});
	afterEach(() => {
		fs.rmSync(directory, { recursive: true, force: true });
	});

	const run = (/** @type {string[]} */ argv) =>
		runCli(argv, {
			stdout: (text) => stdout.push(text),
			stderr: (text) => stderr.push(text),
			cwd: directory,
		});
	/**
	 * @param {string} name
	 * @param {any[]} [tables]
	 */
	const writeIR = (name, tables = spikeTables()) => {
		fs.writeFileSync(
			path.join(directory, name),
			serializeSchemaIR(buildSchemaIR({ tables, syncProfiles: spikeProfiles() })),
		);
		return name;
	};

	it('generates Swift and Kotlin from an IR file, then reports nothing to do', async () => {
		writeIR('ir.json');
		expect(
			await run([
				'generate-client',
				'--ir',
				'ir.json',
				'--swift',
				'ios',
				'--kotlin',
				'android',
				'--kotlin-package',
				'com.example',
			]),
		).toBe(0);
		expect(
			fs.existsSync(path.join(directory, 'ios', 'Sources', 'HarperModels', 'Models.swift')),
		).toBe(true);
		expect(
			fs.existsSync(
				path.join(directory, 'android', 'src', 'main', 'kotlin', 'com', 'example', 'Models.kt'),
			),
		).toBe(true);
		expect(stdout.join('')).toContain(`wrote ${path.join('ios', 'Package.swift')}`);
		stdout = [];
		expect(
			await run([
				'generate-client',
				'--ir',
				'ir.json',
				'--swift',
				'ios',
				'--kotlin',
				'android',
				'--kotlin-package',
				'com.example',
			]),
		).toBe(0);
		expect(stdout.join('')).toBe('generated files are up to date\n');
	});

	it('exits 2 with a message for bad input', async () => {
		fs.writeFileSync(path.join(directory, 'bad.json'), '{"irVersion": 7}');
		expect(await run(['generate-client', '--ir', 'bad.json', '--swift', 'ios'])).toBe(2);
		expect(stderr.join('')).toContain('irVersion');
		expect(await run(['generate-client', '--ir', 'missing.json', '--swift', 'ios'])).toBe(2);
		expect(await run(['generate-client', '--ir', 'bad.json'])).toBe(2);
		expect(await run(['generate-client', '--swfit', 'ios'])).toBe(2);
		expect(await run(['explode'])).toBe(2);
		expect(await run([])).toBe(2);
	});

	it('generates models that import a shared runtime, and says to delete the old copy', async () => {
		writeIR('ir.json');
		const generate = ['generate-client', '--ir', 'ir.json', '--swift', 'ios'];
		expect(await run(generate)).toBe(0);
		expect(
			await run([
				...generate,
				'--swift-runtime',
				'SharedRuntime',
				'--swift-runtime-package',
				'../shared-runtime',
			]),
		).toBe(0);
		const sources = path.join('ios', 'Sources', 'HarperModels');
		expect(fs.readFileSync(path.join(directory, sources, 'Models.swift'), 'utf8')).toContain(
			'\nimport SharedRuntime\n',
		);
		expect(stderr.join('')).toContain(
			`warning: ${path.join(sources, 'HarperRuntime.swift')} is no longer generated; delete it`,
		);
		expect(stderr.join('')).toContain('does not depend on "SharedRuntime"');
	});

	it('narrows the packages to a client contract and records it in their manifests', async () => {
		writeIR('ir.json');
		fs.writeFileSync(
			path.join(directory, 'harper-contract.yaml'),
			'app: com.example.shop\nbuild: "1.0"\nselect:\n  Order: [status]\n',
		);
		const argv = ['generate-client', '--ir', 'ir.json', '--swift', 'ios', '--kotlin', 'android'];
		expect(await run([...argv, '--contract', 'harper-contract.yaml', '--build', '2.0 (9)'])).toBe(
			0,
		);
		expect(stderr.join('')).toContain('warning: sync profile "storefront" covers data.Product');
		const swiftManifest = JSON.parse(
			fs.readFileSync(path.join(directory, 'ios', 'harper-contract-manifest.json'), 'utf8'),
		);
		expect(swiftManifest).toMatchObject({
			app: 'com.example.shop',
			platform: 'swift',
			build: '2.0 (9)',
		});
		expect(swiftManifest.tables.map((/** @type {any} */ table) => table.name)).toEqual(['Order']);
		const kotlinManifest = JSON.parse(
			fs.readFileSync(path.join(directory, 'android', 'harper-contract-manifest.json'), 'utf8'),
		);
		expect(kotlinManifest).toMatchObject({ platform: 'kotlin', hash: swiftManifest.hash });
		const models = fs.readFileSync(
			path.join(directory, 'ios', 'Sources', 'HarperModels', 'Models.swift'),
			'utf8',
		);
		expect(models).toContain('public struct Order: ');
		expect(models).not.toContain('public struct Product: ');

		stderr = [];
		fs.writeFileSync(path.join(directory, 'harper-contract.yaml'), 'select:\n  Order: [stauts]\n');
		expect(await run([...argv, '--contract', 'harper-contract.yaml'])).toBe(2);
		expect(stderr.join('')).toContain('"stauts" is not a field of data.Order');
		expect(await run([...argv, '--contract', 'missing.yaml'])).toBe(2);
	});

	it('diffs two IRs and exits 1 only when an axis in --fail-on breaks', async () => {
		const before = writeIR('before.json');
		const added = spikeTables();
		added[0].attributes.push({ name: 'sku', type: 'String', nullable: false });
		const after = writeIR('after.json', added);

		expect(await run(['diff', before, before])).toBe(0);
		expect(stdout.join('')).toContain('read: identical, write: identical, storage: identical');
		stdout = [];
		expect(await run(['diff', before, after])).toBe(1);
		expect(stdout.join('')).toContain('breaks write: data.Product.sku added');
		expect(await run(['diff', before, after, '--fail-on', 'read,storage'])).toBe(0);
		expect(await run(['diff', before, after, '--fail-on', 'sideways'])).toBe(2);
	});

	it('prints the diff as JSON', async () => {
		const before = writeIR('before.json');
		stdout = [];
		expect(await run(['diff', before, before, '--json'])).toBe(0);
		expect(JSON.parse(stdout.join('')).compatibility).toEqual({
			read: 'identical',
			write: 'identical',
			storage: 'identical',
		});
	});

	/**
	 * @param {string} name
	 * @param {import('../../test/fixtures/contractLifecycle.js').Stage} stage
	 */
	const writeStage = (name, stage) => {
		fs.writeFileSync(path.join(directory, name), serializeSchemaIR(irAt(stage)));
		return name;
	};

	it('checks a generated package against a schema IR with contract check', async () => {
		writeStage('active.json', 'active');
		writeStage('deprecated.json', 'deprecated');
		writeStage('removed.json', 'removed');
		fs.writeFileSync(
			path.join(directory, 'harper-contract.yaml'),
			'app: com.example.shop\nselect:\n  Product: [name, price]\n',
		);
		const generate = [
			'generate-client',
			'--ir',
			'active.json',
			'--contract',
			'harper-contract.yaml',
		];
		expect(
			await run([...generate, '--swift', 'ios', '--kotlin', 'android', '--build', '1.0']),
		).toBe(0);
		const hash = JSON.parse(
			fs.readFileSync(path.join(directory, 'ios', 'harper-contract-manifest.json'), 'utf8'),
		).hash.slice(0, 12);
		stdout = [];

		expect(await run(['contract', 'check', 'ios', 'android', '--ir', 'active.json'])).toBe(0);
		expect(stdout.join('')).toBe(
			`${path.join('ios', 'harper-contract-manifest.json')} (com.example.shop 1.0 (swift), ${hash}): ok\n` +
				`${path.join('android', 'harper-contract-manifest.json')} (com.example.shop 1.0 (kotlin), ${hash}): ok\n`,
		);
		stdout = [];
		const check = ['contract', 'check', 'ios', '--ir', 'deprecated.json'];
		expect(await run([...check, '--date', '2027-02-28'])).toBe(0);
		expect(stdout.join('')).toContain(
			`: 1 warning\n  warning: data.Product.name is deprecated: ${REASON} (sunset ${SUNSET})\n`,
		);
		stdout = [];
		expect(await run([...check, '--date', '2027-03-02'])).toBe(1);
		expect(stdout.join('')).toContain(
			`: 1 error\n  error: data.Product.name passed its sunset date ${SUNSET} and may be removed: ${REASON}\n`,
		);
		stdout = [];
		expect(await run(['contract', 'check', 'ios', '--ir', 'removed.json', '--json'])).toBe(1);
		const report = JSON.parse(stdout.join(''));
		expect(report).toMatchObject({
			ok: false,
			manifests: [
				{
					path: path.join('ios', 'harper-contract-manifest.json'),
					app: 'com.example.shop',
					platform: 'swift',
					build: '1.0',
					ok: false,
					errors: [{ code: 'FIELD_MISSING', attribute: 'name' }],
				},
			],
		});

		expect(await run(['contract', 'check', 'ios'])).toBe(2);
		expect(await run(['contract', 'check', '--ir', 'active.json'])).toBe(2);
		expect(await run(['contract', 'check', 'ios', '--ir', 'active.json', '--date', '3/1'])).toBe(2);
		expect(await run(['contract', 'check', 'missing', '--ir', 'active.json'])).toBe(2);
		expect(await run(['contract', 'verify'])).toBe(2);
		expect(stderr.join('')).toContain('contract has one subcommand, check; got "verify"');
	});

	it('classifies a schema change against live contracts with schema check', async () => {
		writeStage('deprecated.json', 'deprecated');
		writeStage('removed.json', 'removed');
		const older = [
			manifestOf(irAt('active'), OLDER, 'swift'),
			manifestOf(irAt('active'), OLDER, 'kotlin'),
		];
		const newer = [manifestOf(irAt('active'), NEWER, 'swift')];
		/**
		 * @param {string} olderStatus
		 * @param {number} [olderDevices]
		 */
		const writeRegistry = (olderStatus, olderDevices = 1200) => {
			const file = path.join(directory, 'registry.json');
			fs.writeFileSync(
				file,
				JSON.stringify([
					registryEntry(older, { liveDevices: olderDevices, status: olderStatus }),
					registryEntry(newer, { liveDevices: 900 }),
				]),
			);
			return pathToFileURL(file).href;
		};
		const check = ['schema', 'check', 'deprecated.json', 'removed.json', '--against'];

		expect(await run([...check, writeRegistry('active')])).toBe(1);
		expect(stdout.join('')).toBe(
			[
				'breaking: 1 change checked against 2 live contracts',
				'breaking: data.Product.name removed',
				'  for 1,200 devices on builds com.example.shop 1.0 (swift, kotlin)',
				`    ${older[0].hash.slice(0, 12)} breaks read: it selects this field`,
				'',
			].join('\n'),
		);
		stdout = [];
		expect(await run([...check, writeRegistry('retired')])).toBe(0);
		expect(stdout.join('')).toBe(
			[
				'safe: 1 change checked against 1 live contract (1 retired; not checked)',
				'safe: data.Product.name removed',
				'',
			].join('\n'),
		);
		stdout = [];
		expect(await run([...check, writeRegistry('active', 0)])).toBe(0);
		expect(stdout.join('')).toContain(
			'safe: 1 change checked against 1 live contract (1 with no live devices; not checked)\n',
		);
		stdout = [];
		expect(await run([...check, writeRegistry('active'), '--json'])).toBe(1);
		expect(JSON.parse(stdout.join(''))).toMatchObject({
			status: 'breaking',
			changes: [{ kind: 'attributeRemoved', attribute: 'name', liveDevices: 1200 }],
		});

		fs.mkdirSync(path.join(directory, 'manifests'));
		[...older, ...newer].forEach((manifest, index) =>
			fs.writeFileSync(
				path.join(directory, 'manifests', `${index}.json`),
				JSON.stringify(manifest),
			),
		);
		stdout = [];
		expect(await run([...check, 'manifests'])).toBe(1);
		expect(stdout.join('')).toContain('  for builds com.example.shop 1.0 (swift, kotlin)\n');
		const unindexed = spikeTables();
		delete unindexed[0].attributes.find((/** @type {any} */ a) => a.name === 'category').indexed;
		writeIR('unindexed.json', unindexed);
		stdout = [];
		expect(
			await run(['schema', 'check', 'deprecated.json', 'unindexed.json', '--against', 'manifests']),
		).toBe(0);
		expect(stdout.join('')).toContain(
			'warning: data.Product.category is no longer indexed, and live contracts filter on it\n  for builds com.example.shop 2.0 (swift)\n',
		);

		expect(await run(['schema', 'check', 'removed.json', '--against', 'manifests'])).toBe(2);
		expect(await run(['schema', 'check', 'deprecated.json', 'removed.json'])).toBe(2);
		expect(await run([...check, 'nowhere'])).toBe(2);
		expect(await run(['schema'])).toBe(2);
		expect(stderr.join('')).toContain('schema has one subcommand, check\n');
	});

	it('lists the functions a contract calls in its manifest, and checks them', async () => {
		const withoutSpendSummary = functionProfiles();
		delete (/** @type {any} */ (withoutSpendSummary.profiles['my-orders'].functions).spendSummary);
		for (const [name, syncProfiles] of /** @type {const} */ ([
			['ir.json', functionProfiles()],
			['next.json', withoutSpendSummary],
		])) {
			fs.writeFileSync(
				path.join(directory, name),
				serializeSchemaIR(buildSchemaIR({ tables: spikeTables(), syncProfiles })),
			);
		}
		fs.writeFileSync(
			path.join(directory, 'harper-contract.yaml'),
			'app: com.example.shop\nbuild: "1.0"\nselect:\n  Order: [status]\nfunctions: [spendSummary, ping]\n',
		);
		const generate = ['generate-client', '--ir', 'ir.json', '--contract', 'harper-contract.yaml'];
		expect(await run([...generate, '--swift', 'ios'])).toBe(0);
		const manifest = JSON.parse(
			fs.readFileSync(path.join(directory, 'ios', 'harper-contract-manifest.json'), 'utf8'),
		);
		expect(manifest).toMatchObject({ manifestVersion: 2, functions: ['ping', 'spendSummary'] });

		stdout = [];
		expect(await run(['contract', 'check', 'ios', '--ir', 'ir.json'])).toBe(0);
		expect(await run(['contract', 'check', 'ios', '--ir', 'next.json'])).toBe(1);
		expect(stdout.join('')).toContain(
			': 1 error\n  error: function spendSummary is not declared by any sync profile in the schema, and this client calls it\n',
		);

		stdout = [];
		expect(await run(['schema', 'check', 'ir.json', 'next.json', '--against', 'ios'])).toBe(1);
		expect(stdout.join('')).toBe(
			[
				'breaking: 1 change checked against 1 live contract',
				'breaking: function spendSummary is no longer declared by sync profile "my-orders" (no longer in its functions); no sync profile declares it now',
				'  for builds com.example.shop 1.0 (swift)',
				`    ${manifest.hash.slice(0, 12)} breaks call: it calls spendSummary, and no profile it keeps declares it now`,
				'',
			].join('\n'),
		);

		fs.writeFileSync(
			path.join(directory, 'harper-contract.yaml'),
			'select:\n  Order: [status]\nfunctions: [spendSumary]\n',
		);
		expect(await run([...generate, '--swift', 'ios'])).toBe(2);
		expect(stderr.join('')).toContain(
			'no sync profile declares a function named "spendSumary" (declared: ping, spendSummary)',
		);
	});

	it('sends SCHEMA_CODEGEN_REGISTRY_AUTHORIZATION to an HTTP registry', async () => {
		writeStage('deprecated.json', 'deprecated');
		writeStage('removed.json', 'removed');
		const body = JSON.stringify([
			registryEntry([manifestOf(irAt('active'), OLDER)], { liveDevices: 3 }),
		]);
		const server = http.createServer((request, response) => {
			if (request.headers.authorization === 'Basic YWRtaW46cHc=') {
				response.writeHead(200, { 'content-type': 'application/json' }).end(body);
			} else {
				response.writeHead(401, 'Unauthorized').end();
			}
		});
		await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
		try {
			const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
			const argv = [
				'schema',
				'check',
				'deprecated.json',
				'removed.json',
				'--against',
				`http://127.0.0.1:${port}/ContractRegistry`,
			];
			/** @param {Record<string, string>} env */
			const runWith = (env) =>
				runCli(argv, {
					stdout: (text) => stdout.push(text),
					stderr: (text) => stderr.push(text),
					cwd: directory,
					env,
				});
			expect(await runWith({})).toBe(2);
			expect(stderr.join('')).toContain('HTTP 401');
			expect(await runWith({ SCHEMA_CODEGEN_REGISTRY_AUTHORIZATION: 'Basic YWRtaW46cHc=' })).toBe(
				1,
			);
			expect(stdout.join('')).toContain('  for 3 devices on builds com.example.shop 1.0 (swift)\n');
		} finally {
			await new Promise((resolve) => server.close(() => resolve(undefined)));
		}
	});

	it('runs as an executable and sets the exit code', () => {
		const bin = fileURLToPath(new URL('../../bin/schema-codegen.js', import.meta.url));
		expect(execFileSync(process.execPath, [bin, '--version'], { encoding: 'utf8' })).toMatch(
			/^@harperfast\/schema-codegen@/,
		);
		const result = spawnSync(process.execPath, [bin, 'diff', 'a.json'], {
			cwd: directory,
			encoding: 'utf8',
		});
		expect(result.status).toBe(2);
		expect(result.stderr).toContain('diff needs two schema IR files');
	});
});
