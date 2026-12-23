/** @import { SchemaIR } from './irTypes.js' */
/** @import { ClientContract } from './clientContract.js' */
/** @import { StagedFile } from '../writeIfChanged.js' */
import fs from 'node:fs';
import path from 'node:path';
import { commitStaged, discardStaged, readIfExists, stageFile } from '../writeIfChanged.js';
import { applyClientContract } from './clientContract.js';
import { isGeneratedManifest, MANIFEST_FILE } from './contractManifest.js';
import { GENERATED_MARKER } from './emitSupport.js';
import { emitKotlinModule } from './emitKotlin.js';
import { emitSwiftPackage } from './emitSwift.js';

/** Package-root folders holding copies of generated sources that are not stale (Gradle's output). */
const ROOT_BUILD_DIRECTORIES = new Set(['build', 'node_modules']);

/**
 * Where client outputs go. Relative paths resolve against `baseDirectory`.
 * @typedef {Object} ClientOutputOptions
 * @property {string} [baseDirectory]
 * @property {string} [schemaIR] the IR JSON file
 * @property {string} [swift] the Swift package directory
 * @property {string} [swiftModule]
 * @property {string} [swiftRuntime] the module to import the runtime types from, instead of
 *   generating them into the package
 * @property {string} [swiftRuntimePackage] the path or URL of the package that vends it
 * @property {string} [kotlin] the Kotlin module directory
 * @property {string} [kotlinPackage]
 * @property {string} [contract] the client contract file (`harper-contract.yaml`)
 */

/**
 * @typedef {Object} ClientOutput
 * @property {string} path absolute
 * @property {string} content
 * @property {boolean} scaffold written only when absent
 * @property {'swift' | 'kotlin' | 'ir'} target
 * @property {boolean} [manifest] the contract manifest: never written over a file it did not generate
 */

/**
 * @param {ClientOutputOptions} options
 * @returns {import('./emitSwift.js').SwiftRuntime | undefined}
 */
function swiftRuntimeOf({ swiftRuntime, swiftRuntimePackage }) {
	if (swiftRuntime == null && swiftRuntimePackage == null) return undefined;
	if (swiftRuntime == null) {
		throw new Error('swiftRuntimePackage needs swiftRuntime: the module to import from it');
	}
	if (swiftRuntimePackage == null) {
		throw new Error('swiftRuntime needs swiftRuntimePackage: the path or URL of its package');
	}
	return { module: swiftRuntime, package: swiftRuntimePackage };
}

/**
 * What a package generated before `swiftRuntime` was set still needs from its owner.
 * @param {ClientOutputOptions} options
 * @returns {string[]}
 */
export function swiftRuntimeWarnings({ baseDirectory = '', swift, swiftRuntime }) {
	if (!swift || swiftRuntime == null) return [];
	const manifest = path.resolve(baseDirectory, swift, 'Package.swift');
	return fs.readFileSync(manifest, 'utf8').includes(`"${swiftRuntime}"`)
		? []
		: [`${manifest} does not depend on "${swiftRuntime}", which the generated models import`];
}

/**
 * @param {SchemaIR} ir
 * @returns {string}
 */
export function serializeSchemaIR(ir) {
	return `${JSON.stringify(ir, null, '\t')}\n`;
}

/**
 * Renders every requested output in memory, the IR file last: it is the baseline the next run
 * diffs against, so it must never be published ahead of the sources generated from it. The IR
 * file always describes the whole schema; the packages are generated from the client contract's
 * view of it.
 * @param {SchemaIR} ir
 * @param {ClientOutputOptions} options
 * @param {ClientContract} [client] from `applyClientContract`; by default every field of every table
 * @returns {ClientOutput[]}
 */
export function renderClientOutputs(ir, options, client = applyClientContract(ir, undefined)) {
	const base = options.baseDirectory ?? '';
	const runtime = swiftRuntimeOf(options);
	const contract = {
		app: client.app,
		build: client.build,
		schemaHash: client.schemaHash,
		functions: client.functions,
	};
	/** @type {ClientOutput[]} */
	const outputs = [];
	if (options.swift) {
		const directory = path.resolve(base, options.swift);
		for (const file of emitSwiftPackage(client.ir, {
			module: options.swiftModule,
			runtime,
			contract,
		})) {
			outputs.push({
				path: path.join(directory, ...file.path.split('/')),
				content: file.content,
				scaffold: file.scaffold,
				target: 'swift',
				...(file.path === MANIFEST_FILE ? { manifest: true } : {}),
			});
		}
	}
	if (options.kotlin) {
		const directory = path.resolve(base, options.kotlin);
		for (const file of emitKotlinModule(client.ir, {
			packageName: options.kotlinPackage,
			contract,
		})) {
			outputs.push({
				path: path.join(directory, ...file.path.split('/')),
				content: file.content,
				scaffold: file.scaffold,
				target: 'kotlin',
				...(file.path === MANIFEST_FILE ? { manifest: true } : {}),
			});
		}
	}
	if (options.schemaIR) {
		outputs.push({
			path: path.resolve(base, options.schemaIR),
			content: serializeSchemaIR(ir),
			scaffold: false,
			target: 'ir',
		});
	}
	return outputs;
}

/**
 * Publishes changed outputs, and scaffolds that do not exist yet, as one generation: every file is
 * staged beside its target before any is moved into place, in order, and a failure while moving
 * them restores the files already replaced, so a failed write leaves the previous generation.
 * @param {ClientOutput[]} outputs
 * @returns {{ written: string[], createdScaffolds: string[] }}
 */
export function publishClientOutputs(outputs) {
	/** @type {{ output: ClientOutput, staged: StagedFile, previous: string | undefined }[]} */
	const pending = [];
	try {
		for (const output of outputs) {
			const previous = readIfExists(output.path);
			if (output.scaffold ? previous !== undefined : previous === output.content) continue;
			if (output.manifest && previous !== undefined && !isGeneratedManifest(previous)) {
				throw new Error(
					`${output.path} exists and is not a generated contract manifest; move it so the manifest can be written there`,
				);
			}
			fs.mkdirSync(path.dirname(output.path), { recursive: true });
			pending.push({ output, staged: stageFile(output.path, output.content), previous });
		}
	} catch (error) {
		for (const { staged } of pending) discardStaged(staged);
		throw error;
	}
	/** @type {string[]} */
	const written = [];
	/** @type {string[]} */
	const createdScaffolds = [];
	pending.forEach(({ output, staged }, index) => {
		try {
			commitStaged(staged);
		} catch (error) {
			for (const rest of pending.slice(index + 1)) discardStaged(rest.staged);
			throw restorePrevious(pending.slice(0, index + 1), error);
		}
		(output.scaffold ? createdScaffolds : written).push(output.path);
	});
	return { written, createdScaffolds };
}

/**
 * @param {{ staged: StagedFile, previous: string | undefined }[]} committed
 * @param {unknown} cause
 * @returns {unknown} the error to throw: the cause, or an aggregate when a restore failed too
 */
function restorePrevious(committed, cause) {
	const failures = [];
	for (const { staged, previous } of committed.reverse()) {
		try {
			if (previous === undefined) fs.rmSync(staged.target, { force: true });
			else commitStaged(stageFile(staged.target, previous));
		} catch (failure) {
			failures.push(failure);
		}
	}
	return failures.length === 0
		? cause
		: new AggregateError(
				[cause, ...failures],
				'publishing client outputs failed and the previous generation could not be fully restored; regenerate to repair it',
			);
}

/**
 * Generated sources a renamed Swift module or Kotlin package left behind: reported, never deleted.
 * @param {string} directory a package directory
 * @param {ClientOutput[]} outputs
 * @returns {string[]}
 */
export function findStaleGeneratedFiles(directory, outputs) {
	const current = new Set(outputs.map((output) => output.path));
	/** @type {string[]} */
	const stale = [];
	/**
	 * @param {string} folder
	 * @param {number} depth
	 */
	const walk = (folder, depth) => {
		if (depth > 16) return;
		/** @type {fs.Dirent[]} */
		let entries;
		try {
			entries = fs.readdirSync(folder, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const entryPath = path.join(folder, entry.name);
			if (entry.isDirectory()) {
				const skipped =
					entry.name.startsWith('.') || (depth === 0 && ROOT_BUILD_DIRECTORIES.has(entry.name));
				if (!skipped) walk(entryPath, depth + 1);
			} else if (
				(entry.isFile() || (entry.isSymbolicLink() && isFile(entryPath))) &&
				/\.(swift|kt)$/.test(entry.name) &&
				!current.has(entryPath) &&
				isGenerated(entryPath)
			) {
				stale.push(entryPath);
			}
		}
	};
	walk(directory, 0);
	return stale.sort();
}

/**
 * @param {string} filePath from `findStaleGeneratedFiles`
 * @param {ClientOutputOptions} options
 * @param {string} [shown] the path to put in the message
 * @returns {string}
 */
export function staleFileMessage(filePath, options, shown = filePath) {
	const { baseDirectory = '', swift, swiftModule = 'HarperModels', swiftRuntime } = options;
	const shadowsRuntime =
		swift &&
		swiftRuntime != null &&
		filePath === path.resolve(baseDirectory, swift, 'Sources', swiftModule, 'HarperRuntime.swift');
	return shadowsRuntime
		? `${shown} is no longer generated; delete it, or the models use its types instead of ${swiftRuntime}'s`
		: `${shown} was generated for a different module or package and is no longer updated`;
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
function isFile(filePath) {
	try {
		return fs.statSync(filePath).isFile();
	} catch {
		return false;
	}
}

/**
 * @param {string} filePath
 * @returns {boolean} false for a file that cannot be read
 */
function isGenerated(filePath) {
	/** @type {number} */
	let handle;
	try {
		handle = fs.openSync(filePath, 'r');
	} catch {
		return false;
	}
	try {
		const buffer = Buffer.alloc(GENERATED_MARKER.length);
		const bytesRead = fs.readSync(handle, buffer, 0, buffer.length, 0);
		return buffer.toString('utf8', 0, bytesRead) === GENERATED_MARKER;
	} catch {
		return false;
	} finally {
		fs.closeSync(handle);
	}
}
