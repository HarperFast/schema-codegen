/** @import { IRObjectType, IRTable, IRType, SchemaIR } from './irTypes.js' */
/** @import { BreakAxis, SchemaChange } from './diffSchemaIR.js' */
/** @import { ContractBuild, RegisteredContract } from './contractSources.js' */
/** @import { ManifestField } from './contractManifest.js' */
import { diffSchemaIR } from './diffSchemaIR.js';

const IDENTIFIER_TOKEN = /[A-Za-z_$][A-Za-z0-9_$]*/g;
const STRING_LITERAL = /(['"`])(?:\\.|(?!\1)[^\\])*\1/g;
const BRACKETED_LITERAL = /\[\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*\]/g;

/** Their changes are reported on the tables they summarize. */
const DERIVED_KINDS = new Set(['embeddedTableChanged', 'contractChanged']);
const SHIM_KINDS = new Set(['attributeBecameReadOnly', 'computedChanged', 'serverManagedChanged']);
/** A client that does not select a new required attribute cannot send it either. */
const TABLE_WRITE_KINDS = new Set([
	'attributeAdded',
	'relationAdded',
	'attributeBecameRequired',
	'sealedChanged',
	'replacementChanged',
]);
const REMOVAL_KINDS = new Set(['tableRemoved', 'attributeRemoved', 'nestedAttributeRemoved']);
const NULLABLE_KINDS = new Set(['attributeBecameNullable', 'nestedAttributeBecameNullable']);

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
 * @property {CheckedContract[]} contracts every contract considered, live or not
 * @property {CheckedChange[]} changes
 */

/**
 * Where a change lands. `member`: a member of a nested type, which concerns the contracts that
 * reach the type from the change's table (`added` when the old type lacks it). `rebound`: a table
 * attribute whose object type was replaced by another, which concerns only the attributes making
 * the same replacement.
 * @typedef {{ kind: 'table' }
 *   | { kind: 'attribute' }
 *   | { kind: 'member', type: string, member: string, added: boolean }
 *   | { kind: 'rebound', from: string, to: string }} Location
 *
 * @typedef {Object} TableView
 * @property {Map<string, ManifestField>} read
 * @property {Set<string>} write
 * @property {Set<string>} readTypes nested types its read fields reach
 * @property {Set<string>} writtenTypes nested types its writable fields reach
 *
 * @typedef {Object} ContractView
 * @property {RegisteredContract} contract
 * @property {Map<string, TableView>} tables
 * @property {Map<string, Map<string, ManifestField>>} types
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
	const schemas = {
		fromTables: new Map(from.tables.map((table) => [tableKey(table), table])),
		toTables: new Map(to.tables.map((table) => [tableKey(table), table])),
		fromTypes: new Map(from.types.map((type) => [type.name, type])),
		toTypes: new Map(to.types.map((type) => [type.name, type])),
	};

	const reported = [
		...foldShims(diff.changes, schemas),
		...unwritableChanges(diff.changes, schemas),
	];
	const changes = reported.map((change) => {
		const location = locate(change, schemas);
		/** @type {ContractVerdict[]} */
		const verdicts = [];
		for (const view of views) {
			const verdict = classify(change, location, view, schemas);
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
 * @typedef {Object} Schemas
 * @property {Map<string, IRTable>} fromTables
 * @property {Map<string, IRTable>} toTables
 * @property {Map<string, IRObjectType>} fromTypes
 * @property {Map<string, IRObjectType>} toTypes
 */

/**
 * @param {SchemaChange} change
 * @param {Location} location
 * @param {ContractView} view
 * @param {Schemas} schemas
 * @returns {Omit<ContractVerdict, 'hash' | 'liveDevices' | 'builds'> | null} null when safe
 */
function classify(change, location, view, schemas) {
	const key = tableKey({ database: change.database, name: change.table });
	const table = view.tables.get(key);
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

	let reads = false;
	let writes = false;
	let subject = 'this table';
	/** @type {ManifestField | undefined} */
	let shipped;
	switch (location.kind) {
		case 'table':
			reads = true;
			writes = table.write.size > 0;
			break;
		case 'attribute':
			if (attribute === undefined) break;
			shipped = table.read.get(attribute);
			reads = shipped !== undefined;
			writes = table.write.has(attribute);
			subject = attribute;
			break;
		case 'member':
			shipped = view.types.get(location.type)?.get(location.member);
			// A member the build was generated without is one it never reads or sends.
			if (!location.added && !shipped) return null;
			reads = table.readTypes.has(location.type);
			writes = table.writtenTypes.has(location.type);
			subject = location.type;
			break;
		case 'rebound': {
			const rebound = reboundAttributes(key, location, schemas);
			reads = [...table.read.keys()].some((name) => rebound.has(name));
			writes = [...table.write].some((name) => rebound.has(name));
			subject = [...rebound].filter((name) => table.read.has(name)).join(', ');
			break;
		}
	}
	let relevant = change.breaks.filter((axis) => (axis === 'write' ? writes : reads));
	if (NULLABLE_KINDS.has(change.kind) && shipped?.optional) {
		relevant = relevant.filter((axis) => axis !== 'read');
	}
	if (REMOVAL_KINDS.has(change.kind) && reads) {
		return {
			status: 'breaking',
			breaks: [...new Set(/** @type {BreakAxis[]} */ (['read', ...relevant]))],
			reason:
				location.kind === 'member'
					? `it reads ${location.type}, which it selects whole`
					: location.kind === 'rebound'
						? `it reads ${subject}`
						: 'it selects this field',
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
 * `@computed(from:)` into one `attributeShimmed` change, naming the attributes added beside it that
 * its expression reads, and drops the summary changes.
 * @param {SchemaChange[]} changes
 * @param {Schemas} schemas
 * @returns {(SchemaChange & { replaces?: string[] })[]}
 */
function foldShims(changes, { fromTables, toTables }) {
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
		const read = namesRead(expression);
		const replaces = after.attributes
			.map((attribute) => attribute.name)
			.filter((name) => !existing.has(name) && read.has(name));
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
 * Attributes that leave every write projection while staying stored and writable on the server,
 * such as a field whose nested type gains a Blob: diffSchemaIR has no change for them.
 * @param {SchemaChange[]} changes
 * @param {Schemas} schemas
 * @returns {SchemaChange[]}
 */
function unwritableChanges(changes, { fromTables, toTables }) {
	const reported = new Set(
		changes
			.filter((change) => change.path === undefined && change.attribute !== undefined)
			.filter((change) => ['attributeRemoved', 'attributeBecameReadOnly'].includes(change.kind))
			.map(
				(change) =>
					`${tableKey({ database: change.database, name: change.table })}\u0000${change.attribute}`,
			),
	);
	/** @type {SchemaChange[]} */
	const result = [];
	for (const [key, before] of fromTables) {
		const after = toTables.get(key);
		if (!after || after.hash === before.hash) continue;
		const writableBefore = writableNames(before);
		const writableAfter = writableNames(after);
		for (const attribute of after.attributes) {
			if (
				attribute.readOnly ||
				!writableBefore.has(attribute.name) ||
				writableAfter.has(attribute.name) ||
				reported.has(`${key}\u0000${attribute.name}`)
			) {
				continue;
			}
			result.push({
				kind: 'attributeBecameUnwritable',
				database: after.database,
				table: after.name,
				attribute: attribute.name,
				breaks: ['write'],
				message: `${after.database}.${after.name}.${attribute.name} can no longer be written by clients`,
			});
		}
	}
	return result;
}

/**
 * @param {IRTable} table
 * @returns {Set<string>}
 */
function writableNames(table) {
	const { insert, upsert, patch } = table.projections;
	return new Set([...insert, ...(upsert ?? []), ...patch].map((field) => field.name));
}

/**
 * The attribute names a computed expression reads: plain identifiers, and string literals used as
 * property keys (`this['first-name']`).
 * @param {string} expression
 * @returns {Set<string>}
 */
function namesRead(expression) {
	return new Set([
		...[...expression.replace(STRING_LITERAL, ' ').matchAll(IDENTIFIER_TOKEN)].map(
			(match) => match[0],
		),
		...[...expression.matchAll(BRACKETED_LITERAL)].map((match) => match[2]),
	]);
}

/**
 * Finds where a change lands by walking its path (`address.city`, `lines[].sku`) through the old
 * and new schemas together. diffSchemaIR reports a nested type's change once per table, at the
 * first path that reaches it, so a change inside a type is located by the type, which contracts
 * select whole, rather than by that path.
 * @param {SchemaChange} change
 * @param {Schemas} schemas
 * @returns {Location}
 */
function locate(change, { fromTables, toTables, fromTypes, toTypes }) {
	if (change.attribute === undefined) return { kind: 'table' };
	if (change.path === undefined || change.path === change.attribute) return { kind: 'attribute' };
	const key = tableKey({ database: change.database, name: change.table });
	const find = (/** @type {IRTable | undefined} */ table) =>
		table?.attributes.find((candidate) => candidate.name === change.attribute)?.type;
	let before = find(fromTables.get(key));
	let after = find(toTables.get(key));
	let rest = change.path.slice(change.attribute.length);
	/** @type {{ type: string, member: string } | null} */
	let holder = null;
	while (rest !== '' && before) {
		if (rest.startsWith('[]')) {
			if (before.kind !== 'array') break;
			before = before.element;
			after = after?.kind === 'array' ? after.element : undefined;
			rest = rest.slice(2);
			continue;
		}
		if (!rest.startsWith('.') || before.kind !== 'object') break;
		if (after?.kind === 'object' && after.type !== before.type) {
			return holder
				? { kind: 'member', ...holder, added: false }
				: { kind: 'rebound', from: before.type, to: after.type };
		}
		const type = before.type;
		const remaining = rest;
		const member = (fromTypes.get(type)?.attributes ?? [])
			.filter((candidate) => {
				const end = candidate.name.length + 1;
				return (
					remaining.startsWith(`.${candidate.name}`) &&
					(remaining.length === end || remaining[end] === '.' || remaining[end] === '[')
				);
			})
			.sort((a, b) => b.name.length - a.name.length)[0];
		if (!member) return { kind: 'member', type, member: rest.slice(1), added: true };
		holder = { type, member: member.name };
		before = member.type;
		after = toTypes.get(type)?.attributes.find((candidate) => candidate.name === member.name)?.type;
		rest = rest.slice(member.name.length + 1);
	}
	return holder ? { kind: 'member', ...holder, added: false } : { kind: 'attribute' };
}

/**
 * The attributes of a table whose object type (or list element type) the change replaced the same
 * way.
 * @param {string} key
 * @param {{ from: string, to: string }} rebinding
 * @param {Schemas} schemas
 * @returns {Set<string>}
 */
function reboundAttributes(key, rebinding, { fromTables, toTables }) {
	const after = new Map(
		(toTables.get(key)?.attributes ?? []).map((attribute) => [attribute.name, attribute.type]),
	);
	const names = new Set();
	for (const attribute of fromTables.get(key)?.attributes ?? []) {
		/** @type {IRType | undefined} */
		let before = attribute.type;
		let current = after.get(attribute.name);
		while (before?.kind === 'array' && current?.kind === 'array') {
			before = before.element;
			current = current.element;
		}
		if (
			before?.kind === 'object' &&
			current?.kind === 'object' &&
			before.type === rebinding.from &&
			current.type === rebinding.to
		) {
			names.add(attribute.name);
		}
	}
	return names;
}

/**
 * @param {RegisteredContract} contract
 * @returns {ContractView}
 */
function viewOf(contract) {
	const { manifest } = contract;
	const types = new Map(
		manifest.types.map((type) => [
			type.name,
			new Map(type.attributes.map((attribute) => [attribute.name, attribute])),
		]),
	);
	/**
	 * @param {IRType} type
	 * @param {Set<string>} reached
	 */
	const reach = (type, reached) => {
		if (type.kind === 'array') reach(type.element, reached);
		else if (type.kind === 'object' && !reached.has(type.type)) {
			reached.add(type.type);
			for (const attribute of types.get(type.type)?.values() ?? []) reach(attribute.type, reached);
		}
	};
	/** @type {Map<string, TableView>} */
	const tables = new Map();
	for (const table of manifest.tables) {
		const write = new Set(table.write);
		const readTypes = new Set();
		const writtenTypes = new Set();
		for (const field of table.read) {
			reach(field.type, readTypes);
			if (write.has(field.name)) reach(field.type, writtenTypes);
		}
		tables.set(tableKey(table), {
			read: new Map(table.read.map((field) => [field.name, field])),
			write,
			readTypes,
			writtenTypes,
		});
	}
	return { contract, tables, types };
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
