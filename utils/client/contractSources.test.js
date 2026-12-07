import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	irAt,
	manifestOf,
	NEWER,
	OLDER,
	registryEntry,
} from '../../test/fixtures/contractLifecycle.js';
import { MANIFEST_FILE, MANIFEST_VERSION, serializeContractManifest } from './contractManifest.js';
import { loadContracts, parseContractRegistry, readContractManifest } from './contractSources.js';

const swift = manifestOf(irAt('active'), OLDER, 'swift');
const kotlin = manifestOf(irAt('active'), OLDER, 'kotlin');
const newer = manifestOf(irAt('active'), NEWER, 'swift');

describe('contract sources', () => {
	/** @type {string} */
	let directory;
	beforeEach(() => {
		directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-contracts-'));
	});
	afterEach(() => {
		if (directory) fs.rmSync(directory, { recursive: true, force: true });
	});
	/**
	 * @param {string} name
	 * @param {unknown} value
	 */
	const write = (name, value) => {
		const file = path.join(directory, name);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
		return file;
	};

	it('reads every manifest under a directory as live, sharing a contract per hash', async () => {
		write(`ios/${MANIFEST_FILE}`, serializeContractManifest(swift));
		write(`android/${MANIFEST_FILE}`, serializeContractManifest(kotlin));
		write('shop-2.0.manifest.json', `\uFEFF${serializeContractManifest(newer)}`);
		write('package.json', { name: 'not-a-manifest' });
		write('tsconfig.json', '{\n\t// comments are allowed here\n}');
		write('tsconfig.build.json', '{ /* and here */ }');
		write('.eslintrc.json', '{ // and in dot-files\n}');
		write(`node_modules/x/${MANIFEST_FILE}`, { manifestVersion: 1, tables: 'skipped' });
		const { contracts, warnings } = await loadContracts('.', { cwd: directory });
		expect(warnings).toEqual([]);
		expect(contracts).toEqual([
			{
				hash: swift.hash,
				manifest: kotlin,
				builds: [
					{ app: 'com.example.shop', platform: 'kotlin', build: '1.0', publishedAt: null },
					{ app: 'com.example.shop', platform: 'swift', build: '1.0', publishedAt: null },
				],
				liveDevices: null,
				lastSeen: null,
				status: 'active',
				reasonCode: null,
				reason: null,
			},
			expect.objectContaining({ hash: newer.hash, liveDevices: null }),
		]);
	});

	it('refuses any JSON file in a directory that does not parse', async () => {
		write('shop-2.0.manifest.json', serializeContractManifest(newer));
		const manifest = write('shop-1.0.manifest.json', serializeContractManifest(swift).slice(0, 40));
		await expect(loadContracts(directory, { cwd: '/' })).rejects.toThrow(`cannot read ${manifest}`);
		fs.rmSync(manifest);
		const other = write('notes.json', '{');
		await expect(loadContracts(directory, { cwd: '/' })).rejects.toThrow(`cannot read ${other}`);
	});

	it('refuses a directory with no manifests and an invalid manifest in one', async () => {
		write('package.json', { name: 'x' });
		await expect(loadContracts(directory, { cwd: '/' })).rejects.toThrow('no contract manifests');
		write('bad.json', { manifestVersion: 1, hash: 'h', irVersion: 1, tables: [{}], types: [] });
		await expect(loadContracts(directory, { cwd: '/' })).rejects.toThrow(
			'expected a table with a database and a name',
		);
	});

	it('refuses a corrupt manifest file, follows symbolic links once, and groups by contents', async () => {
		write(`outside/ios/${MANIFEST_FILE}`, serializeContractManifest(swift));
		const root = path.join(directory, 'root');
		fs.mkdirSync(root);
		fs.symlinkSync(path.join(directory, 'outside', 'ios'), path.join(root, 'ios'));
		fs.symlinkSync(root, path.join(root, 'loop'));
		const linked = await loadContracts(root, { cwd: '/' });
		expect(linked.contracts.map((contract) => contract.builds)).toEqual([
			[{ app: 'com.example.shop', platform: 'swift', build: '1.0', publishedAt: null }],
		]);

		const edited = { ...newer, hash: swift.hash };
		write(`root/edited/${MANIFEST_FILE}`, serializeContractManifest(edited));
		const grouped = await loadContracts(root, { cwd: '/' });
		expect(grouped.contracts.map((contract) => contract.hash)).toEqual([newer.hash, swift.hash]);
		expect(grouped.warnings).toEqual([
			`${path.join(root, 'edited', MANIFEST_FILE)}: the manifest's contents hash to ${newer.hash}, not ${swift.hash}; checking its contents`,
		]);

		fs.symlinkSync(path.join(directory, 'gone'), path.join(root, 'ios-1.0'));
		await expect(loadContracts(root, { cwd: '/' })).rejects.toThrow(
			`cannot read ${path.join(root, 'ios-1.0')}: its link target is missing`,
		);
		fs.rmSync(path.join(root, 'ios-1.0'));
		fs.mkdirSync(path.join(root, 'empty', MANIFEST_FILE), { recursive: true });
		await expect(loadContracts(root, { cwd: '/' })).rejects.toThrow(
			`${path.join(root, 'empty', MANIFEST_FILE)} is not a file`,
		);
		fs.rmSync(path.join(root, 'empty'), { recursive: true });
		write(`root/android/${MANIFEST_FILE}`, '{');
		await expect(loadContracts(root, { cwd: '/' })).rejects.toThrow(
			`cannot read ${path.join(root, 'android', MANIFEST_FILE)}`,
		);
	});

	it('reads a registry file, a file URL, or a single manifest file', async () => {
		const registry = [
			registryEntry([swift, kotlin], { liveDevices: 120, status: 'retired' }),
			registryEntry([newer], { liveDevices: 900 }),
		];
		const file = write('registry.json', registry);
		for (const source of ['registry.json', pathToFileURL(file).href]) {
			const { contracts } = await loadContracts(source, { cwd: directory });
			expect(
				contracts.map((contract) => [contract.hash, contract.status, contract.liveDevices]),
			).toEqual([
				[swift.hash, 'retired', 120],
				[newer.hash, 'active', 900],
			]);
			expect(contracts[0]).toMatchObject({
				reasonCode: 'build.unsupported',
				builds: [
					expect.objectContaining({ platform: 'swift', publishedAt: '2026-11-02T10:00:00.000Z' }),
					expect.objectContaining({ platform: 'kotlin' }),
				],
			});
		}
		write('one.json', serializeContractManifest(newer));
		const { contracts } = await loadContracts('one.json', { cwd: directory });
		expect(contracts).toEqual([expect.objectContaining({ hash: newer.hash, status: 'active' })]);
		await expect(loadContracts('missing.json', { cwd: directory })).rejects.toThrow(
			'cannot read contracts from',
		);
		await expect(loadContracts('ftp://example.com/x', { cwd: directory })).rejects.toThrow(
			'expected a directory, a file, or an http(s) or file URL',
		);
	});

	it('fetches the registry read format over HTTP, with an Authorization header', async () => {
		const body = JSON.stringify([registryEntry([newer], { liveDevices: 900 })]);
		/** @type {(string | undefined)[][]} */
		const requests = [];
		const server = http.createServer((request, response) => {
			requests.push([request.headers.accept, request.headers.authorization]);
			if (request.headers.authorization !== 'Basic YWRtaW46cHc=') {
				response.writeHead(401).end();
			} else if (request.url === '/ContractRegistry') {
				response.writeHead(200, { 'content-type': 'application/json' }).end(body);
			} else {
				response.writeHead(404).end('nope');
			}
		});
		await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
		try {
			const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
			const url = `http://127.0.0.1:${port}/ContractRegistry`;
			const authorization = 'Basic YWRtaW46cHc=';
			const { contracts } = await loadContracts(url, { cwd: directory, authorization });
			expect(contracts.map((contract) => contract.liveDevices)).toEqual([900]);
			expect(requests).toEqual([['application/json', authorization]]);
			await expect(loadContracts(url, { cwd: directory })).rejects.toThrow('HTTP 401');
			await expect(
				loadContracts(`http://127.0.0.1:${port}/elsewhere`, { cwd: directory, authorization }),
			).rejects.toThrow('HTTP 404');
		} finally {
			await new Promise((resolve) => server.close(() => resolve(undefined)));
		}
	});

	it('keeps credentials and queries out of messages about a URL', async () => {
		const url = 'https://reader:secret@registry.example.com/ContractRegistry?token=abc#x';
		const label = 'https://registry.example.com/ContractRegistry';
		/** @param {() => Response} answer */
		const fetching = (answer) =>
			loadContracts(url, {
				cwd: directory,
				fetch: async () => answer(),
			});
		await expect(
			fetching(() => {
				throw new TypeError(`fetch failed for ${url}`);
			}),
		).rejects.toThrow(new Error(`cannot fetch contracts from ${label}: the request failed`));
		await expect(
			fetching(() => new Response('nope', { status: 500, statusText: `echo ${url}` })),
		).rejects.toThrow(new Error(`cannot fetch contracts from ${label}: HTTP 500`));
		const unclosable = new ReadableStream({
			cancel() {
				throw new Error('cannot cancel');
			},
		});
		await expect(fetching(() => new Response(unclosable, { status: 503 }))).rejects.toThrow(
			new Error(`cannot fetch contracts from ${label}: HTTP 503`),
		);
		await expect(fetching(() => new Response('{'))).rejects.toThrow(
			new Error(`contracts from ${label} are not JSON`),
		);
		const broken = new ReadableStream({
			pull(controller) {
				controller.error(new Error(`reset by ${url}`));
			},
		});
		await expect(fetching(() => new Response(broken))).rejects.toThrow(
			new Error(`cannot fetch contracts from ${label}: reading the response failed`),
		);
		/** @type {string[]} */
		const fetched = [];
		await expect(
			loadContracts('https:/registry.example.com/ContractRegistry?token=abc', {
				cwd: directory,
				fetch: async (input) => {
					fetched.push(String(input));
					return new Response('[]');
				},
			}),
		).rejects.toThrow(`contract registry ${label} lists no contracts`);
		expect(fetched).toHaveLength(1);
		await expect(
			loadContracts('ftp://reader:secret@example.com/x?token=abc', { cwd: directory }),
		).rejects.toThrow(/^cannot read contracts from ftp:\/\/example\.com\/x: /);
		await expect(
			loadContracts(` ${url}`, { cwd: directory, fetch: async () => new Response('[]') }),
		).rejects.toThrow(`contract registry ${label} lists no contracts`);
	});

	it('sends credentials only over https or to a loopback address', async () => {
		const answer = JSON.stringify([registryEntry([newer], { liveDevices: 1 })]);
		/** @type {string[]} */
		const fetched = [];
		/** @param {string} url */
		const load = (url) =>
			loadContracts(url, {
				cwd: directory,
				authorization: 'Bearer t',
				fetch: async (input) => {
					fetched.push(String(input));
					return new Response(answer);
				},
			});
		await expect(load('http://registry.example.com/ContractRegistry?k=v')).rejects.toThrow(
			'refusing to send credentials to http://registry.example.com/ContractRegistry over plain HTTP',
		);
		for (const url of [
			'https://registry.example.com/r',
			'http://localhost:9926/r',
			'http://127.0.0.1/r',
			'http://[::1]/r',
		]) {
			await load(url);
		}
		expect(fetched).toHaveLength(4);
		const anonymous = await loadContracts('http://registry.example.com/r', {
			cwd: directory,
			fetch: async () => new Response(answer),
		});
		expect(anonymous.contracts).toHaveLength(1);
	});

	it('refuses an empty registry, a manifest that does not match its hash, and a bad lastSeen', () => {
		expect(() => parseContractRegistry([], 'r')).toThrow(
			'contract registry r lists no contracts; a registry that every change would pass is more likely misconfigured than empty',
		);
		const entry = registryEntry([newer]);
		expect(() => parseContractRegistry([{ ...entry, hash: swift.hash }], 'r')).toThrow(
			`contract registry entry r [0] carries a manifest that does not hash to ${swift.hash}, so its builds' selection is unknown`,
		);
		const tampered = {
			...entry,
			manifest: { ...newer, tables: newer.tables.map((table) => ({ ...table, write: [] })) },
		};
		expect(() => parseContractRegistry([tampered], 'r')).toThrow('does not hash to');
		expect(() => parseContractRegistry([{ ...entry, status: 0 }], 'r')).toThrow(
			'has a status that is not text',
		);
		for (const lastSeen of ['', 'yesterday', '2026', 7]) {
			expect(() => parseContractRegistry([{ ...entry, lastSeen }], 'r')).toThrow(
				'has a lastSeen that is not a timestamp',
			);
		}
	});

	it('warns about an unknown status', () => {
		const entry = registryEntry([newer]);
		const paused = parseContractRegistry([{ ...entry, status: 'paused' }], 'r');
		expect(paused.contracts[0].status).toBe('paused');
		expect(paused.warnings).toEqual([
			`contract registry entry ${newer.hash} has the unknown status "paused"; checking it as live`,
		]);
	});

	it('validates the registry read format', () => {
		expect(() => parseContractRegistry({}, 'r')).toThrow('must be a JSON array');
		expect(() => parseContractRegistry([null], 'r')).toThrow('must be an object');
		expect(() => parseContractRegistry([{ manifest: newer }], 'r')).toThrow('has no hash');
		const entry = registryEntry([newer]);
		expect(() => parseContractRegistry([entry, entry], 'r')).toThrow('lists');
		expect(() => parseContractRegistry([{ ...entry, liveDevices: -1 }], 'r')).toThrow(
			'not a count',
		);
		expect(() => parseContractRegistry([{ ...entry, builds: {} }], 'r')).toThrow(
			'builds that are not an array',
		);
		expect(() =>
			parseContractRegistry(
				[{ ...entry, manifest: { ...newer, manifestVersion: MANIFEST_VERSION + 1 } }],
				'r',
			),
		).toThrow('newer than this generator reads');
		const minimal = parseContractRegistry([{ hash: newer.hash, manifest: newer }], 'r');
		expect(minimal.contracts[0]).toMatchObject({ builds: [], liveDevices: null, status: 'active' });
	});

	it('reads the manifest at the root of a generated package', () => {
		write(`ios/${MANIFEST_FILE}`, serializeContractManifest(swift));
		expect(readContractManifest(path.join(directory, 'ios'))).toEqual({
			manifest: swift,
			origin: path.join(directory, 'ios', MANIFEST_FILE),
		});
		expect(() => readContractManifest(path.join(directory, 'android'))).toThrow('cannot read');
	});
});
