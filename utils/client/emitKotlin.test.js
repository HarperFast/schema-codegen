import { describe, expect, it } from 'vitest';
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
import { GENERATED_MARKER } from './emitSupport.js';
import { emitKotlinModule } from './emitKotlin.js';

const ir = buildSchemaIR({
	tables: [...spikeTables(), ...coverageTables(), ...adversarialTables()],
	types: coverageTypes(),
	syncProfiles: spikeProfiles(),
	generator: '@harperfast/schema-codegen@test',
});
const files = emitKotlinModule(ir, { packageName: 'dev.harper.in.models' });
const source = (/** @type {string} */ name) => {
	const file = files.find((candidate) => candidate.path.endsWith(name));
	if (!file) throw new Error(`no ${name}`);
	return file.content;
};
const models = source('Models.kt');

/**
 * @param {string} className
 */
function dataClass(className) {
	const start = models.indexOf(`public data class ${className}(`);
	if (start < 0) throw new Error(`no class ${className}`);
	const next = models.indexOf('\n/** ', start + 1);
	return models.slice(start, next < 0 ? undefined : next);
}

describe('emitKotlinModule', () => {
	it('lays out a Kotlin module under the package path with a user-owned build script', () => {
		expect(files.map((file) => [file.path, file.scaffold])).toEqual([
			['build.gradle.kts', true],
			['harper-contract-manifest.json', false],
			['src/main/kotlin/dev/harper/in/models/HarperRuntime.kt', false],
			['src/main/kotlin/dev/harper/in/models/HarperSchema.kt', false],
			['src/main/kotlin/dev/harper/in/models/Models.kt', false],
		]);
	});

	it('escapes keyword package segments and refuses package names that are not identifiers', () => {
		for (const file of files.filter((candidate) => candidate.path.endsWith('.kt'))) {
			expect(file.content).toContain('\npackage dev.harper.`in`.models\n');
			expect(file.content.startsWith(GENERATED_MARKER)).toBe(true);
		}
		expect(() => emitKotlinModule(ir, { packageName: 'dev/../escape' })).toThrow(
			/dot-separated identifiers/,
		);
		expect(() => emitKotlinModule(ir, { packageName: 'dev..models' })).toThrow(
			/dot-separated identifiers/,
		);
	});

	it('generates the spike model shape as a data class with a decoding companion', () => {
		const product = dataClass('Product');
		expect(product).toContain('\tpublic val id: String,\n');
		expect(product).toContain('\tpublic val price: Double? = null,\n');
		expect(product).toContain('\toverride val _version: Double? = null,\n');
		expect(product).toContain('\tpublic val _extra: Map<String, HarperValue> = emptyMap(),\n');
		expect(product).toContain('public companion object : HarperTable<Product> {');
		expect(product).toContain(
			'price = row.harperOptional("price", "Product", HarperConverters.double),',
		);
	});

	it('maps every Harper type to its Kotlin type and converter', () => {
		const customer = dataClass('coverage_Customer');
		for (const declaration of [
			'public val tags: List<String>? = null',
			'public val scores: List<Int?>? = null',
			'public val big: BigInteger? = null',
			'public val raw: ByteArray? = null',
			'public val meta: HarperValue? = null',
			'public val visits: Long? = null',
			'public val createdAt: Instant,',
			'scores = row.harperOptional("scores", "coverage_Customer", nullableIntListConverter),',
			'address = row.harperOptional("address", "coverage_Customer", addressConverter),',
		]) {
			expect(customer).toContain(declaration);
		}
		expect(models).toContain('import java.math.BigInteger\n');
		expect(models).toContain('import java.time.Instant\n');
	});

	it('keeps members from shadowing the runtime types their bodies name, without renaming them for unrelated tables', () => {
		const weird = dataClass('Weird');
		expect(weird).toContain('public val HarperConverters_2: List<String?>? = null,');
		expect(weird).toContain('public val Address: Address? = null,');
		expect(weird).toContain('put("Address", addressConverter.encode(it))');
		expect(models).toContain('private val addressConverter = Address\n');
		expect(models).toContain('public data class ModelsKtRecord(');
	});

	it('builds each list converter once, as a file-level value no member can shadow', () => {
		expect(models).toContain(
			'private val nullableIntListConverter = HarperConverters.list(HarperConverters.nullable(HarperConverters.int))\n',
		);
		expect(models).toContain('private val nodeListConverter = HarperConverters.list(Node)\n');
		expect(models.match(/private val stringListConverter = /g)).toHaveLength(1);
		expect(models).not.toMatch(/\(HarperConverters\.list\(/);
	});

	it('compares byte arrays by content, in lists too', () => {
		const customer = dataClass('coverage_Customer');
		expect(customer).toContain('override fun equals(other: Any?): Boolean {');
		expect(customer).toContain('HarperContent.same(this.raw, other.raw)');
		expect(customer).toContain('HarperContent.same(this.files, other.files)');
		expect(customer).toContain('this.name == other.name');
		expect(customer).toContain('HarperContent.hash(this.files)');
		expect(dataClass('Product')).not.toContain('override fun equals');
	});

	it('qualifies property reads inside map builders', () => {
		expect(dataClass('Product')).toContain(
			'this@Product.price?.let { put("price", HarperConverters.double.encode(it)) }',
		);
	});

	it('refuses full replacement for tables with a Blob attribute', () => {
		expect(dataClass('coverage_Attachment')).toContain(
			'throw HarperEncodingError.ReplacementUnsupported("coverage_Attachment", "file")',
		);
	});

	it('escapes keywords, soft keywords in enum entries, and $ in strings', () => {
		const weird = dataClass('Weird');
		expect(weird).toContain('public val `in`: Boolean? = null,');
		expect(weird).toContain('public val value: HarperValue? = null,');
		expect(weird).toContain('\t\t\t`value`("value"),\n');
		expect(weird).toContain('"o\\"conn\\\\or \\$x"');
	});

	it('names one constant per profile', () => {
		const schema = source('HarperSchema.kt');
		expect(schema).toContain(
			'public val profiles: List<HarperSyncProfile> = listOf(HarperProfiles.myOrders, HarperProfiles.storefront)',
		);
		expect(schema).toContain('direction = HarperSyncProfile.Direction.PULL,');
		expect(schema).toContain('retentionMs = 2592000000L,');
		expect(schema).toContain(`public const val SCHEMA_HASH: String = "${ir.schemaHash}"`);
	});

	it('gives profiles whose names sanitize alike their own constants', () => {
		const schema =
			emitKotlinModule(
				buildSchemaIR({
					tables: spikeTables(),
					syncProfiles: {
						profiles: { 'my-orders': { tables: ['Order'] }, myOrders: { tables: ['Order'] } },
					},
				}),
			).find((file) => file.path.endsWith('HarperSchema.kt'))?.content ?? '';
		expect(schema).toContain('listOf(HarperProfiles.myOrders_2, HarperProfiles.myOrders)');
		expect(schema).toContain(
			'public val myOrders_2: HarperSyncProfile = HarperSyncProfile(\n\t\tname = "my-orders",',
		);
		expect(schema).toContain(
			'public val myOrders: HarperSyncProfile = HarperSyncProfile(\n\t\tname = "myOrders",',
		);
	});

	it('keeps the runtime package in step with the models', () => {
		const runtime = source('HarperRuntime.kt');
		expect(runtime).not.toContain('package harper.models');
		expect(runtime).toContain('public sealed interface HarperValue');
	});

	it('emits the contract manifest beside the module, and its hash as a constant', () => {
		const client = applyClientContract(
			buildSchemaIR({ tables: spikeTables(), syncProfiles: spikeProfiles() }),
			{ app: 'com.example.shop', select: { Product: ['name'] } },
		);
		const emitted = emitKotlinModule(client.ir, { contract: client });
		const manifest = JSON.parse(
			emitted.find((file) => file.path === 'harper-contract-manifest.json')?.content ?? '',
		);
		expect(manifest).toMatchObject({ app: 'com.example.shop', platform: 'kotlin', build: null });
		expect(emitted.find((file) => file.path.endsWith('HarperSchema.kt'))?.content).toContain(
			`public const val MANIFEST_HASH: String = "${manifest.hash}"`,
		);
		const product = emitted.find((file) => file.path.endsWith('Models.kt'))?.content ?? '';
		expect(product).toContain(
			'public data class Product(\n\tpublic val id: String,\n\tpublic val name: String? = null,\n\toverride val _version',
		);
		expect(product).toContain(
			'private val declaredAttributes: Set<String> = setOf("id", "name", "price", "category")',
		);
		expect(product).toContain(
			'throw HarperEncodingError.ReplacementUnsupported("Product", "price")',
		);
	});

	it('marks deprecated attributes and suppresses the warnings only inside generated files', () => {
		const emitted = emitKotlinModule(
			buildSchemaIR({ tables: deprecationTables(), types: deprecationTypes() }),
		);
		const deprecated = emitted.find((file) => file.path.endsWith('Models.kt'))?.content ?? '';
		expect(deprecated).toContain('"DEPRECATION"');
		expect(deprecated).toContain(
			'\t@Deprecated("renamed to \\"title\\" */ \\$x (sunset 2027-06-30)")\n\tpublic val name: String? = null,\n',
		);
		expect(deprecated).toContain(
			'\t@Deprecated("Deprecated in the schema")\n\tpublic val default: Int,\n',
		);
		expect(deprecated).toMatch(
			/public data class New\([\s\S]*\t\t@Deprecated\("no longer used"\)\n\t\tpublic val legacyCode: String\? = null,/,
		);
		expect(deprecated).toContain(
			'\t\t\t@Deprecated("renamed to \\"title\\" */ \\$x (sunset 2027-06-30)")\n\t\t\tname_2("name"),\n',
		);
		expect(deprecated).toContain(
			'\t@Deprecated("use postalCode")\n\tpublic val zip: String? = null,\n',
		);
	});
});

describe('emitKotlinModule sync scopes', () => {
	it('emits the same files whatever a profile scopes by, a client-chosen value included', () => {
		const scopedBy = (/** @type {unknown} */ customerId) =>
			emitKotlinModule(
				buildSchemaIR({
					tables: spikeTables(),
					syncProfiles: { profiles: { p: { scope: { customerId }, tables: ['Order'] } } },
					generator: '@harperfast/schema-codegen@test',
				}),
				{ packageName: 'dev.harper.in.models' },
			);
		expect(scopedBy('$param.customer')).toEqual(scopedBy('$user.username'));
		expect(scopedBy('$param.customer')).toEqual(scopedBy(['a', 'b']));
	});
});
