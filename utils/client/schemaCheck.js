/** @import { IRObjectType, IRTable, IRType, SchemaIR } from './irTypes.js' */
/** @import { BreakAxis, SchemaChange } from './diffSchemaIR.js' */
/** @import { ContractBuild, RegisteredContract } from './contractSources.js' */
/** @import { ManifestField } from './contractManifest.js' */
import { computedServesNonNull } from './contractCheck.js';
import { diffSchemaIR } from './diffSchemaIR.js';
import { compareText } from './syncProfiles.js';

const IDENTIFIER_TOKEN = /[A-Za-z_$][A-Za-z0-9_$]*/g;
const QUOTES = new Set(["'", '"', '`']);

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
 * @typedef {BreakAxis | 'call'} CheckAxis `call`: the client calls a function the schema no longer
 *   declares
 *
 * @typedef {Object} ContractVerdict
 * @property {string} hash the contract's manifest hash
 * @property {'shim' | 'breaking'} status
 * @property {CheckAxis[]} breaks what the change breaks for this contract
 * @property {string} reason
 * @property {number | null} liveDevices
 * @property {ContractBuild[]} builds
 *
 * @typedef {Object} FunctionChange a sync profile function that no profile declares any more
 * @property {'functionRemoved'} kind
 * @property {string} function
 * @property {string[]} profiles the profiles that declared it in the current schema
 * @property {['call']} breaks
 * @property {string} message
 *
 * @typedef {(SchemaChange | FunctionChange) & {
 *   replaces?: string[],
 *   status: CheckStatus,
 *   contracts: ContractVerdict[],
 *   liveDevices: number | null,
 *   builds: ContractBuild[],
 * }} CheckedChange `contracts` holds the live contracts the change breaks or that rely on a shim;
 *   `liveDevices` and `builds` total those at the change's status. `liveDevices` is null when the
 *   source does not count devices. A function change names its `function` in place of a
 *   `database` and `table`.
 *
 * @typedef {Object} CheckedContract
 * @property {string} hash
 * @property {boolean} live
 * @property {string} status
 * @property {number | null} liveDevices
 * @property {ContractBuild[]} builds
 *
 * @typedef {Object} CheckWarning a safe change that may still degrade live clients
 * @property {'FILTER_NOT_INDEXED'} code an index was dropped from a field live contracts filter on
 * @property {string} database
 * @property {string} table
 * @property {string} attribute
 * @property {string} message
 * @property {string[]} contracts the hashes of the live contracts concerned
 * @property {number | null} liveDevices
 * @property {ContractBuild[]} builds
 *
 * @typedef {Object} SchemaCheck
 * @property {CheckStatus} status the worst status of any change
 * @property {string} fromHash
 * @property {string} toHash
 * @property {CheckedContract[]} contracts every contract considered, live or not
 * @property {CheckedChange[]} changes
 * @property {CheckWarning[]} warnings
 */

/**
 * Where a change lands. `member`: a member of a nested type, in the pair of old and new types the
 * diff compared (`to` is empty when the new type is not an object; `added` when the old type lacks
 * the member).
 * @typedef {{ kind: 'table' }
 *   | { kind: 'attribute' }
 *   | { kind: 'member', from: string, to: string, member: string, added: boolean }} Location
 *
 * @typedef {Object} TableView
 * @property {Map<string, ManifestField>} read
 * @property {Set<string>} filter
 * @property {Set<string>} write
 * @property {Map<string, Map<string, ManifestField>>} readPairs the pairs of old and new nested
 *   types (`pairKey`) its read fields reach, with the members the build has in each
 * @property {Map<string, Map<string, ManifestField>>} writtenPairs the same, through its writable
 *   fields
 *
 * @typedef {Object} ContractView
 * @property {RegisteredContract} contract
 * @property {Map<string, TableView>} tables
 * @property {Set<string>} functions the functions the build calls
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
 *   rejects them. A function that no sync profile declares any more breaks the contracts that
 *   call it.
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
	const schemas = {
		fromTables: new Map(from.tables.map((table) => [tableKey(table), table])),
		toTables: new Map(to.tables.map((table) => [tableKey(table), table])),
		fromTypes: new Map(from.types.map((type) => [type.name, type])),
		toTypes: new Map(to.types.map((type) => [type.name, type])),
	};
	const views = contracts.filter(isLive).map((contract) => viewOf(contract, schemas));

	const reported = [
		...foldShims(diff.changes, schemas),
		...unwritableChanges(diff.changes, schemas),
	];
	/**
	 * @template {SchemaChange | FunctionChange} C
	 * @param {C} change
	 * @param {(view: ContractView) => Omit<ContractVerdict, 'hash' | 'liveDevices' | 'builds'> | null} judge
	 * @returns {C & Omit<CheckedChange, keyof SchemaChange | keyof FunctionChange>}
	 */
	const judged = (change, judge) => {
		/** @type {ContractVerdict[]} */
		const verdicts = [];
		for (const view of views) {
			const verdict = judge(view);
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
	};
	/** @type {CheckedChange[]} */
	const changes = [
		...reported.map((change) => {
			const location = locate(change, schemas);
			return judged(change, (view) => classify(change, location, view));
		}),
		...removedFunctions(from, to).map((change) =>
			judged(change, (view) =>
				view.functions.has(change.function)
					? {
							status: /** @type {const} */ ('breaking'),
							breaks: [/** @type {const} */ ('call')],
							reason: `it calls ${change.function}`,
						}
					: null,
			),
		),
	];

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
		warnings: filterWarnings(reported, schemas, views),
	};
}

/**
 * A dropped index breaks no decoding, but the clients that filter or sort on the field lose the
 * index their queries rely on.
 * @param {SchemaChange[]} changes
 * @param {Schemas} schemas
 * @param {ContractView[]} views the live contracts
 * @returns {CheckWarning[]}
 */
function filterWarnings(changes, { toTables }, views) {
	/** @type {CheckWarning[]} */
	const warnings = [];
	for (const change of changes) {
		const { attribute } = change;
		if (change.kind !== 'indexChanged' || attribute === undefined || change.path !== undefined) {
			continue;
		}
		const key = tableKey({ database: change.database, name: change.table });
		const current = toTables.get(key)?.attributes.find((field) => field.name === attribute);
		if (!current || current.indexed) continue;
		const filtering = views.filter((view) => view.tables.get(key)?.filter.has(attribute));
		if (filtering.length === 0) continue;
		const concerned = filtering.map((view) => view.contract);
		warnings.push({
			code: 'FILTER_NOT_INDEXED',
			database: change.database,
			table: change.table,
			attribute,
			message: `${change.database}.${change.table}.${attribute} is no longer indexed, and live contracts filter on it`,
			contracts: concerned.map((contract) => contract.hash),
			liveDevices: sumDevices(concerned),
			builds: concerned.flatMap((contract) => contract.builds),
		});
	}
	return warnings;
}

/**
 * The functions some sync profile declares in `from` and none declares in `to`. A profile the
 * normalizer refused is not in `to`, so a function whose reads name a removed attribute is
 * reported here as well.
 * @param {SchemaIR} from
 * @param {SchemaIR} to
 * @returns {FunctionChange[]}
 */
function removedFunctions(from, to) {
	const before = declaredFunctions(from);
	const after = declaredFunctions(to);
	const kept = new Set(to.profiles.map((profile) => profile.name));
	const refused = new Set(
		to.diagnostics
			.filter((diagnostic) => diagnostic.level === 'error' && diagnostic.profile !== undefined)
			.map((diagnostic) => diagnostic.profile),
	);
	/** @type {FunctionChange[]} */
	const changes = [];
	for (const [name, profiles] of [...before].sort(([a], [b]) => compareText(a, b))) {
		if (after.has(name)) continue;
		const why = profiles.map((profile) =>
			kept.has(profile)
				? `sync profile "${profile}" no longer declares it`
				: refused.has(profile)
					? `sync profile "${profile}" has errors and is left out`
					: `sync profile "${profile}" was removed`,
		);
		changes.push({
			kind: 'functionRemoved',
			function: name,
			profiles,
			breaks: ['call'],
			message: `function ${name} is no longer declared by any sync profile (${why.join('; ')})`,
		});
	}
	return changes;
}

/**
 * @param {SchemaIR} ir
 * @returns {Map<string, string[]>} each declared function's name → the profiles that declare it
 */
function declaredFunctions(ir) {
	/** @type {Map<string, string[]>} */
	const declared = new Map();
	for (const profile of ir.profiles) {
		for (const entry of profile.functions ?? []) {
			declared.set(entry.name, [...(declared.get(entry.name) ?? []), profile.name]);
		}
	}
	return declared;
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
 * @returns {Omit<ContractVerdict, 'hash' | 'liveDevices' | 'builds'> | null} null when safe
 */
function classify(change, location, view) {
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
		case 'member': {
			const pair = pairKey(location.from, location.to);
			const members = table.readPairs.get(pair);
			shipped = members?.get(location.member);
			reads = members !== undefined;
			writes = table.writtenPairs.has(pair);
			subject = location.from;
			// A build generated without the member never reads or sends it, so only its becoming
			// required, which every write from the build then lacks, concerns it.
			if (!location.added && !shipped) {
				return change.kind === 'nestedAttributeBecameRequired' && writes
					? { status: 'breaking', breaks: ['write'], reason: `it can write ${subject}` }
					: null;
			}
			break;
		}
	}
	let relevant = change.breaks.filter((axis) => (axis === 'write' ? writes : reads));
	if (NULLABLE_KINDS.has(change.kind) && shipped?.optional) {
		relevant = relevant.filter((axis) => axis !== 'read');
	}
	if (change.kind === 'elementBecameNullable' && shipped && elementsNullable(shipped, change)) {
		relevant = relevant.filter((axis) => axis !== 'read');
	}
	if (REMOVAL_KINDS.has(change.kind) && reads) {
		return {
			status: 'breaking',
			breaks: [...new Set(/** @type {BreakAxis[]} */ (['read', ...relevant]))],
			reason:
				location.kind === 'member'
					? `it reads ${location.from}, which it selects whole`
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
 * its expression reads, and drops the summary changes. A computed attribute that serves a non-null
 * attribute (`computedServesNonNull`) has not become nullable.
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
		if (change.attribute === undefined || change.path !== undefined) {
			result.push(change);
			continue;
		}
		const key = tableKey({ database: change.database, name: change.table });
		const before = fromTables.get(key);
		const after = toTables.get(key);
		const previous = before?.attributes.find((attribute) => attribute.name === change.attribute);
		const current = after?.attributes.find((attribute) => attribute.name === change.attribute);
		if (
			change.kind === 'attributeBecameNullable' &&
			after &&
			current &&
			computedServesNonNull(current, after)
		) {
			continue;
		}
		if (!SHIM_KINDS.has(change.kind)) {
			result.push(change);
			continue;
		}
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
		const id = JSON.stringify([key, change.attribute]);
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
			.map((change) =>
				JSON.stringify([
					tableKey({ database: change.database, name: change.table }),
					change.attribute,
				]),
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
				reported.has(JSON.stringify([key, attribute.name]))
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
 * The attribute names a computed expression reads: identifiers outside string literals (and inside
 * template substitutions), and string literals used as property keys (`this['first-name']`).
 * @param {string} expression
 * @returns {Set<string>}
 */
function namesRead(expression) {
	/** @type {Set<string>} */
	const names = new Set();
	let code = '';
	let index = 0;
	while (index < expression.length) {
		const quote = expression[index];
		if (!QUOTES.has(quote)) {
			code += quote;
			index++;
			continue;
		}
		let text = '';
		index++;
		while (index < expression.length && expression[index] !== quote) {
			if (quote === '`' && expression.startsWith('${', index)) {
				let depth = 1;
				let end = index + 2;
				for (; end < expression.length && depth > 0; end++) {
					if (expression[end] === '{') depth++;
					else if (expression[end] === '}') depth--;
				}
				code += ` ${expression.slice(index + 2, depth === 0 ? end - 1 : end)} `;
				index = end;
				continue;
			}
			if (expression[index] === '\\') index++;
			text += expression[index] ?? '';
			index++;
		}
		index++;
		if (/\[\s*$/.test(code) && /^\s*\]/.test(expression.slice(index))) names.add(text);
		code += ' ';
	}
	for (const match of code.matchAll(IDENTIFIER_TOKEN)) names.add(match[0]);
	return names;
}

/**
 * Finds where a change lands by walking its path (`address.city`, `lines[].sku`) through the old
 * and new schemas together. diffSchemaIR reports a change inside a nested type once per table and
 * pair of old and new types, at the first path that reaches the pair, so the change is located by
 * that pair rather than by the path.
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
	/** @type {Location} */
	let location = { kind: 'attribute' };
	while (rest !== '' && before) {
		if (rest.startsWith('[]')) {
			if (before.kind !== 'array') break;
			before = before.element;
			after = after?.kind === 'array' ? after.element : undefined;
			rest = rest.slice(2);
			continue;
		}
		if (!rest.startsWith('.') || before.kind !== 'object') break;
		const from = before.type;
		const to = after?.kind === 'object' ? after.type : '';
		const remaining = rest;
		const member = (fromTypes.get(from)?.attributes ?? [])
			.filter((candidate) => {
				const end = candidate.name.length + 1;
				return (
					remaining.startsWith(`.${candidate.name}`) &&
					(remaining.length === end || remaining[end] === '.' || remaining[end] === '[')
				);
			})
			.sort((a, b) => b.name.length - a.name.length)[0];
		if (!member) return { kind: 'member', from, to, member: rest.slice(1), added: true };
		location = { kind: 'member', from, to, member: member.name, added: false };
		before = member.type;
		after = toTypes.get(to)?.attributes.find((candidate) => candidate.name === member.name)?.type;
		rest = rest.slice(member.name.length + 1);
	}
	return location;
}

/**
 * @param {RegisteredContract} contract
 * @param {Schemas} schemas
 * @returns {ContractView}
 */
function viewOf(contract, { fromTables, toTables, fromTypes, toTypes }) {
	const { manifest } = contract;
	const shippedTypes = new Map(manifest.types.map((type) => [type.name, type.attributes]));
	/**
	 * Adds the pairs of old and new nested types a field reaches, walking the build's own type
	 * beside them, since a type may have been renamed since the build, and the members the build
	 * has in each pair.
	 * @param {IRType} shipped the field's type in the build
	 * @param {IRType | undefined} before
	 * @param {IRType | undefined} after
	 * @param {Map<string, Map<string, ManifestField>>} reached
	 * @param {Set<string>} visited
	 */
	const reach = (shipped, before, after, reached, visited) => {
		if (shipped.kind === 'array' && before?.kind === 'array') {
			const next = after?.kind === 'array' ? after.element : undefined;
			reach(shipped.element, before.element, next, reached, visited);
			return;
		}
		if (shipped.kind !== 'object' || before?.kind !== 'object') return;
		const to = after?.kind === 'object' ? after.type : '';
		const step = JSON.stringify([shipped.type, before.type, to]);
		if (visited.has(step)) return;
		visited.add(step);
		const pair = pairKey(before.type, to);
		const members = shippedTypes.get(shipped.type) ?? [];
		const known = reached.get(pair) ?? new Map();
		reached.set(pair, known);
		for (const member of members) {
			const previous = known.get(member.name);
			if (!previous || (previous.optional && !member.optional)) known.set(member.name, member);
		}
		const fromMembers = memberTypes(fromTypes.get(before.type));
		const toMembers = memberTypes(toTypes.get(to));
		for (const member of members) {
			reach(
				member.type,
				fromMembers.get(member.name),
				toMembers.get(member.name),
				reached,
				visited,
			);
		}
	};
	/** @type {Map<string, TableView>} */
	const tables = new Map();
	for (const table of manifest.tables) {
		const key = tableKey(table);
		const fromFields = memberTypes(fromTables.get(key));
		const toFields = memberTypes(toTables.get(key));
		const write = new Set(table.write);
		/** @type {Map<string, Map<string, ManifestField>>} */
		const readPairs = new Map();
		/** @type {Map<string, Map<string, ManifestField>>} */
		const writtenPairs = new Map();
		const readVisits = new Set();
		const writeVisits = new Set();
		for (const field of table.read) {
			const before = fromFields.get(field.name);
			const after = toFields.get(field.name);
			reach(field.type, before, after, readPairs, readVisits);
			if (write.has(field.name)) reach(field.type, before, after, writtenPairs, writeVisits);
		}
		tables.set(key, {
			read: new Map(table.read.map((field) => [field.name, field])),
			filter: new Set(table.filter),
			write,
			readPairs,
			writtenPairs,
		});
	}
	return { contract, tables, functions: new Set(manifest.functions ?? []) };
}

/**
 * @param {{ attributes: { name: string, type: IRType }[] } | undefined} holder a table or type
 * @returns {Map<string, IRType>}
 */
function memberTypes(holder) {
	return new Map((holder?.attributes ?? []).map((attribute) => [attribute.name, attribute.type]));
}

/**
 * Whether the build already reads the elements an `elementBecameNullable` change concerns as
 * nullable: those of the array at the change's path, below any `[]` steps after the field.
 * @param {ManifestField} shipped
 * @param {SchemaChange} change
 * @returns {boolean}
 */
function elementsNullable(shipped, change) {
	let type = shipped.type;
	for (let steps = (change.path?.match(/(\[\])+$/)?.[0].length ?? 0) / 2; steps > 0; steps--) {
		if (type.kind !== 'array') return false;
		type = type.element;
	}
	return type.kind === 'array' && type.elementNullable;
}

/**
 * @param {RegisteredContract} contract
 * @returns {boolean}
 */
function isLive(contract) {
	if (contract.status === 'retired') return false;
	if (contract.status !== 'active') return true;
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
	return JSON.stringify([table.database, table.name]);
}

/**
 * @param {string} from
 * @param {string} to
 * @returns {string}
 */
function pairKey(from, to) {
	return JSON.stringify([from, to]);
}
