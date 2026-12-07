/** @import { ContractManifest } from './contractManifest.js' */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertContractManifest, hashContractManifest, MANIFEST_FILE } from './contractManifest.js';

const FETCH_TIMEOUT_MS = 30_000;
const KNOWN_STATUSES = new Set(['active', 'retired']);
const LOOPBACK_HOSTS = new Set(['localhost', '[::1]']);
const INVALID_URL = '<invalid URL>';
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
/** Config files that allow comments, so they need not parse as JSON. */
const JSONC_CONFIG = /^(?:tsconfig|jsconfig)(?:\..+)?\.json$/i;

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
 * @property {string} status `active` or `retired`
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
 * @param {string} input
 * @param {{ cwd: string, fetch?: typeof globalThis.fetch, authorization?: string }} options
 *   `authorization` is sent as the `Authorization` header of an `http(s):` request
 * @returns {Promise<ContractSource>}
 */
export async function loadContracts(input, { cwd, fetch = globalThis.fetch, authorization }) {
	const source = input.trim();
	if (/^https?:/i.test(source)) {
		const label = redactURL(source);
		if (label === INVALID_URL) throw new Error('cannot fetch contracts from an invalid URL');
		if (authorization && !sendsCredentialsSafely(source)) {
			throw new Error(
				`refusing to send credentials to ${label} over plain HTTP: use https, or a loopback address`,
			);
		}
		return parseContractRegistry(await fetchJSON(source, label, fetch, authorization), label);
	}
	let location;
	if (/^file:/i.test(source)) {
		location = fileURLToPath(source);
	} else if (/^[a-z][a-z0-9+.-]+:/i.test(source)) {
		throw new Error(
			`cannot read contracts from ${redactURL(source)}: expected a directory, a file, or an http(s) or file URL`,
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
	if (value.length === 0) {
		throw new Error(
			`contract registry ${origin} lists no contracts; a registry that every change would pass is more likely misconfigured than empty`,
		);
	}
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
		if (entry.manifest.hash !== entry.hash || hashContractManifest(entry.manifest) !== entry.hash) {
			throw new Error(
				`contract registry entry ${where} carries a manifest that does not hash to ${entry.hash}, so its builds' selection is unknown`,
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
		if (
			entry.lastSeen !== undefined &&
			entry.lastSeen !== null &&
			(typeof entry.lastSeen !== 'string' ||
				!ISO_DATE_TIME.test(entry.lastSeen) ||
				Number.isNaN(Date.parse(entry.lastSeen)))
		) {
			throw new Error(`contract registry entry ${where} has a lastSeen that is not a timestamp`);
		}
		if (entry.status !== undefined && entry.status !== null && typeof entry.status !== 'string') {
			throw new Error(`contract registry entry ${where} has a status that is not text`);
		}
		const status = textOrNull(entry.status) ?? 'active';
		if (!KNOWN_STATUSES.has(status)) {
			warnings.push(
				`contract registry entry ${entry.hash} has the unknown status "${status}"; checking it as live`,
			);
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
			status,
			reasonCode: textOrNull(entry.reasonCode),
			reason: textOrNull(entry.reason),
		});
	});
	return { contracts: [...contracts.values()], warnings };
}

/**
 * Contracts from manifest files: each counts as live, with no device count, and manifests with the
 * same contents (the same selection shipped by several builds or platforms) share a contract. They
 * are grouped by the hash of their contents, so an edited manifest that kept another selection's
 * hash is still checked on its own.
 * @param {{ manifest: ContractManifest, origin: string }[]} manifests
 * @returns {ContractSource}
 */
export function contractsFromManifests(manifests) {
	/** @type {string[]} */
	const warnings = [];
	/** @type {Map<string, RegisteredContract>} */
	const contracts = new Map();
	for (const { manifest, origin } of manifests) {
		const hash = hashContractManifest(manifest);
		if (hash !== manifest.hash) {
			warnings.push(
				`${origin}: the manifest's contents hash to ${hash}, not ${manifest.hash}; checking its contents`,
			);
		}
		let contract = contracts.get(hash);
		if (!contract) {
			contract = {
				hash,
				manifest,
				builds: [],
				liveDevices: null,
				lastSeen: null,
				status: 'active',
				reasonCode: null,
				reason: null,
			};
			contracts.set(hash, contract);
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
 * Every contract manifest under a directory, in path order, following symbolic links. Every `.json`
 * file must parse, since a corrupt one could be a live build's manifest. A file named
 * `harper-contract-manifest.json` must be a valid manifest; another is read as one only when it has
 * a `manifestVersion` and `tables`. `node_modules`, dot-files, dot-directories and
 * `tsconfig`/`jsconfig` files (`JSONC_CONFIG`) are skipped.
 * @param {string} directory
 * @returns {{ manifest: ContractManifest, origin: string }[]}
 */
function readManifestDirectory(directory) {
	/** @type {{ manifest: ContractManifest, origin: string }[]} */
	const found = [];
	const visited = new Set();
	/** @param {string} current */
	const walk = (current) => {
		const real = fs.realpathSync(current);
		if (visited.has(real)) return;
		visited.add(real);
		const names = fs.readdirSync(current).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		for (const name of names) {
			const location = path.join(current, name);
			const stat = fs.statSync(location, { throwIfNoEntry: false });
			if (name === 'node_modules' || name.startsWith('.')) continue;
			if (!stat) throw new Error(`cannot read ${location}: its link target is missing`);
			if (name === MANIFEST_FILE && !stat.isFile()) throw new Error(`${location} is not a file`);
			if (stat.isDirectory()) {
				walk(location);
				continue;
			}
			if (!stat.isFile() || path.extname(name).toLowerCase() !== '.json') continue;
			if (JSONC_CONFIG.test(name)) continue;
			if (name === MANIFEST_FILE) {
				const manifest = readJSON(location);
				assertContractManifest(manifest, location);
				found.push({ manifest, origin: location });
				continue;
			}
			const value = readJSON(location);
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
 * @param {string} label the URL without credentials, query or fragment, for messages
 * @param {typeof globalThis.fetch} fetch
 * @param {string | undefined} authorization
 * @returns {Promise<unknown>}
 */
async function fetchJSON(url, label, fetch, authorization) {
	let response;
	try {
		response = await fetch(url, {
			headers: { accept: 'application/json', ...(authorization ? { authorization } : {}) },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
	} catch (error) {
		const reason = /** @type {Error} */ (error).name === 'TimeoutError' ? 'timed out' : 'failed';
		throw new Error(`cannot fetch contracts from ${label}: the request ${reason}`, {
			cause: error,
		});
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		throw new Error(`cannot fetch contracts from ${label}: HTTP ${response.status}`);
	}
	let text;
	try {
		text = await response.text();
	} catch (error) {
		const reason = /** @type {Error} */ (error).name === 'TimeoutError' ? 'timed out' : 'failed';
		throw new Error(`cannot fetch contracts from ${label}: reading the response ${reason}`, {
			cause: error,
		});
	}
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new Error(`contracts from ${label} are not JSON`, { cause: error });
	}
}

/**
 * Whether a request may carry credentials: over https, or to this machine.
 * @param {string} url
 * @returns {boolean}
 */
function sendsCredentialsSafely(url) {
	const { protocol, hostname } = new URL(url);
	return (
		protocol === 'https:' || LOOPBACK_HOSTS.has(hostname) || /^127(\.\d{1,3}){3}$/.test(hostname)
	);
}

/**
 * A URL as it may appear in a CI log: without user info, query or fragment, which can hold
 * credentials.
 * @param {string} url
 * @returns {string}
 */
function redactURL(url) {
	try {
		const parsed = new URL(url);
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	} catch {
		return INVALID_URL;
	}
}

/**
 * @param {string} file
 * @returns {any}
 */
function readJSON(file) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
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
