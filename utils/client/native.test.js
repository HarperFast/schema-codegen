import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
	adversarialTables,
	coverageTables,
	coverageTypes,
	deprecationTables,
	deprecationTypes,
	spikeProfiles,
	spikeTables,
} from '../../test/fixtures/clientSchema.js';
import { buildSchemaIR } from './buildSchemaIR.js';
import { applyClientContract } from './clientContract.js';
import { MANIFEST_FILE } from './contractManifest.js';
import { emitKotlinModule } from './emitKotlin.js';
import { emitSwiftPackage } from './emitSwift.js';

/**
 * `auto` (default) runs each language when its toolchain is found; `require` fails when one is
 * missing, so a CI host meant to cover them cannot pass vacuously; `skip` runs nothing.
 */
const mode = process.env.SCHEMA_CODEGEN_NATIVE_TESTS ?? 'auto';
const harnesses = new URL('../../test/fixtures/native/', import.meta.url);
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'codegen-native-'));
afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));

const ir = buildSchemaIR({
	tables: [...spikeTables(), ...coverageTables(), ...adversarialTables()],
	types: coverageTypes(),
	syncProfiles: spikeProfiles(),
	generator: '@harperfast/schema-codegen@native-test',
});

/**
 * A narrowed client over the deprecation fixture: deprecated attributes in records, insert and
 * patch bodies, the patch's clear field and a nested type, and an attribute the contract omits.
 */
const deprecatedClient = applyClientContract(
	buildSchemaIR({
		tables: [
			...deprecationTables(),
			{
				...deprecationTables()[0],
				tableName: 'Archive',
				attributes: [...deprecationTables()[0].attributes, { name: 'secret', type: 'String' }],
			},
		],
		types: deprecationTypes(),
		generator: '@harperfast/schema-codegen@native-test',
	}),
	{
		select: {
			Listing: '*',
			Archive: ['title', 'name', 'default', 'legacyCode', 'createdAt', 'place'],
		},
	},
);
/** Text each compiler's deprecation warnings must carry: reasons and the sunset date. */
const DEPRECATION_WARNINGS = ['$x (sunset 2027-06-30)', 'no longer used', 'use postalCode'];

/**
 * Compiler diagnostics that report a deprecated use: the located lines, not the source excerpts.
 * @param {string} output
 * @returns {string[]}
 */
function deprecationWarnings(output) {
	return output.split('\n').filter((line) => /^\S.*: warning: .*is deprecated/.test(line));
}

/**
 * @param {string} command
 * @returns {string | null}
 */
function onPath(command) {
	const result = spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], {
		encoding: 'utf8',
	});
	return result.status === 0 ? result.stdout.split(/\r?\n/)[0].trim() : null;
}

function swiftAvailable() {
	if (mode === 'skip' || process.platform !== 'darwin') return false;
	return spawnSync('xcrun', ['--find', 'swiftc'], { encoding: 'utf8' }).status === 0;
}

function kotlinToolchain() {
	if (mode === 'skip') return null;
	const kotlinc = process.env.KOTLINC ?? onPath('kotlinc');
	const java = process.env.JAVA_HOME
		? path.join(process.env.JAVA_HOME, 'bin', 'java')
		: onPath('java');
	return kotlinc && java && fs.existsSync(java) ? { kotlinc, java } : null;
}

/**
 * @param {import('./emitSwift.js').EmittedFile[]} files
 * @param {string} directory
 */
function write(files, directory) {
	for (const file of files) {
		const target = path.join(directory, ...file.path.split('/'));
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, file.content);
	}
}

const swift = swiftAvailable();
const kotlin = kotlinToolchain();

describe('native toolchains', () => {
	it.runIf(mode === 'require')('are present when required', () => {
		expect(swift, 'swiftc (Xcode) is required').toBe(true);
		expect(kotlin, 'kotlinc and java are required').toBeTruthy();
	});
});

describe.runIf(swift)('generated Swift', () => {
	it('compiles in Swift 5 and 6 language modes and keeps the model contract, through a reopened SQLite replica', () => {
		const directory = path.join(workspace, 'swift');
		write(emitSwiftPackage(ir), directory);
		const sources = path.join(directory, 'Sources', 'HarperModels');
		const main = path.join(sources, 'main.swift');
		fs.copyFileSync(new URL('SwiftHarness.swift', harnesses), main);
		const inputs = ['HarperRuntime.swift', 'HarperSchema.swift', 'Models.swift', 'main.swift'].map(
			(name) => path.join(sources, name),
		);
		execFileSync('xcrun', ['swiftc', '-swift-version', '5', '-typecheck', ...inputs], {
			encoding: 'utf8',
			stdio: 'pipe',
		});
		const binary = path.join(directory, 'harness');
		execFileSync(
			'xcrun',
			[
				'swiftc',
				'-swift-version',
				'6',
				'-warnings-as-errors',
				'-o',
				binary,
				...inputs,
				'-lsqlite3',
			],
			{
				encoding: 'utf8',
				stdio: 'pipe',
			},
		);
		const output = spawnSync(binary, { encoding: 'utf8' });
		expect(output.stdout + output.stderr).toMatch(/^PASS \d+\n$/);
		expect(output.status).toBe(0);
	}, 600_000);
});

describe.runIf(swift)('generated Swift fields, from another module', () => {
	it('name attributes, check values and carry the manifest, and refuse the wrong name, type or model', () => {
		const directory = path.join(workspace, 'swift-fields');
		// Text that Swift would read as an escape, an interpolation or the end of a literal.
		const contract = { app: 'com.example.shop', build: '1.4 "beta" \\(x) \\#(y) \u2028' };
		write(emitSwiftPackage(ir, { contract }), directory);
		const sources = path.join(directory, 'Sources', 'HarperModels');
		execFileSync(
			'xcrun',
			[
				'swiftc',
				'-swift-version',
				'5',
				'-warnings-as-errors',
				'-parse-as-library',
				'-module-name',
				'HarperModels',
				'-emit-library',
				'-emit-module',
				'-emit-module-path',
				path.join(directory, 'HarperModels.swiftmodule'),
				'-o',
				path.join(directory, 'libHarperModels.dylib'),
				...fs.readdirSync(sources).map((name) => path.join(sources, name)),
			],
			{ encoding: 'utf8', stdio: 'pipe' },
		);
		const client = ['-swift-version', '6', '-I', directory];
		const binary = path.join(directory, 'client');
		const harness = fileURLToPath(new URL('FieldHarness.swift', harnesses));
		const link = ['-L', directory, '-lHarperModels', '-Xlinker', '-rpath', '-Xlinker', directory];
		execFileSync(
			'xcrun',
			['swiftc', ...client, '-warnings-as-errors', '-o', binary, harness, ...link],
			{ encoding: 'utf8', stdio: 'pipe' },
		);
		const output = spawnSync(binary, [path.join(directory, MANIFEST_FILE)], { encoding: 'utf8' });
		expect(output.stdout + output.stderr).toMatch(/^PASS \d+\n$/);
		expect(output.status).toBe(0);

		const probe = fileURLToPath(new URL('FieldProbe.swift', harnesses));
		const refused = spawnSync(
			'xcrun',
			['swiftc', ...client, '-parse-as-library', '-typecheck', probe],
			{ encoding: 'utf8' },
		);
		expect(refused.status).not.toBe(0);
		const errors = refused.stderr.split('\n').filter((line) => /^\S.*: error: /.test(line));
		fs.readFileSync(probe, 'utf8')
			.split('\n')
			.forEach((line, index) => {
				const expected = line.split('// error: ')[1];
				const found = errors.filter((error) => error.includes(`FieldProbe.swift:${index + 1}:`));
				if (expected) expect(found.join('\n')).toContain(expected);
				else expect(found).toEqual([]);
			});
	}, 600_000);
});

describe.runIf(swift)('generated Swift for a narrowed client with deprecated attributes', () => {
	it('compiles without warnings, and the compiler reports deprecation where the client uses them', () => {
		const directory = path.join(workspace, 'swift-deprecated');
		write(emitSwiftPackage(deprecatedClient.ir, { contract: deprecatedClient }), directory);
		const sources = path.join(directory, 'Sources', 'HarperModels');
		const inputs = ['HarperRuntime.swift', 'HarperSchema.swift', 'Models.swift'].map((name) =>
			path.join(sources, name),
		);
		execFileSync(
			'xcrun',
			[
				'swiftc',
				'-swift-version',
				'6',
				'-warnings-as-errors',
				'-parse-as-library',
				'-typecheck',
				...inputs,
			],
			{ encoding: 'utf8', stdio: 'pipe' },
		);
		const probe = path.join(directory, 'DeprecationProbe.swift');
		fs.copyFileSync(new URL('DeprecationProbe.swift', harnesses), probe);
		const checked = spawnSync(
			'xcrun',
			['swiftc', '-swift-version', '6', '-parse-as-library', '-typecheck', ...inputs, probe],
			{ encoding: 'utf8' },
		);
		expect(checked.status, checked.stderr).toBe(0);
		const warnings = deprecationWarnings(checked.stderr);
		expect(warnings.length).toBeGreaterThan(0);
		expect(warnings.filter((line) => !line.includes('DeprecationProbe.swift'))).toEqual([]);
		for (const message of DEPRECATION_WARNINGS) expect(checked.stderr).toContain(message);
		expect(checked.stderr).toMatch(/'default' is deprecated/);
		expect(checked.stderr).toContain('read _version instead');
	}, 600_000);
});

describe.runIf(kotlin)('generated Kotlin', () => {
	it('compiles without warnings and keeps the model contract', () => {
		const toolchain = /** @type {{ kotlinc: string, java: string }} */ (kotlin);
		const directory = path.join(workspace, 'kotlin');
		write(emitKotlinModule(ir, { packageName: 'harper.harness' }), directory);
		const sources = path.join(directory, 'src', 'main', 'kotlin', 'harper', 'harness');
		fs.copyFileSync(new URL('KotlinHarness.kt', harnesses), path.join(sources, 'KotlinHarness.kt'));
		const jar = path.join(directory, 'harness.jar');
		const compiled = spawnSync(
			toolchain.kotlinc,
			[
				'-Werror',
				'-include-runtime',
				'-d',
				jar,
				...fs.readdirSync(sources).map((name) => path.join(sources, name)),
			],
			{ encoding: 'utf8', shell: process.platform === 'win32' },
		);
		expect(compiled.stderr, compiled.stderr).not.toMatch(/error:/);
		expect(compiled.status).toBe(0);
		const output = spawnSync(toolchain.java, ['-cp', jar, 'harper.harness.KotlinHarnessKt'], {
			encoding: 'utf8',
		});
		expect(output.stdout + output.stderr).toMatch(/^PASS \d+\r?\n$/);
		expect(output.status).toBe(0);
	}, 600_000);
});

describe.runIf(kotlin)('generated Kotlin for a narrowed client with deprecated attributes', () => {
	it('compiles without warnings, and the compiler reports deprecation where the client uses them', () => {
		const toolchain = /** @type {{ kotlinc: string, java: string }} */ (kotlin);
		const directory = path.join(workspace, 'kotlin-deprecated');
		write(
			emitKotlinModule(deprecatedClient.ir, {
				packageName: 'harper.probe',
				contract: deprecatedClient,
			}),
			directory,
		);
		const sources = path.join(directory, 'src', 'main', 'kotlin', 'harper', 'probe');
		const generated = fs.readdirSync(sources).map((name) => path.join(sources, name));
		const compile = (/** @type {string[]} */ args) =>
			spawnSync(toolchain.kotlinc, args, {
				encoding: 'utf8',
				shell: process.platform === 'win32',
			});
		const clean = compile(['-Werror', '-d', path.join(directory, 'clean'), ...generated]);
		expect(clean.stderr, clean.stderr).not.toMatch(/(error|warning):/);
		expect(clean.status).toBe(0);
		const probe = path.join(directory, 'DeprecationProbe.kt');
		fs.copyFileSync(new URL('DeprecationProbe.kt', harnesses), probe);
		const checked = compile(['-d', path.join(directory, 'probe'), ...generated, probe]);
		expect(checked.status, checked.stderr).toBe(0);
		for (const message of DEPRECATION_WARNINGS) expect(checked.stderr).toContain(message);
		const warnings = deprecationWarnings(checked.stderr);
		expect(warnings.length).toBeGreaterThan(0);
		expect(warnings.filter((line) => !line.includes('DeprecationProbe.kt'))).toEqual([]);
	}, 600_000);
});
