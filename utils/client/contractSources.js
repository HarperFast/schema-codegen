/** @import { ContractManifest } from './contractManifest.js' */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertContractManifest, hashContractManifest, MANIFEST_FILE } from './contractManifest.js';

const FETCH_TIMEOUT_MS = 30_000;

/**
 * A build that ships a contract.
 * @typedef {Object} ContractBuild
 * @property {string | null} app
 * @property {string | null} platform
 * @property {string | null} build
 * @property {string | null} publishedAt
 */

/**
 * A contract in a registry's read format, or one read from a manifest file. Builds that select the
 * same fields share a contract, since the manifest hash covers only the selection.
 * @typedef {Object} RegisteredContract
 * @property {string} hash the manifest hash
 * @property {ContractManifest} manifest
 * @property {ContractBuild[]} builds
 * @property {number | null} liveDevices null when the source does not count devices
 * @property {string | null} lastSeen
 * @property {string} status `retired` once no live client uses it; anything else is live
 * @property {string | null} reasonCode a stable code for why it was retired
 * @property {string | null} reason the English text for it
 */

/**
 * @typedef {Object} ContractSource
 * @property {RegisteredContract[]} contracts
 * @property {string[]} warnings
 */

/**
 * Loads contracts from a directory of manifests, a manifest or registry JSON file, a `file:` URL,
 * or an `http(s):` URL that answers with the registry's read format. A manifest read from a file
 * counts as live, with no device count; builds whose manifests share a hash share a contract.
 * @param {string} source
 * @param {{ cwd: string, fetch?: typeof globalThis.fetch, authorization?: string }} options
 *   `authorization` is sent as the `Authorization` header of an `http(s):` request
 * @returns {Promise<ContractSource>}
 */
export async function loadContracts(source, { cwd, fetch = globalThis.fetch, authorization }) {
	if (/^https?:\/\//i.test(source)) {
		return parseContractRegistry(await fetchJSON(source, fetch, authorization), source);
	}
	let location;
	if (/^file:/i.test(source)) {
		location = fileURLToPath(source);
	} else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
		throw new Error(
			`cannot read contracts from ${source}: expected a directory, a file, or an http(s) or file URL`,
		);
	} else {
		location = path.resolve(cwd, source);
	}
	let stat;
	try {
		stat = fs.statSync(location);
	} catch (error) {
		throw new Error(
			`cannot read contracts from ${location}: ${/** @type {Error} */ (error).message}`,
			{
				cause: error,
			},
		);
	}
	if (stat.isDirectory()) return contractsFromManifests(readManifestDirectory(location));
	const value = readJSON(location);
	if (Array.isArray(value)) return parseContractRegistry(value, location);
	assertContractManifest(value, location);
	return contractsFromManifests([{ manifest: value, origin: location }]);
}

/**
 * Reads a contract manifest file, or the one at the root of a generated package directory.
 * @param {string} location
 * @returns {{ manifest: ContractManifest, origin: string }}
 */
export function readContractManifest(location) {
	const file =
		fs.existsSync(location) && fs.statSync(location).isDirectory()
			? path.join(location, MANIFEST_FILE)
			: location;
	const manifest = readJSON(file);
	assertContractManifest(manifest, file);
	return { manifest, origin: file };
}

/**
 * Validates a registry's read format: an array of
 * `{ hash, manifest, builds: [{ app, platform, build, publishedAt }], liveDevices, lastSeen, status, reasonCode, reason }`.
 * @param {unknown} value
 * @param {string} origin where it was read from, for messages
 * @returns {ContractSource}
 */
export function parseContractRegistry(value, origin) {
	if (!Array.isArray(value)) {
		throw new Error(`contract registry ${origin} must be a JSON array of contracts`);
	}
	/** @type {string[]} */
	const warnings = [];
	/** @type {Map<string, RegisteredContract>} */
	const contracts = new Map();
	value.forEach((entry, index) => {
		const where = `${origin} [${index}]`;
		if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
			throw new Error(`contract registry entry ${where} must be an object`);
		}
		if (typeof entry.hash !== 'string' || entry.hash === '') {
			throw new Error(`contract registry entry ${where} has no hash`);
		}
		if (contracts.has(entry.hash)) {
			throw new Error(`contract registry ${origin} lists ${entry.hash} twice`);
		}
		assertContractManifest(entry.manifest, where);
		if (entry.manifest.hash !== entry.hash) {
			warnings.push(
				`contract registry entry ${entry.hash} carries the manifest of ${entry.manifest.hash}; checking that selection`,
			);
		} else if (hashContractManifest(entry.manifest) !== entry.hash) {
			warnings.push(
				`contract registry entry ${entry.hash} carries a manifest whose contents do not match its hash; checking that selection`,
			);
		}
		if (entry.builds !== undefined && !Array.isArray(entry.builds)) {
			throw new Error(`contract registry entry ${where} has builds that are not an array`);
		}
		if (
			entry.liveDevices !== undefined &&
			entry.liveDevices !== null &&
			!(Number.isInteger(entry.liveDevices) && entry.liveDevices >= 0)
		) {
			throw new Error(`contract registry entry ${where} has a liveDevices that is not a count`);
		}
		contracts.set(entry.hash, {
			hash: entry.hash,
			manifest: entry.manifest,
			builds: (entry.builds ?? []).map((/** @type {any} */ build) => ({
				app: textOrNull(build?.app),
				platform: textOrNull(build?.platform),
				build: textOrNull(build?.build),
				publishedAt: textOrNull(build?.publishedAt),
			})),
			liveDevices: entry.liveDevices ?? null,
			lastSeen: textOrNull(entry.lastSeen),
			status: textOrNull(entry.status) ?? 'live',
			reasonCode: textOrNull(entry.reasonCode),
			reason: textOrNull(entry.reason),
		});
	});
	return { contracts: [...contracts.values()], warnings };
}

/**
 * Contracts from manifest files: each counts as live, with no device count, and manifests that
 * share a hash (the same selection shipped by several builds or platforms) share a contract.
 * @param {{ manifest: ContractManifest, origin: string }[]} manifests
 * @returns {ContractSource}
 */
export function contractsFromManifests(manifests) {
	/** @type {string[]} */
	const warnings = [];
	/** @type {Map<string, RegisteredContract>} */
	const contracts = new Map();
	for (const { manifest, origin } of manifests) {
		if (hashContractManifest(manifest) !== manifest.hash) {
			warnings.push(
				`${origin}: the manifest's contents do not match its hash ${manifest.hash}; checking that selection`,
			);
		}
		let contract = contracts.get(manifest.hash);
		if (!contract) {
			contract = {
				hash: manifest.hash,
				manifest,
				builds: [],
				liveDevices: null,
				lastSeen: null,
				status: 'live',
				reasonCode: null,
				reason: null,
			};
			contracts.set(manifest.hash, contract);
		}
		const build = {
			app: manifest.app ?? null,
			platform: manifest.platform ?? null,
			build: manifest.build ?? null,
			publishedAt: null,
		};
		const known = contract.builds.some(
			(other) =>
				other.app === build.app && other.platform === build.platform && other.build === build.build,
		);
		if (!known) contract.builds.push(build);
	}
	return { contracts: [...contracts.values()], warnings };
}

/**
 * Every contract manifest under a directory: JSON files that parse as one, in path order. Other
 * JSON files, `node_modules` and dot-directories are skipped.
 * @param {string} directory
 * @returns {{ manifest: ContractManifest, origin: string }[]}
 */
function readManifestDirectory(directory) {
	/** @type {{ manifest: ContractManifest, origin: string }[]} */
	const found = [];
	/** @param {string} current */
	const walk = (current) => {
		const entries = fs
			.readdirSync(current, { withFileTypes: true })
			.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			const location = path.join(current, entry.name);
			if (entry.isDirectory()) {
				if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) walk(location);
				continue;
			}
			if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.json') continue;
			let value;
			try {
				value = JSON.parse(fs.readFileSync(location, 'utf8'));
			} catch {
				continue;
			}
			if (!looksLikeManifest(value)) continue;
			assertContractManifest(value, location);
			found.push({ manifest: value, origin: location });
		}
	};
	walk(directory);
	if (found.length === 0) {
		throw new Error(`no contract manifests (${MANIFEST_FILE}) found under ${directory}`);
	}
	return found;
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function looksLikeManifest(value) {
	return (
		value !== null &&
		typeof value === 'object' &&
		!Array.isArray(value) &&
		'manifestVersion' in value &&
		'tables' in value
	);
}

/**
 * @param {string} url
 * @param {typeof globalThis.fetch} fetch
 * @param {string | undefined} authorization
 * @returns {Promise<unknown>}
 */
async function fetchJSON(url, fetch, authorization) {
	let response;
	try {
		response = await fetch(url, {
			headers: { accept: 'application/json', ...(authorization ? { authorization } : {}) },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
	} catch (error) {
		throw new Error(`cannot fetch contracts from ${url}: ${/** @type {Error} */ (error).message}`, {
			cause: error,
		});
	}
	if (!response.ok) {
		throw new Error(
			`cannot fetch contracts from ${url}: HTTP ${response.status} ${response.statusText}`,
		);
	}
	try {
		return await response.json();
	} catch (error) {
		throw new Error(`contracts from ${url} are not JSON: ${/** @type {Error} */ (error).message}`, {
			cause: error,
		});
	}
}

/**
 * @param {string} file
 * @returns {any}
 */
function readJSON(file) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch (error) {
		throw new Error(`cannot read ${file}: ${/** @type {Error} */ (error).message}`, {
			cause: error,
		});
	}
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function textOrNull(value) {
	return typeof value === 'string' ? value : null;
}
