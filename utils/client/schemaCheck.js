/** @import { IRObjectType, IRTable, IRType, SchemaIR } from './irTypes.js' */
/** @import { BreakAxis, SchemaChange } from './diffSchemaIR.js' */
/** @import { ContractBuild, RegisteredContract } from './contractSources.js' */
import { diffSchemaIR } from './diffSchemaIR.js';

const IDENTIFIER_TOKEN = /[A-Za-z_$][A-Za-z0-9_$]*/g;
const STRING_LITERAL = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;

/** Changes that summarize other changes, which are classified on their own. */
const DERIVED_KINDS = new Set(['embeddedTableChanged', 'contractChanged']);
/** What turning an attribute into a computed one reports; a shim folds them into one change. */
const SHIM_KINDS = new Set(['attributeBecameReadOnly', 'computedChanged', 'serverManagedChanged']);
/**
 * Changes that break every client writing the table, whether or not it selects the attribute: a
 * client that does not select a new required attribute cannot send it either.
 */
const TABLE_WRITE_KINDS = new Set([
	'attributeAdded',
	'relationAdded',
	'attributeBecameRequired',
	'sealedChanged',
	'replacementChanged',
]);
/** A selected table or field that disappears breaks the client that selects it, optional or not. */
const REMOVAL_KINDS = new Set(['tableRemoved', 'attributeRemoved', 'nestedAttributeRemoved']);

/**
 * @typedef {'safe' | 'shim' | 'breaking'} CheckStatus `shim`: safe because the old field stays,
 *   `@deprecated` and `@computed(from:)` over its replacement
 *
 * @typedef {Object} ContractVerdict
 * @property {string} hash the contract's manifest hash
 * @property {'shim' | 'breaking'} status
 * @property {BreakAxis[]} breaks what the change breaks for this contract
 * @property {string} reason
 * @property {number | null} liveDevices
 * @property {ContractBuild[]} builds
 *
 * @typedef {SchemaChange & {
 *   replaces?: string[],
 *   status: CheckStatus,
 *   contracts: ContractVerdict[],
 *   liveDevices: number | null,
 *   builds: ContractBuild[],
 * }} CheckedChange `contracts` holds the live contracts the change breaks or that rely on a shim;
 *   `liveDevices` and `builds` total those at the change's status. `liveDevices` is null when the
 *   source does not count devices.
 *
 * @typedef {Object} CheckedContract
 * @property {string} hash
 * @property {boolean} live
 * @property {string} status
 * @property {number | null} liveDevices
 * @property {ContractBuild[]} builds
 *
 * @typedef {Object} SchemaCheck
 * @property {CheckStatus} status the worst status of any change
 * @property {string} fromHash
 * @property {string} toHash
 * @property {CheckedContract[]} contracts every contract considered, live or retired
 * @property {CheckedChange[]} changes
 */

/**
 * @typedef {Object} ContractView
 * @property {RegisteredContract} contract
 * @property {Map<string, { read: Set<string>, write: Set<string> }>} tables
 * @property {Set<string>} readTypes nested types the contract reads (selected whole)
 * @property {Set<string>} writtenTypes nested types inside fields the contract can write
 */

/**
 * Classifies a schema change against the live contracts: `diffSchemaIR` from `from` to `to`, with
 * each change judged against what each contract selects.
 *
 * - **safe**: it touches nothing a live contract selects, or touches it compatibly.
 * - **shim**: a selected field is kept, `@deprecated` and `@computed(from:)` over its replacement
 *   (a rename or a retype), so the contracts that read it keep working.
 * - **breaking**: a live contract selects what it removes or breaks. Removing a selected field is
 *   breaking even when the field is optional, since the clients that select it lose its data. A
 *   shimmed field a contract can write is breaking for writes, because a computed attribute
 *   rejects them.
 *
 * A contract is not live, and is not checked, when its status is `retired`, or when devices have
 * used it but none is counted now (`liveDevices` 0 with a `lastSeen`).
 * @param {SchemaIR} from the current schema
 * @param {SchemaIR} to the proposed schema
 * @param {RegisteredContract[]} contracts
 * @returns {SchemaCheck}
 */
export function checkSchemaAgainstContracts(from, to, contracts) {
	const diff = diffSchemaIR(from, to);
	const views = contracts.filter(isLive).map(viewOf);
	const fromTables = new Map(from.tables.map((table) => [tableKey(table), table]));
	const fromTypes = new Map(from.types.map((type) => [type.name, type]));

	const changes = foldShims(diff.changes, from, to).map((change) => {
		const owner =
			change.path !== undefined && change.path !== change.attribute
				? ownerTypeOf(change, fromTables, fromTypes)
				: null;
		/** @type {ContractVerdict[]} */
		const verdicts = [];
		for (const view of views) {
			const verdict = classify(change, view, owner);
			if (!verdict) continue;
			verdicts.push({
				hash: view.contract.hash,
				...verdict,
				liveDevices: view.contract.liveDevices,
				builds: view.contract.builds,
			});
		}
		/** @type {CheckStatus} */
		const status = verdicts.some((verdict) => verdict.status === 'breaking')
			? 'breaking'
			: verdicts.length > 0
				? 'shim'
				: 'safe';
		const affected = verdicts.filter((verdict) => verdict.status === status);
		return {
			...change,
			status,
			contracts: verdicts,
			liveDevices: sumDevices(affected),
			builds: affected.flatMap((verdict) => verdict.builds),
		};
	});

	return {
		status: changes.some((change) => change.status === 'breaking')
			? 'breaking'
			: changes.some((change) => change.status === 'shim')
				? 'shim'
				: 'safe',
		fromHash: diff.fromHash,
		toHash: diff.toHash,
		contracts: contracts.map((contract) => ({
			hash: contract.hash,
			live: isLive(contract),
			status: contract.status,
			liveDevices: contract.liveDevices,
			builds: contract.builds,
		})),
		changes,
	};
}

/**
 * @param {SchemaChange} change
 * @param {ContractView} view
 * @param {string | null} owner the nested type a change inside one belongs to
 * @returns {Omit<ContractVerdict, 'hash' | 'liveDevices' | 'builds'> | null} null when safe
 */
function classify(change, view, owner) {
	const table = view.tables.get(tableKey({ database: change.database, name: change.table }));
	if (!table || change.kind === 'tableAdded') return null;
	const attribute = change.attribute;
	if (change.kind === 'tableRemoved') {
		return { status: 'breaking', breaks: change.breaks, reason: 'it selects this table' };
	}
	if (change.kind === 'attributeShimmed' && attribute !== undefined) {
		if (!table.read.has(attribute)) return null;
		if (table.write.has(attribute)) {
			return {
				status: 'breaking',
				breaks: ['write'],
				reason: `it can write ${attribute}, and a computed attribute rejects writes; the shim serves only reads`,
			};
		}
		return { status: 'shim', breaks: [], reason: `it reads ${attribute}, which the shim serves` };
	}
	if (TABLE_WRITE_KINDS.has(change.kind)) {
		return change.breaks.includes('write') && table.write.size > 0
			? { status: 'breaking', breaks: ['write'], reason: 'it writes this table' }
			: null;
	}

	let reads;
	let writes;
	let subject;
	if (owner !== null) {
		reads = view.readTypes.has(owner);
		writes = view.writtenTypes.has(owner);
		subject = owner;
	} else if (attribute !== undefined) {
		reads = table.read.has(attribute);
		writes = table.write.has(attribute);
		subject = attribute;
	} else {
		reads = true;
		writes = table.write.size > 0;
		subject = 'this table';
	}
	const relevant = change.breaks.filter((axis) => (axis === 'write' ? writes : reads));
	if (REMOVAL_KINDS.has(change.kind) && reads) {
		return {
			status: 'breaking',
			breaks: [...new Set(/** @type {BreakAxis[]} */ (['read', ...relevant]))],
			reason:
				owner === null ? 'it selects this field' : `it reads ${owner}, which it selects whole`,
		};
	}
	if (relevant.length === 0) return null;
	const uses = [
		...(relevant.some((axis) => axis !== 'write') ? ['reads'] : []),
		...(relevant.includes('write') ? ['can write'] : []),
	];
	return { status: 'breaking', breaks: relevant, reason: `it ${uses.join(' and ')} ${subject}` };
}

/**
 * Folds what diffSchemaIR reports for an attribute that became `@deprecated` and
 * `@computed(from:)` (it became read-only, gained a computed expression) into one
 * `attributeShimmed` change, naming the attributes added beside it that its expression reads.
 * Summary changes (`embeddedTableChanged`, `contractChanged`) are dropped: the changes they
 * summarize are classified on their own tables.
 * @param {SchemaChange[]} changes
 * @param {SchemaIR} from
 * @param {SchemaIR} to
 * @returns {(SchemaChange & { replaces?: string[] })[]}
 */
function foldShims(changes, from, to) {
	const fromTables = new Map(from.tables.map((table) => [tableKey(table), table]));
	const toTables = new Map(to.tables.map((table) => [tableKey(table), table]));
	/** @type {Set<string>} */
	const folded = new Set();
	/** @type {(SchemaChange & { replaces?: string[] })[]} */
	const result = [];
	for (const change of changes) {
		if (DERIVED_KINDS.has(change.kind)) continue;
		if (
			change.attribute === undefined ||
			change.path !== undefined ||
			!SHIM_KINDS.has(change.kind)
		) {
			result.push(change);
			continue;
		}
		const key = tableKey({ database: change.database, name: change.table });
		const before = fromTables.get(key);
		const after = toTables.get(key);
		const previous = before?.attributes.find((attribute) => attribute.name === change.attribute);
		const current = after?.attributes.find((attribute) => attribute.name === change.attribute);
		const expression = current?.computed?.from;
		if (
			!before ||
			!after ||
			!previous ||
			!current?.deprecated ||
			!expression ||
			previous.computed
		) {
			result.push(change);
			continue;
		}
		const id = `${key}\u0000${change.attribute}`;
		if (folded.has(id)) continue;
		folded.add(id);
		const existing = new Set(before.attributes.map((attribute) => attribute.name));
		const mentioned = mentionedNames(expression);
		const replaces = after.attributes
			.map((attribute) => attribute.name)
			.filter((name) => !existing.has(name) && mentioned.has(name));
		const name = `${change.database}.${change.table}.${change.attribute}`;
		result.push({
			kind: 'attributeShimmed',
			database: change.database,
			table: change.table,
			attribute: change.attribute,
			breaks: ['write'],
			replaces,
			message: `${name} is now @deprecated and @computed(from: ${JSON.stringify(expression)})${
				replaces.length > 0 ? `, serving reads in place of ${replaces.join(', ')}` : ''
			}`,
		});
	}
	return result;
}

/**
 * The names a computed expression mentions, plainly or as string literals.
 * @param {string} expression
 * @returns {Set<string>}
 */
function mentionedNames(expression) {
	return new Set([
		...[...expression.matchAll(IDENTIFIER_TOKEN)].map((match) => match[0]),
		...[...expression.matchAll(STRING_LITERAL)].map((match) => match[2]),
	]);
}

/**
 * The nested type that holds what a change inside a nested type changed, found by walking its path
 * (`address.city`, `lines[].sku`) through the old schema. diffSchemaIR reports a nested type's
 * change once per table, at the first path that reaches it, so a contract is judged by the type,
 * which it selects whole, rather than by that path.
 * @param {SchemaChange} change
 * @param {Map<string, IRTable>} tables
 * @param {Map<string, IRObjectType>} types
 * @returns {string | null} null when the change is on the table's own attribute
 */
function ownerTypeOf(change, tables, types) {
	const table = tables.get(tableKey({ database: change.database, name: change.table }));
	const attribute = table?.attributes.find((candidate) => candidate.name === change.attribute);
	if (!attribute || change.path === undefined || change.attribute === undefined) return null;
	let rest = change.path.slice(change.attribute.length);
	/** @type {IRType | undefined} */
	let type = attribute.type;
	/** @type {string | null} */
	let owner = null;
	while (rest !== '' && type) {
		if (rest.startsWith('[]')) {
			if (type.kind !== 'array') break;
			type = type.element;
			rest = rest.slice(2);
			continue;
		}
		if (!rest.startsWith('.') || type.kind !== 'object') break;
		owner = type.type;
		const remaining = rest;
		/** @type {import('./irTypes.js').IRNestedAttribute | undefined} */
		const next = (types.get(type.type)?.attributes ?? [])
			.filter((candidate) => {
				const end = candidate.name.length + 1;
				return (
					remaining.startsWith(`.${candidate.name}`) &&
					(remaining.length === end || remaining[end] === '.' || remaining[end] === '[')
				);
			})
			.sort((a, b) => b.name.length - a.name.length)[0];
		if (!next) break;
		type = next.type;
		rest = rest.slice(next.name.length + 1);
	}
	return owner;
}

/**
 * @param {RegisteredContract} contract
 * @returns {ContractView}
 */
function viewOf(contract) {
	const { manifest } = contract;
	const typesByName = new Map(manifest.types.map((type) => [type.name, type]));
	/** @type {ContractView['tables']} */
	const tables = new Map();
	const writtenTypes = new Set();
	/** @param {IRType} type */
	const reach = (type) => {
		if (type.kind === 'array') reach(type.element);
		else if (type.kind === 'object' && !writtenTypes.has(type.type)) {
			writtenTypes.add(type.type);
			for (const attribute of typesByName.get(type.type)?.attributes ?? []) reach(attribute.type);
		}
	};
	for (const table of manifest.tables) {
		const write = new Set(table.write);
		tables.set(tableKey(table), { read: new Set(table.read.map((field) => field.name)), write });
		for (const field of table.read) if (write.has(field.name)) reach(field.type);
	}
	return {
		contract,
		tables,
		readTypes: new Set(manifest.types.map((type) => type.name)),
		writtenTypes,
	};
}

/**
 * @param {RegisteredContract} contract
 * @returns {boolean}
 */
function isLive(contract) {
	if (contract.status === 'retired') return false;
	// A registry counts the devices seen within its support window. A contract no device has sent
	// yet stays live: it is published before its build ships.
	return !(contract.liveDevices === 0 && contract.lastSeen !== null);
}

/**
 * @param {{ liveDevices: number | null }[]} verdicts
 * @returns {number | null}
 */
function sumDevices(verdicts) {
	let total = 0;
	for (const { liveDevices } of verdicts) {
		if (liveDevices === null) return null;
		total += liveDevices;
	}
	return total;
}

/**
 * @param {{ database: string, name: string }} table
 * @returns {string}
 */
function tableKey(table) {
	return `${table.database}\u0000${table.name}`;
}
