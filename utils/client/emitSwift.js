/** @import { IRAttribute, IRDeprecation, IRNestedAttribute, IRObjectType, IRProfile, IRTable, IRType, SchemaIR } from './irTypes.js' */
/** @import { ContractManifest } from './contractManifest.js' */
import { deprecationText } from '../deprecation.js';
import {
	buildContractManifest,
	MANIFEST_FILE,
	serializeContractManifest,
} from './contractManifest.js';
import {
	commentLines,
	declaredAttributeNames,
	generatedHeader,
	readRuntimeSource,
	recursiveValueEdges,
	replacementBlocker,
	swiftString,
} from './emitSupport.js';
import {
	allocateMemberNames,
	createNameAllocator,
	escapeSwiftIdentifier,
	reservedMemberNames,
	reservedProfileNames,
} from './naming.js';
import { assertSchemaIR } from './validateSchemaIR.js';

const SWIFT_TYPES = /** @type {Record<string, string>} */ ({
	ID: 'String',
	String: 'String',
	Int: 'Int',
	Long: 'Int64',
	Float: 'Double',
	BigInt: 'HarperBigInt',
	Boolean: 'Bool',
	Date: 'Date',
	Bytes: 'Data',
	Blob: 'HarperValue',
	Any: 'HarperValue',
});
const COLUMN_TYPES = /** @type {Record<string, string>} */ ({
	ID: 'id',
	String: 'string',
	Int: 'int',
	Long: 'long',
	Float: 'float',
	BigInt: 'bigInt',
	Boolean: 'boolean',
	Date: 'date',
	Bytes: 'bytes',
	Blob: 'blob',
	Any: 'any',
});
const FIELD_CASE_RESERVED = ['rawValue', 'hashValue', 'init'];
const PROFILE_RESERVED = ['Direction', 'Type', 'Protocol', 'init', 'self', 'Self'];
const MODULE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PACKAGE_URL = /^(?:[a-z][a-z0-9+.-]*:\/\/[^/]*|[^\s/@]+@[^\s/:]+:)/i;
const URL_SECRET = /^https?:\/\/[^/]*@|^[a-z][a-z0-9+.-]*:\/\/[^/@]*:[^/@]*@/i;
const PACKAGE_VERSION = /@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;

/**
 * @typedef {Object} EmittedFile
 * @property {string} path relative to the package directory, `/`-separated
 * @property {string} content
 * @property {boolean} scaffold written only when absent, then owned by the user
 */

/**
 * What the generated package's contract manifest records beside the IR it is generated from.
 * @typedef {Object} ContractOptions
 * @property {string | null} [app]
 * @property {string | null} [build]
 * @property {string} [schemaHash] the full schema's hash when the IR was narrowed
 * @property {string[]} [functions] the sync profile functions the client calls
 */

/**
 * A Swift module that already holds the runtime types.
 * @typedef {Object} SwiftRuntime
 * @property {string} module also the name of the package product that has it
 * @property {string} package a path from the generated package's directory, or a git URL ending in
 *   `@<version>`
 */

/**
 * @typedef {Object} SwiftContext
 * @property {Map<string, IRObjectType>} typesByName
 * @property {Map<string, IRTable>} tablesByKey
 * @property {Set<string>} boxedEdges
 */

/**
 * Renders a Swift package (package manifest, runtime, schema, models and the client's contract
 * manifest) from a schema IR.
 * @param {SchemaIR} ir the IR to generate, narrowed by the client's contract when it has one
 * @param {{ module?: string, runtime?: SwiftRuntime, contract?: ContractOptions }} [options]
 * @returns {EmittedFile[]}
 */
export function emitSwiftPackage(ir, { module = 'HarperModels', runtime, contract = {} } = {}) {
	assertSchemaIR(ir);
	assertModuleName(ir, 'swiftModule', module);
	const dependency = runtime && runtimeDependency(ir, module, runtime);
	/** @type {SwiftContext} */
	const context = {
		typesByName: new Map(ir.types.map((type) => [type.name, type])),
		tablesByKey: new Map(ir.tables.map((table) => [`${table.database}\u0000${table.name}`, table])),
		boxedEdges: recursiveValueEdges(ir),
	};
	const header = generatedHeader(ir);
	const imports = `import Foundation\n${runtime ? `import ${runtime.module}\n` : ''}`;
	const sources = `Sources/${module}`;
	const manifest = buildContractManifest(ir, { ...contract, platform: 'swift' });
	return [
		{ path: 'Package.swift', content: packageManifest(module, dependency), scaffold: true },
		{ path: MANIFEST_FILE, content: serializeContractManifest(manifest), scaffold: false },
		...(runtime
			? []
			: [
					{
						path: `${sources}/HarperRuntime.swift`,
						content: header + readRuntimeSource('HarperRuntime.swift'),
						scaffold: false,
					},
				]),
		{
			path: `${sources}/HarperSchema.swift`,
			content: header + imports + schemaSource(ir, manifest),
			scaffold: false,
		},
		{
			path: `${sources}/Models.swift`,
			content: header + imports + modelsSource(ir, context),
			scaffold: false,
		},
	];
}

/**
 * @param {SchemaIR} ir
 * @param {string} option
 * @param {string} module
 */
function assertModuleName(ir, option, module) {
	if (!MODULE_NAME.test(module)) {
		throw new Error(`${option} "${module}" must be a Swift identifier`);
	}
	if ([...ir.tables, ...ir.types].some((entry) => entry.typeName === module)) {
		throw new Error(
			`${option} "${module}" is also a generated type name; choose a different module name`,
		);
	}
}

/**
 * @typedef {Object} SwiftDependency
 * @property {string} declaration the package's entry in `dependencies`
 * @property {string} product the target's dependency on the module
 */

/**
 * @param {SchemaIR} ir
 * @param {string} module
 * @param {SwiftRuntime} runtime
 * @returns {SwiftDependency}
 */
function runtimeDependency(ir, module, runtime) {
	const { module: name, package: location } = runtime;
	if (typeof name !== 'string' || escapeSwiftIdentifier(name) !== name) {
		throw new Error(`swiftRuntime "${name}" must be a Swift module name`);
	}
	assertModuleName(ir, 'swiftRuntime', name);
	if (name === module) {
		throw new Error(`swiftRuntime "${module}" is the module the models are generated into`);
	}
	if (typeof location !== 'string' || !location.trim()) {
		throw new Error('swiftRuntimePackage must be the path or URL of a Swift package');
	}
	if (URL_SECRET.test(location)) {
		throw new Error('swiftRuntimePackage holds credentials, which Package.swift would keep');
	}
	const isUrl = PACKAGE_URL.test(location);
	const version = isUrl ? PACKAGE_VERSION.exec(location) : null;
	if (isUrl && !version) {
		throw new Error(`swiftRuntimePackage "${location}" needs a version, as in "<url>@1.2.0"`);
	}
	const source = version ? location.slice(0, version.index) : location;
	const identity = /([^/\\]+?)(?:\.git)?[/\\]*$/.exec(source.replace(PACKAGE_URL, ''))?.[1];
	if (!identity || /^\.+(?:git)?$/.test(identity)) {
		throw new Error(`swiftRuntimePackage "${location}" must end in the package's directory name`);
	}
	return {
		declaration: version
			? `.package(url: ${swiftString(source)}, from: ${swiftString(version[1])})`
			: `.package(path: ${swiftString(source)})`,
		product: `.product(name: ${swiftString(name)}, package: ${swiftString(identity)})`,
	};
}

/**
 * @param {string} module
 * @param {SwiftDependency} [dependency]
 * @returns {string}
 */
function packageManifest(module, dependency) {
	const name = swiftString(module);
	return `// swift-tools-version:5.9
import PackageDescription

let package = Package(
	name: ${name},
${dependency ? '\t// The runtime package may need newer versions than these: raise them to match it.\n' : ''}	platforms: [.iOS(.v13), .macOS(.v10_15), .tvOS(.v13), .watchOS(.v6)],
	products: [.library(name: ${name}, targets: [${name}])],
${dependency ? `\tdependencies: [${dependency.declaration}],\n` : ''}	targets: [.target(name: ${name}${dependency ? `, dependencies: [${dependency.product}]` : ''})]
)
`;
}

/**
 * @param {IRType} type
 * @param {SwiftContext} context
 * @param {boolean} boxed
 * @returns {string}
 */
function swiftType(type, context, boxed = false) {
	switch (type.kind) {
		case 'scalar':
			return SWIFT_TYPES[type.scalar];
		case 'array':
			return `[${swiftType(type.element, context)}${type.elementNullable ? '?' : ''}]`;
		case 'object': {
			const name = /** @type {IRObjectType} */ (context.typesByName.get(type.type)).typeName;
			return boxed ? `HarperBox<${name}>` : name;
		}
		case 'record': {
			const name = /** @type {IRTable} */ (
				context.tablesByKey.get(`${type.database}\u0000${type.table}`)
			).typeName;
			return boxed ? `HarperBox<${name}>` : name;
		}
	}
}

/**
 * @param {IRType} type
 * @returns {string}
 */
function columnType(type) {
	if (type.kind === 'scalar') return COLUMN_TYPES[type.scalar];
	return type.kind === 'array' ? 'array' : 'object';
}

/**
 * @param {string[]} lines
 * @param {string} indent
 * @returns {string}
 */
function docComment(lines, indent) {
	return lines.map((line) => `${indent}///${line ? ` ${line}` : ''}\n`).join('');
}

/**
 * @typedef {Object} SwiftProperty
 * @property {string} raw the attribute name
 * @property {string} name the escaped Swift identifier
 * @property {string} storage the stored property generated code reads and writes: the property
 *   itself, or a private one behind a deprecated property, so generated code raises no warnings
 * @property {string} type the property type, optional marker included
 * @property {boolean} optional
 * @property {IRDeprecation | undefined} deprecated
 */

/**
 * @param {IRAttribute | IRNestedAttribute} attribute
 * @param {string} identifier
 * @param {string} ownerTypeName
 * @param {SwiftContext} context
 * @param {boolean} optional
 * @param {Map<string, string>} storageNames deprecated attribute → its private stored property
 * @returns {SwiftProperty}
 */
function propertyOf(attribute, identifier, ownerTypeName, context, optional, storageNames) {
	const boxed = context.boxedEdges.has(`${ownerTypeName}#${attribute.name}`);
	const base = swiftType(attribute.type, context, boxed);
	const name = escapeSwiftIdentifier(identifier);
	return {
		raw: attribute.name,
		name,
		storage: storageNames.get(attribute.name) ?? name,
		type: optional ? `${base}?` : base,
		optional,
		deprecated: attribute.deprecated,
	};
}

/**
 * Private stored properties for deprecated attributes: the public property forwards to one, so the
 * generated initializers and encoders never touch a deprecated declaration. Names avoid every
 * member of the type, so adding one never renames a public member.
 * @param {(IRAttribute | IRNestedAttribute)[]} attributes
 * @param {Map<string, string>} names attribute → member identifier
 * @param {string} ownerTypeName
 * @returns {Map<string, string>}
 */
function storageNamesOf(attributes, names, ownerTypeName) {
	const deprecated = attributes.filter((attribute) => attribute.deprecated);
	if (deprecated.length === 0) return new Map();
	const allocator = createNameAllocator([
		...reservedMemberNames(ownerTypeName),
		...names.values(),
		'id',
	]);
	return new Map(
		deprecated.map((attribute) => [
			attribute.name,
			allocator.claim(`_${/** @type {string} */ (names.get(attribute.name))}`),
		]),
	);
}

/**
 * @param {IRDeprecation} deprecation
 * @returns {string}
 */
function availability(deprecation) {
	const message = deprecationText(deprecation);
	return message
		? `@available(*, deprecated, message: ${swiftString(message)})`
		: '@available(*, deprecated)';
}

/**
 * A property declaration; a deprecated one is a computed property over its private storage.
 * @param {SwiftProperty} property
 * @param {'var' | 'let'} keyword
 * @param {string} indent
 * @returns {string}
 */
function declaration(property, keyword, indent) {
	if (!property.deprecated)
		return `${indent}public ${keyword} ${property.name}: ${property.type}\n`;
	let source = `${indent}${availability(property.deprecated)}\n`;
	source +=
		keyword === 'var'
			? `${indent}public var ${property.name}: ${property.type} {\n${indent}\tget { self.${property.storage} }\n${indent}\tset { self.${property.storage} = newValue }\n${indent}}\n`
			: `${indent}public var ${property.name}: ${property.type} { self.${property.storage} }\n`;
	source += `${indent}private ${keyword} ${property.storage}: ${property.type}\n`;
	return source;
}

/**
 * @param {SwiftProperty[]} properties
 * @param {string} indent
 * @param {string[]} [trailing] extra parameters
 * @returns {string}
 */
function initializer(properties, indent, trailing = []) {
	const parameters = [
		...properties.map(
			(property) => `${property.name}: ${property.type}${property.optional ? ' = nil' : ''}`,
		),
		...trailing,
	];
	const assignments = properties.map(
		(property) => `${indent}\tself.${property.storage} = ${property.name}\n`,
	);
	return `${indent}public init(${parameters.join(', ')}) {\n${assignments.join('')}`;
}

/**
 * @param {SwiftProperty[]} properties
 * @param {string} indent
 * @returns {string}
 */
function encodeAssignments(properties, indent) {
	return properties
		.map((property) =>
			property.optional
				? `${indent}if let value = self.${property.storage} { row[${swiftString(property.raw)}] = value.harperValue }\n`
				: `${indent}row[${swiftString(property.raw)}] = self.${property.storage}.harperValue\n`,
		)
		.join('');
}

/**
 * @param {SchemaIR} ir
 * @param {SwiftContext} context
 * @returns {string}
 */
function modelsSource(ir, context) {
	let source = '';
	for (const table of ir.tables) source += `\n${tableModel(table, context)}`;
	for (const type of ir.types) source += `\n${objectModel(type, context)}`;
	return source;
}

/**
 * @param {IRTable} table
 * @param {SwiftContext} context
 * @returns {string}
 */
function tableModel(table, context) {
	const typeName = table.typeName;
	const names = allocateMemberNames(
		table.attributes.map((attribute) => attribute.name),
		reservedMemberNames(typeName),
	);
	const identifierOf = (/** @type {string} */ raw) => /** @type {string} */ (names.get(raw));
	const storageNames = storageNamesOf(table.attributes, names, typeName);
	const attributesByName = new Map(
		table.attributes.map((attribute) => [attribute.name, attribute]),
	);
	const patchable = new Set(table.projections.patch.map((field) => field.name));
	const record = table.projections.record.map((field) =>
		propertyOf(
			/** @type {IRAttribute} */ (attributesByName.get(field.name)),
			identifierOf(field.name),
			typeName,
			context,
			field.optional,
			storageNames,
		),
	);
	const recordByName = new Map(record.map((property) => [property.raw, property]));
	const declared = declaredAttributeNames(table);
	const sealed = table.storage.extraColumn === null;
	const typeLabel = swiftString(typeName);

	const primaryKey = table.primaryKey === null ? undefined : recordByName.get(table.primaryKey);
	const hasIdProperty = record.some((property) => property.name === 'id');
	const identifiable = primaryKey !== undefined && (primaryKey.name === 'id' || !hasIdProperty);

	let source = docComment(
		commentLines(`Table \`${table.name}\` in database \`${table.database}\`.`),
		'',
	);
	source += `public struct ${typeName}: HarperRecord${identifiable ? ', Identifiable' : ''} {\n`;
	source += `\tpublic static let schema = ${tableSchemaLiteral(table)}\n`;
	source += `\tprivate static let declaredAttributes: Set<String> = [${declared.map(swiftString).join(', ')}]\n\n`;

	for (const property of record) {
		const attribute = /** @type {IRAttribute} */ (attributesByName.get(property.raw));
		const lines = commentLines(attribute.description);
		if (attribute.computed?.from)
			lines.push(`Computed on the client from \`${attribute.computed.from}\`.`);
		source += docComment(
			lines.flatMap((line) => commentLines(line)),
			'\t',
		);
		source += declaration(property, patchable.has(attribute.name) ? 'var' : 'let', '\t');
	}
	source += '\tpublic let _version: Double?\n';
	if (!sealed) source += '\tpublic var _extra: [String: HarperValue]\n';
	if (identifiable && primaryKey && primaryKey.name !== 'id') {
		source += `\tpublic var id: ${primaryKey.type} { self.${primaryKey.storage} }\n`;
	}

	const trailing = [
		'_version: Double? = nil',
		...(sealed ? [] : ['_extra: [String: HarperValue] = [:]']),
	];
	source += `\n${initializer(record, '\t', trailing)}`;
	source += '\t\tself._version = _version\n';
	if (!sealed) source += '\t\tself._extra = _extra\n';
	source += '\t}\n\n';

	source += '\tpublic init(row: HarperRow, version: Double?) throws {\n';
	for (const property of record) {
		const call = property.optional ? 'harperOptional' : 'harperRequired';
		source += `\t\tself.${property.storage} = try row.${call}(${swiftString(property.raw)}, of: ${typeLabel})\n`;
	}
	source += '\t\tself._version = version\n';
	if (!sealed) source += '\t\tself._extra = row.harperExtra(excluding: Self.declaredAttributes)\n';
	source += '\t}\n\n';

	const startRow = sealed
		? 'var row: HarperRow = [:]'
		: 'var row = self._extra.harperExtra(excluding: Self.declaredAttributes)';
	source += '\tpublic func encodeRow() -> HarperRow {\n';
	source += `\t\t${startRow}\n`;
	source += encodeAssignments(record, '\t\t');
	source += '\t\treturn row\n\t}\n\n';

	source += '\tpublic func encodeUpsertRow() throws -> HarperRow {\n';
	if (table.projections.upsert === null) {
		source += `\t\tthrow HarperEncodingError.replacementUnsupported(type: ${typeLabel}, attribute: ${swiftString(replacementBlocker(table))})\n`;
	} else {
		const upsert = table.projections.upsert.map(
			(field) => /** @type {SwiftProperty} */ (recordByName.get(field.name)),
		);
		source += `\t\t${startRow}\n`;
		source += encodeAssignments(upsert, '\t\t');
		source += '\t\treturn row\n';
	}
	source += '\t}\n';

	if (table.projections.insert.length > 0) {
		const insert = table.projections.insert.map((field) =>
			propertyOf(
				/** @type {IRAttribute} */ (attributesByName.get(field.name)),
				identifierOf(field.name),
				typeName,
				context,
				field.optional,
				storageNames,
			),
		);
		source += '\n\t/// The insert (`POST`) body; without a primary key the server assigns one.\n';
		source += '\tpublic struct New: HarperWritable {\n';
		for (const property of insert) source += declaration(property, 'var', '\t\t');
		if (!sealed) source += '\t\tpublic var _extra: [String: HarperValue]\n';
		source += `\n${initializer(insert, '\t\t', sealed ? [] : ['_extra: [String: HarperValue] = [:]'])}`;
		if (!sealed) source += '\t\t\tself._extra = _extra\n';
		source += '\t\t}\n\n';
		source += '\t\tpublic func encodeRow() -> HarperRow {\n';
		source += sealed
			? '\t\t\tvar row: HarperRow = [:]\n'
			: `\t\t\tvar row = self._extra.harperExtra(excluding: ${typeName}.declaredAttributes)\n`;
		source += encodeAssignments(insert, '\t\t\t');
		source += '\t\t\treturn row\n\t\t}\n\t}\n';
	}

	if (table.projections.patch.length > 0) {
		const patch = table.projections.patch.map((field) =>
			propertyOf(
				/** @type {IRAttribute} */ (attributesByName.get(field.name)),
				identifierOf(field.name),
				typeName,
				context,
				true,
				storageNames,
			),
		);
		const clearable = table.projections.clearable;
		const caseNames = allocateMemberNames(
			clearable.map((raw) => identifierOf(raw)),
			FIELD_CASE_RESERVED,
		);
		source +=
			'\n\t/// The patch body: unset attributes are left unchanged, `clear` sets attributes to null, and a set value wins over a clear.\n';
		source += '\tpublic struct Patch: HarperWritable {\n';
		if (clearable.length > 0) {
			source += '\t\tpublic enum Field: String, Sendable, Hashable {\n';
			for (const raw of clearable) {
				const deprecated = attributesByName.get(raw)?.deprecated;
				if (deprecated) source += `\t\t\t${availability(deprecated)}\n`;
				source += `\t\t\tcase ${escapeSwiftIdentifier(/** @type {string} */ (caseNames.get(identifierOf(raw))))} = ${swiftString(raw)}\n`;
			}
			source += '\t\t}\n\n';
		}
		for (const property of patch) source += declaration(property, 'var', '\t\t');
		if (clearable.length > 0) source += '\t\tpublic var clear: Set<Field>\n';
		source += `\n${initializer(patch, '\t\t', clearable.length > 0 ? ['clear: Set<Field> = []'] : [])}`;
		if (clearable.length > 0) source += '\t\t\tself.clear = clear\n';
		source += '\t\t}\n\n';
		source += '\t\tpublic func encodeRow() -> HarperRow {\n';
		source += '\t\t\tvar row: HarperRow = [:]\n';
		if (clearable.length > 0)
			source += '\t\t\tfor field in self.clear { row[field.rawValue] = .null }\n';
		source += encodeAssignments(patch, '\t\t\t');
		source += '\t\t\treturn row\n\t\t}\n\t}\n';
	}
	source += '}\n';
	return source;
}

/**
 * @param {IRObjectType} type
 * @param {SwiftContext} context
 * @returns {string}
 */
function objectModel(type, context) {
	const names = allocateMemberNames(
		type.attributes.map((attribute) => attribute.name),
		reservedMemberNames(type.typeName),
	);
	const storageNames = storageNamesOf(type.attributes, names, type.typeName);
	const properties = type.attributes.map((attribute) =>
		propertyOf(
			attribute,
			/** @type {string} */ (names.get(attribute.name)),
			type.typeName,
			context,
			attribute.nullable,
			storageNames,
		),
	);
	const typeLabel = swiftString(type.typeName);
	let source = docComment(commentLines(type.description ?? `Nested type \`${type.name}\`.`), '');
	source += `public struct ${type.typeName}: HarperObject {\n`;
	source += `\tprivate static let declaredAttributes: Set<String> = [${type.attributes.map((attribute) => swiftString(attribute.name)).join(', ')}]\n\n`;
	type.attributes.forEach((attribute, index) => {
		source += docComment(commentLines(attribute.description), '\t');
		source += declaration(properties[index], 'var', '\t');
	});
	source += '\tpublic var _extra: [String: HarperValue]\n';
	source += `\n${initializer(properties, '\t', ['_extra: [String: HarperValue] = [:]'])}`;
	source += '\t\tself._extra = _extra\n\t}\n\n';
	source += '\tpublic init(row: HarperRow) throws {\n';
	for (const property of properties) {
		const call = property.optional ? 'harperOptional' : 'harperRequired';
		source += `\t\tself.${property.storage} = try row.${call}(${swiftString(property.raw)}, of: ${typeLabel})\n`;
	}
	source += '\t\tself._extra = row.harperExtra(excluding: Self.declaredAttributes)\n\t}\n\n';
	source += '\tpublic func encodeRow() -> HarperRow {\n';
	source += '\t\tvar row = self._extra.harperExtra(excluding: Self.declaredAttributes)\n';
	source += encodeAssignments(properties, '\t\t');
	source += '\t\treturn row\n\t}\n}\n';
	return source;
}

/**
 * @param {IRTable} table
 * @returns {string}
 */
function tableSchemaLiteral(table) {
	const attributesByName = new Map(
		table.attributes.map((attribute) => [attribute.name, attribute]),
	);
	const optional = new Map(table.projections.record.map((field) => [field.name, field.optional]));
	const columns = table.storage.columns.map((column) => {
		const attribute = /** @type {IRAttribute} */ (attributesByName.get(column.name));
		const parts = [
			`name: ${swiftString(column.name)}`,
			`type: .${columnType(attribute.type)}`,
			`affinity: .${column.affinity.toLowerCase()}`,
			`nullable: ${optional.get(column.name)}`,
		];
		if (attribute.primaryKey) parts.push('primaryKey: true');
		if (attribute.indexed) parts.push('indexed: true');
		if (attribute.readOnly) parts.push('readOnly: true');
		if (attribute.computed?.from)
			parts.push(`computedFrom: ${swiftString(attribute.computed.from)}`);
		return `\t\t\tHarperColumn(${parts.join(', ')}),\n`;
	});
	return `HarperTableSchema(
		database: ${swiftString(table.database)},
		name: ${swiftString(table.name)},
		primaryKey: ${table.primaryKey === null ? 'nil' : swiftString(table.primaryKey)},
		sealed: ${table.sealed},
		hash: ${swiftString(table.hash)},
		versionColumn: ${swiftString(table.storage.versionColumn)},
		extraColumn: ${table.storage.extraColumn === null ? 'nil' : swiftString(table.storage.extraColumn)},
		replaceable: ${table.projections.upsert !== null},
		columns: [${columns.length > 0 ? `\n${columns.join('')}\t\t` : ''}]
	)`;
}

/**
 * @param {SchemaIR} ir
 * @param {ContractManifest} manifest
 * @returns {string}
 */
function schemaSource(ir, manifest) {
	const profileNames = allocateMemberNames(
		ir.profiles.map((profile) => profile.name),
		[...PROFILE_RESERVED, ...reservedProfileNames(ir)],
	);
	const constantOf = (/** @type {IRProfile} */ profile) =>
		escapeSwiftIdentifier(/** @type {string} */ (profileNames.get(profile.name)));
	const tablesByKey = new Map(
		ir.tables.map((table) => [`${table.database}\u0000${table.name}`, table]),
	);
	let source = '\n/// The schema these models were generated from.\n';
	source += 'public enum HarperSchema {\n';
	source += `\tpublic static let irVersion = ${ir.irVersion}\n`;
	source += `\t/// The wire and storage contract hash of every table below.\n`;
	source += `\tpublic static let hash = ${swiftString(ir.schemaHash)}\n`;
	source += `\t/// The hash of this client's contract manifest (\`${MANIFEST_FILE}\`): the fields it reads, filters on and writes.\n`;
	source += `\tpublic static let manifestHash = ${swiftString(manifest.hash)}\n`;
	source += `\tpublic static let tables: [HarperTableSchema] = [${ir.tables.map((table) => `${table.typeName}.schema`).join(', ')}]\n`;
	source += `\tpublic static let recordTypes: [any HarperRecord.Type] = [${ir.tables.map((table) => `${table.typeName}.self`).join(', ')}]\n`;
	source += `\t/// The valid sync profiles from \`sync.yaml\`.\n`;
	source += `\tpublic static let profiles: [HarperSyncProfile] = [${ir.profiles.map((profile) => `.${constantOf(profile)}`).join(', ')}]\n`;
	source += '}\n';
	if (ir.profiles.length > 0) {
		source += '\nextension HarperSyncProfile {\n';
		for (const profile of ir.profiles) {
			const tables = profile.tables.map(
				(entry) =>
					`${/** @type {IRTable} */ (tablesByKey.get(`${entry.database}\u0000${entry.table}`)).typeName}.schema`,
			);
			source += docComment(
				commentLines(profile.description ?? `Sync profile \`${profile.name}\`.`),
				'\t',
			);
			source += `\tpublic static let ${constantOf(profile)} = HarperSyncProfile(name: ${swiftString(profile.name)}, direction: .${profile.direction}, retentionMs: ${profile.retentionMs ?? 'nil'}, schemaHash: ${swiftString(profile.schemaHash)}, tables: [${tables.join(', ')}])\n`;
		}
		source += '}\n';
	}
	return source;
}
