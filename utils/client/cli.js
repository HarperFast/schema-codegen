import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
	findStaleGeneratedFiles,
	publishClientOutputs,
	renderClientOutputs,
	staleFileMessage,
	swiftRuntimeWarnings,
} from './clientOutputs.js';
import { applyClientContract, loadClientContractFile } from './clientContract.js';
import { assertISODate, checkContractManifests, todayUTC } from './contractCheck.js';
import { loadContracts, readContractManifest } from './contractSources.js';
import { diffSchemaIR } from './diffSchemaIR.js';
import { GENERATOR } from './generator.js';
import { checkSchemaAgainstContracts } from './schemaCheck.js';
import { assertSchemaIR } from './validateSchemaIR.js';

const USAGE = `Usage:
  schema-codegen generate-client --ir <file> [--swift <dir>] [--swift-module <name>]
                                 [--swift-runtime <module> --swift-runtime-package <path|url@version>]
                                 [--kotlin <dir>] [--kotlin-package <name>]
                                 [--contract <harper-contract.yaml>] [--build <id>]
  schema-codegen diff <from-ir> <to-ir> [--json] [--fail-on read,write,storage]
  schema-codegen contract check <manifest|package-dir>... --ir <file> [--date YYYY-MM-DD] [--json]
  schema-codegen schema check <from-ir> <to-ir> --against <dir|file|url> [--json]

generate-client  Writes a Swift package and/or Kotlin module from a schema IR file, each with the
                 client's contract manifest; --contract narrows them to the fields it selects.
diff             Compares two schema IR files; exits 1 when the change breaks an axis in --fail-on.
contract check   Checks client contract manifests against a schema IR; exits 1 when a manifest
                 selects a table or field the schema no longer serves, or one past its sunset
                 date (UTC).
schema check     Classifies a schema change against the live contracts in a directory of
                 manifests or a contract registry; exits 1 when it breaks any of them. An http(s)
                 registry is sent SCHEMA_CODEGEN_REGISTRY_AUTHORIZATION as its Authorization header.
`;

const AXES = ['read', 'write', 'storage'];

/**
 * @typedef {Object} CliIO
 * @property {(text: string) => void} stdout
 * @property {(text: string) => void} stderr
 * @property {string} cwd
 * @property {Record<string, string | undefined>} [env] defaults to `process.env`
 */

/**
 * Runs the CLI; resolves to the exit code (0 success, 1 breaking diff, 2 usage or input error).
 * @param {string[]} argv the arguments after the executable and script
 * @param {CliIO} io
 * @returns {Promise<number>}
 */
export async function runCli(argv, io) {
	const [command, ...rest] = argv;
	try {
		switch (command) {
			case 'generate-client':
				return await generateClient(rest, io);
			case 'diff':
				return diff(rest, io);
			case 'contract':
				return checkCommand('contract', rest, contractCheck, io);
			case 'schema':
				return await checkCommand('schema', rest, schemaCheck, io);
			case '--version':
			case '-v':
				io.stdout(`${GENERATOR}\n`);
				return 0;
			case undefined:
			case '--help':
			case '-h':
				io.stdout(USAGE);
				return command === undefined ? 2 : 0;
			default:
				io.stderr(`schema-codegen: unknown command "${command}"\n${USAGE}`);
				return 2;
		}
	} catch (error) {
		io.stderr(`schema-codegen: ${/** @type {Error} */ (error).message}\n`);
		return 2;
	}
}

/**
 * @param {string[]} args
 * @param {CliIO} io
 * @returns {Promise<number>}
 */
async function generateClient(args, io) {
	const { values } = parseArgs({
		args,
		options: {
			ir: { type: 'string' },
			swift: { type: 'string' },
			'swift-module': { type: 'string' },
			'swift-runtime': { type: 'string' },
			'swift-runtime-package': { type: 'string' },
			kotlin: { type: 'string' },
			'kotlin-package': { type: 'string' },
			contract: { type: 'string' },
			build: { type: 'string' },
		},
		strict: true,
	});
	if (!values.ir) throw new Error('generate-client needs --ir <file>');
	if (!values.swift && !values.kotlin)
		throw new Error('generate-client needs --swift <dir> and/or --kotlin <dir>');
	const ir = readIR(path.resolve(io.cwd, values.ir));
	const options = {
		baseDirectory: io.cwd,
		swift: values.swift,
		swiftModule: values['swift-module'],
		swiftRuntime: values['swift-runtime'],
		swiftRuntimePackage: values['swift-runtime-package'],
		kotlin: values.kotlin,
		kotlinPackage: values['kotlin-package'],
	};
	const contractDocument = values.contract
		? await loadClientContractFile(path.resolve(io.cwd, values.contract))
		: undefined;
	const client = applyClientContract(ir, contractDocument, { build: values.build });
	for (const diagnostic of client.diagnostics) io.stderr(`warning: ${diagnostic.message}\n`);
	const outputs = renderClientOutputs(ir, options, client);
	const { written, createdScaffolds } = publishClientOutputs(outputs);
	for (const file of [...createdScaffolds, ...written])
		io.stdout(`wrote ${path.relative(io.cwd, file)}\n`);
	if (written.length + createdScaffolds.length === 0) io.stdout('generated files are up to date\n');
	for (const warning of swiftRuntimeWarnings(options)) io.stderr(`warning: ${warning}\n`);
	for (const directory of [options.swift, options.kotlin]) {
		if (!directory) continue;
		for (const stale of findStaleGeneratedFiles(path.resolve(io.cwd, directory), outputs)) {
			io.stderr(`warning: ${staleFileMessage(stale, options, path.relative(io.cwd, stale))}\n`);
		}
	}
	return 0;
}

/**
 * @param {string[]} args
 * @param {CliIO} io
 * @returns {number}
 */
function diff(args, io) {
	const { values, positionals } = parseArgs({
		args,
		options: { json: { type: 'boolean' }, 'fail-on': { type: 'string' } },
		allowPositionals: true,
		strict: true,
	});
	if (positionals.length !== 2) throw new Error('diff needs two schema IR files');
	const failOn = (values['fail-on'] ?? AXES.join(','))
		.split(',')
		.map((axis) => axis.trim())
		.filter(Boolean);
	const unknown = failOn.filter((axis) => !AXES.includes(axis));
	if (unknown.length > 0)
		throw new Error(`--fail-on accepts ${AXES.join(', ')}; got ${unknown.join(', ')}`);

	const from = readIR(path.resolve(io.cwd, positionals[0]));
	const to = readIR(path.resolve(io.cwd, positionals[1]));
	const result = diffSchemaIR(from, to);
	if (values.json) {
		io.stdout(`${JSON.stringify(result, null, '\t')}\n`);
	} else {
		const { read, write, storage } = result.compatibility;
		io.stdout(`read: ${read}, write: ${write}, storage: ${storage}\n`);
		for (const change of result.changes) {
			io.stdout(
				`  ${change.breaks.length > 0 ? `breaks ${change.breaks.join('+')}` : 'additive'}: ${change.message}\n`,
			);
		}
		for (const rename of result.source)
			io.stdout(`  type renamed: ${rename.from} -> ${rename.to}\n`);
		for (const profile of result.profiles)
			io.stdout(`  profile ${profile.kind}: ${profile.name}\n`);
	}
	const breaking = failOn.some(
		(axis) =>
			result.compatibility[/** @type {'read' | 'write' | 'storage'} */ (axis)] === 'breaking',
	);
	return breaking ? 1 : 0;
}

/**
 * @template {number | Promise<number>} T
 * @param {string} group
 * @param {string[]} args
 * @param {(args: string[], io: CliIO) => T} run
 * @param {CliIO} io
 * @returns {T}
 */
function checkCommand(group, args, run, io) {
	const [subcommand, ...rest] = args;
	if (subcommand !== 'check') {
		throw new Error(
			`${group} has one subcommand, check${subcommand === undefined ? '' : `; got "${subcommand}"`}`,
		);
	}
	return run(rest, io);
}

/**
 * @param {string[]} args
 * @param {CliIO} io
 * @returns {number}
 */
function contractCheck(args, io) {
	const { values, positionals } = parseArgs({
		args,
		options: { ir: { type: 'string' }, date: { type: 'string' }, json: { type: 'boolean' } },
		allowPositionals: true,
		strict: true,
	});
	if (!values.ir) throw new Error('contract check needs --ir <file>');
	if (positionals.length === 0)
		throw new Error('contract check needs a contract manifest or a generated package directory');
	const date = values.date ?? todayUTC();
	assertISODate(date);
	const ir = parseIRFile(path.resolve(io.cwd, values.ir));
	const read = positionals.map((location) => readContractManifest(path.resolve(io.cwd, location)));
	const checks = checkContractManifests(
		read.map(({ manifest }) => manifest),
		ir,
		{ date },
	);
	const results = read.map(({ manifest, origin }, index) => ({
		path: path.relative(io.cwd, origin) || origin,
		app: manifest.app ?? null,
		platform: manifest.platform ?? null,
		build: manifest.build ?? null,
		...checks[index],
	}));
	const ok = results.every((result) => result.ok);
	if (values.json) {
		io.stdout(`${JSON.stringify({ ok, date, manifests: results }, null, '\t')}\n`);
		return ok ? 0 : 1;
	}
	for (const result of results) {
		const counts = [
			...(result.errors.length > 0 ? [count(result.errors.length, 'error')] : []),
			...(result.warnings.length > 0 ? [count(result.warnings.length, 'warning')] : []),
		];
		const label = `${buildsText([result])}, ${result.hash.slice(0, 12)}`;
		io.stdout(`${result.path} (${label}): ${counts.length > 0 ? counts.join(', ') : 'ok'}\n`);
		for (const error of result.errors) io.stdout(`  error: ${error.message}\n`);
		for (const warning of result.warnings) io.stdout(`  warning: ${warning.message}\n`);
	}
	return ok ? 0 : 1;
}

/**
 * @param {string[]} args
 * @param {CliIO} io
 * @returns {Promise<number>}
 */
async function schemaCheck(args, io) {
	const { values, positionals } = parseArgs({
		args,
		options: { against: { type: 'string' }, json: { type: 'boolean' } },
		allowPositionals: true,
		strict: true,
	});
	if (positionals.length !== 2)
		throw new Error('schema check needs two schema IR files: the current one and the proposed one');
	if (!values.against) throw new Error('schema check needs --against <dir|file|url>');
	const from = parseIRFile(path.resolve(io.cwd, positionals[0]));
	const to = parseIRFile(path.resolve(io.cwd, positionals[1]));
	const { contracts, warnings } = await loadContracts(values.against, {
		cwd: io.cwd,
		authorization: (io.env ?? process.env)[REGISTRY_AUTHORIZATION] || undefined,
	});
	for (const warning of warnings) io.stderr(`warning: ${warning}\n`);
	const report = checkSchemaAgainstContracts(from, to, contracts);
	io.stdout(values.json ? `${JSON.stringify(report, null, '\t')}\n` : formatSchemaCheck(report));
	return report.status === 'breaking' ? 1 : 0;
}

const REGISTRY_AUTHORIZATION = 'SCHEMA_CODEGEN_REGISTRY_AUTHORIZATION';

const STATUS_LABELS = { breaking: 'breaking', shim: 'safe with a shim', safe: 'safe' };

/**
 * @param {import('./schemaCheck.js').SchemaCheck} report
 * @returns {string}
 */
function formatSchemaCheck(report) {
	const live = report.contracts.filter((contract) => contract.live).length;
	const retired = report.contracts.filter((contract) => contract.status === 'retired').length;
	const idle = report.contracts.length - live - retired;
	const skipped = [
		...(retired > 0 ? [`${retired} retired`] : []),
		...(idle > 0 ? [`${idle} with no live devices`] : []),
	];
	const lines = [
		`${STATUS_LABELS[report.status]}: ${count(report.changes.length, 'change')} checked against ${count(live, 'live contract')}${skipped.length > 0 ? ` (${skipped.join(', ')}; not checked)` : ''}`,
	];
	for (const status of /** @type {const} */ (['breaking', 'shim', 'safe'])) {
		for (const change of report.changes.filter((candidate) => candidate.status === status)) {
			lines.push(`${STATUS_LABELS[status]}: ${change.message}`);
			if (status === 'safe') continue;
			const affected = change.contracts.filter((verdict) => verdict.status === status);
			lines.push(
				audienceText(
					change.liveDevices,
					change.builds,
					affected.map((verdict) => verdict.hash),
				),
			);
			for (const verdict of change.contracts) {
				const what =
					verdict.status === 'shim' ? 'safe with a shim' : `breaks ${verdict.breaks.join('+')}`;
				lines.push(`    ${verdict.hash.slice(0, 12)} ${what}: ${verdict.reason}`);
			}
		}
	}
	for (const warning of report.warnings) {
		lines.push(
			`warning: ${warning.message}`,
			audienceText(warning.liveDevices, warning.builds, warning.contracts),
		);
	}
	return `${lines.join('\n')}\n`;
}

/**
 * @param {number | null} liveDevices
 * @param {import('./contractSources.js').ContractBuild[]} builds
 * @param {string[]} hashes the contracts, named when no builds are known
 * @returns {string}
 */
function audienceText(liveDevices, builds, hashes) {
	const devices = liveDevices === null ? '' : `${count(liveDevices, 'device')} on `;
	const who =
		builds.length > 0
			? `builds ${buildsText(builds)}`
			: `contracts ${hashes.map((hash) => hash.slice(0, 12)).join(', ')}`;
	return `  for ${devices}${who}`;
}

/**
 * Builds as `app build (platforms)`, one entry per app and build.
 * @param {{ app: string | null, build: string | null, platform: string | null }[]} builds
 * @returns {string}
 */
function buildsText(builds) {
	/** @type {Map<string, Set<string>>} */
	const platforms = new Map();
	for (const build of builds) {
		const label = `${build.app ?? 'unknown app'}${build.build === null ? '' : ` ${build.build}`}`;
		const set = platforms.get(label) ?? new Set();
		if (build.platform) set.add(build.platform);
		platforms.set(label, set);
	}
	return [...platforms]
		.map(([label, set]) => (set.size > 0 ? `${label} (${[...set].join(', ')})` : label))
		.join(', ');
}

/**
 * @param {number} value
 * @param {string} noun
 * @returns {string}
 */
function count(value, noun) {
	return `${value.toLocaleString('en-US')} ${noun}${value === 1 ? '' : 's'}`;
}

/**
 * @param {string} filePath
 * @returns {import('./irTypes.js').SchemaIR}
 */
function readIR(filePath) {
	const ir = parseIRFile(filePath);
	assertSchemaIR(ir);
	return ir;
}

/**
 * A schema IR file, parsed but not validated, for a command whose check validates it.
 * @param {string} filePath
 * @returns {import('./irTypes.js').SchemaIR}
 */
function parseIRFile(filePath) {
	try {
		return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
	} catch (error) {
		throw new Error(`cannot read schema IR ${filePath}: ${/** @type {Error} */ (error).message}`, {
			cause: error,
		});
	}
}
