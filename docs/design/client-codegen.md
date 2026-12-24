# Client codegen: schema IR, Swift/Kotlin emitters, sync profiles, schema hash

Status: design note for HarperFast/harper-client-sdk-spike#8 (M8 in the device-sync design,
`docs/DESIGN.md` rev 3 in the spike repo). It is also the decision record the issue asks for:
type-mapping and model-shape decisions are made here once and every emitter follows them. Issue numbers in this note (`#10`, `#18`, …) are issues in
HarperFast/harper-client-sdk-spike, not in this repository.

## Goal

`@harperfast/schema-codegen` already turns the live schema into TypeScript/JSDoc in dev mode.
The client SDK needs, from the same live schema:

1. Swift and Kotlin models shaped like the spike's hand-written `ios/HarperSpike/Harper.swift`:
   typed columns, an `_extra` overflow bag on non-`@sealed` tables, and a version column, with
   core's read/insert/upsert/patch/query projection rules (`resources/defineTable.ts`) ported.
2. Sync-profile awareness in an emitted IR (tables per profile, scope attributes, retention) —
   the same IR the Studio profile editor (#16) and the sync gateway (#10) will consume.
3. Type-mapping decisions recorded once: `Long`/`BigInt` width, `Any`/`Bytes`/`Blob`,
   undefined-means-nullable.
4. A schema hash for the `hello`-frame negotiation, and the additive-delta story.

Acceptance: the codegen component (dev mode) or CLI generates a Swift package and a Kotlin
module; the spike's demo app replaces its hand-written models with the generated package and
builds.

**Invariant this change enforces:** the IR is a deterministic function of the live schema plus
`sync.yaml` (and, for type names only, the previous IR), every client artifact is a deterministic
function of the IR plus emitter options, and the mapping/projection/nullability rules exist in
exactly one module. Equal contract hashes mean an identical **wire and storage contract** — what a
device stores and sends — not identical generated source: type names, the generator version and
emitter options can change public symbols without changing the hash.

## Approaches considered

| Axis                | Candidate                                                                                                                                                                                                                                                                                                                                                                            | Fact that decides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Different layer** | (a) Harper core: a `harper generate-client` subcommand and a core IR endpoint beside `defineTable`. (b) The sync gateway (pro, #10), which will own `sync.yaml`. (c) SwiftPM/Gradle build plugins that shell out to a Node generator.                                                                                                                                                | (a) Core already exposes everything needed — live `Table.attributes` plus the GraphQL type registry a component reaches as `scope.resources.allTypes` (traced below) — so no core change is required, and the design doc's M8 assigns the work to this package ("extends it rather than starting over"); a core subcommand would also tie emitter iterations to core releases. (b) The gateway does not exist yet, but codegen is a phase-0 mechanism (design doc M8: thin and cached strategies need typed models before any sync machinery). Both are served by building the IR here and **exporting** it (`buildSchemaIR`) so the gateway and Studio import one implementation. (c) Needs the same IR and emitters plus two adapters and Node in mobile builds; it removes no deliverable, and the CLI already allows build-time invocation. |
| **Deeper cause**    | Make core's schema carry a canonical client contract — e.g. build the IR from `Table.properties` (the JSON-Schema fragments from `resources/jsonSchemaTypes.ts`).                                                                                                                                                                                                                    | `attributeToFragment` emits `nullable` only when `true` (GraphQL never sets `true`, so undefined-means-nullable and `[T!]` element requiredness are unrecoverable) and omits computed expressions, relationship targets and `sealed`; nested types appear as a bare type name (`address: {type: 'Address'}`, verified live). Extending it is a core API change for one consumer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Do less**         | (a) Use the `describe_all`/`describe_table` operation output as the IR. (b) Emit only the IR and let the iOS/Android SDKs generate models in Swift/Kotlin. (c) Reuse the TS emitter's `mapType` and string-map its output.                                                                                                                                                           | (a) `dataLayer/schemaDescribe.ts` `pushAtt` reduces `elements` to a type name, nested `properties` to `{type, name}`, `computed` to `true`, and drops relationship targets — lossy for every non-scalar attribute. (b) The acceptance requires generated models in the demo app now, and generators written in Swift and Kotlin re-implement the naming/type rules twice more — the opposite of "recorded once". (c) `mapType` collapses `Int`/`Long`/`Float` to `number`, `Bytes`/`Blob`/`Any` to `any` and `Date` to `string`. The smallest sufficient change is the chosen one: extend `regenerateAll` right after its existing filtered `collectTables` call, building one IR from that same list when a client option is set.                                                                                                              |
| **Chosen**          | A language-neutral **IR v1** built in this package from live `Table.attributes`, the GraphQL type registry and normalized `sync.yaml` profiles; Swift and Kotlin emitters that read only the IR; contract hashing and a read/write/storage compatibility diff in the same module; component options and a small CLI as entry points; a public `index.js` for the gateway and Studio. | Beats the rejected options on the stated facts; keeps one implementation of every rule; needs no core or pro change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

The existing TS/JSDoc emitters are left byte-for-byte unchanged (users' generated files must not
churn); moving them onto the IR is a follow-up.

## Traced facts this design relies on

Core `origin/main` @ 33bea305 (2026-10-05), and a live `harper dev` instance (5.3.0-beta.2) with a
schema covering every attribute kind:

- `resources/graphql.ts` `getProperty`: a plain field leaves `nullable` undefined, `!` sets
  `nullable: false`; nothing sets `nullable: true`. List types become `{type: 'array', elements}`
  with the element's own `nullable`. `@computed(from:)` keeps the source as
  `computedFromExpression` and a `version`; `@createdTime`/`@updatedTime` set
  `assignCreatedTime`/`assignUpdatedTime`; `@indexed` sets `indexed` to an object. `@fullText`
  fields never enter `attributes`. Every type definition is registered in `resources.allTypes`
  (graphql.ts:260), with nested references connected via non-enumerable `properties`/`definition`.
- **Live `Table.attributes` keep only the type name of a nested object** (`address: Address` →
  `{type: 'Address'}`; `[PurchaseLine!]!` → `elements: {type: 'PurchaseLine', nullable: false}`).
  Relationship attributes keep `relationship`, a non-enumerable `relationshipReference
  {database, table}` (GraphQL), and `definition`. `scope.resources.allTypes` in a component holds
  every GraphQL type with its connected structure, and `scope.directory` is the application
  directory. `defineTable` relations carry `relationship` and a lazy `definition.tableClass`
  instead of `relationshipReference`.
- `resources/defineTable.ts` projections: nullable → optional; server-managed and relation fields
  read-only on the record and absent from every write; primary key required on read and upsert,
  optional on insert, never patched; query = indexed fields, all optional. `compileTypeDef` leaves
  PK and server-managed fields' `nullable` unmarked "because the PK machinery and server
  assignment own their presence".
- `resources/Table.ts` `validate`: `Int` is int32; `Long` an integer with |v| ≤ 2^53; `Float` any
  number; `ID` a string (or array of strings); `BigInt`, `Date` coerced from string/number;
  `Bytes` a `Uint8Array` (strings coerced); `Blob` only a `Blob`, a string or a Buffer (anything
  else is rejected); computed and relationship attributes may not be assigned; array elements are
  validated against the element's `nullable`; a `sealed` table rejects unknown properties.
  Nested-object sealing reads `attribute.sealed`, which no schema path sets on nested attributes
  (only the table's primary attribute carries `sealed`, `resources/databases.ts`), so nested
  objects are not sealed in practice.
- Every live table has `tableName`, `databaseName`, `primaryKey`, `attributes`, `sealed` statics.
- Node refuses to type-strip `.ts` files under `node_modules`, and this package is loaded from
  `node_modules` by Harper's component loader (`componentLoader.ts`: `join(componentDirectory,
  config.extensionModule)`); CI also tests Node 20. New modules therefore stay JavaScript with
  JSDoc types, like the rest of the repository.

## IR v1

JSON, deterministic (tables sorted by database then name, profiles and nested types by name, no
timestamps):

```jsonc
{
	"irVersion": 1,
	"generator": "@harperfast/schema-codegen@<version>", // informational, not hashed
	"schemaHash": "<sha256 hex>",
	"tables": [
		{
			"database": "data",
			"name": "Order",
			"typeName": "Order",
			"primaryKey": "id",
			"sealed": false,
			"hash": "<sha256 hex>",
			"profiles": ["my-orders"],
			"attributes": [
				{
					"name": "amount",
					"type": { "kind": "scalar", "scalar": "Float" },
					// or { "kind": "array", "element": <type>, "elementNullable": true }
					// or { "kind": "object", "type": "OrderLine" }                      -> "types" entry
					// or { "kind": "record", "database": "data", "table": "Customer" }  (embedded table shape)
					"nullable": true,
					"primaryKey": false,
					"indexed": false,
					"serverManaged": null, // "createdTime" | "updatedTime" | null
					"computed": null, // { "from": "<expr>" | null, "version": "<v>" | null }
					"readOnly": false, // serverManaged || computed
					"description": "…", // optional, not hashed
				},
			],
			"relations": [
				{
					"name": "customer",
					"cardinality": "one",
					"from": "customerId",
					"target": { "database": "data", "table": "Customer" },
				},
			],
			"projections": {
				"record": [{ "name": "id", "optional": false }],
				"insert": [],
				"patch": [],
				"query": [],
				"upsert": [], // null when a full replacement is unsafe (Blob attributes)
				"clearable": ["note"], // patch attributes that may be set to null
			},
			"storage": {
				"versionColumn": "_version",
				"extraColumn": "_extra",
				"columns": [{ "name": "id", "affinity": "TEXT" }],
			},
		},
	],
	"types": [{ "name": "OrderLine", "typeName": "OrderLine", "attributes": [] }],
	"profiles": [
		{
			"name": "my-orders",
			"direction": "pull",
			"retention": "30d",
			"retentionMs": 2592000000,
			"hash": "<sha256 hex>",
			"schemaHash": "<sha256 hex>",
			"tables": [
				{
					"database": "data",
					"table": "Order",
					"scope": {
						"type": "match",
						"conditions": [
							{
								"attribute": "customerId",
								"operator": "equals",
								"source": "claim",
								"claim": "sub",
							},
						],
					},
				},
			],
			// present only when the profile declares functions; sorted by name
			"functions": [
				{
					"name": "spendSummary",
					"reads": [
						{ "database": "data", "table": "Order", "attributes": ["amount", "customerId"] },
					],
				},
			],
		},
	],
	"diagnostics": [
		{ "level": "error", "code": "SCOPE_ATTRIBUTE_UNKNOWN", "profile": "…", "message": "…" },
	],
}
```

- **Inputs**: the filtered live tables (`collectTables` with the existing include/exclude
  options — one collection feeds TS and client output), the GraphQL type registry
  (`scope.resources.allTypes`) to resolve nested object types by name, the `sync.yaml` content,
  and the previous IR (type-name stability only).
- **Nullability (read side, "undefined-means-nullable")**: an attribute is optional on read unless
  it is the primary key, server-managed, or `nullable === false` (the existing `isNullable`
  rule plus the server-managed exemption defineTable makes). Computed attributes are always
  optional (an on-device materialization may not have run, issue #18). Array elements follow the
  same rule: `[String]` has nullable elements, `[String!]` does not. Anything holding a `Blob` is
  optional on read whatever its declaration, because sync does not deliver blob content: a
  table attribute whose type contains a Blob at any depth (through the `record` projection, while
  the attribute's `nullable` keeps what the server enforces, so `Blob` → `Blob!` still changes
  the contract and breaks inserts, and a required Blob raises a `BLOB_REQUIRED` warning), and a
  nested attribute or array element that is a Blob or an array of them.
- **Projections** are the defineTable rules over stored attributes, plus one client rule:
  writable Blob-bearing attributes are excluded from every write projection and make `upsert` `null`
  (a computed Blob is never written anyway), because the
  transport has no blob contract yet and a full replacement would either delete the blob
  (omitted) or be rejected by `validate` (a placeholder object). `record` = all stored attributes;
  `insert` = writable attributes, PK optional; `upsert` = writable, PK required; `patch` =
  writable non-PK, all optional; `clearable` = patch attributes whose read nullability allows
  null; `query` = indexed attributes. Relations are not stored and appear only under `relations`.
- **`typeName`** is a language-neutral identifier: `<db>_` prefix outside `data` (as the TS
  emitter does), singularized table name, characters outside `[A-Za-z0-9_]` sanitized, leading
  digit prefixed. Allocation covers tables and nested types in one namespace, avoids a reserved set
  (Swift and Kotlin keywords, the standard types the generated code names, the generated runtime's
  `Harper*` names, `New`, `Patch`, and the JVM classes Kotlin compiles the generated files'
  top-level declarations into, such as `ModelsKt`), and resolves collisions by appending `Record`, then `_2`,
  `_3`…. A table or nested type keeps the name it had in the previous IR while that name is still
  valid and unclaimed, so adding a colliding table never renames an existing public type; the
  diff reports `typeName` changes as source changes.
- **Storage** (the device replica's table shape): one column per stored attribute, plus a version
  column (`REAL`) and, on non-sealed tables, an overflow column (`TEXT` JSON). The version/extra
  column names are `_version`/`_extra` unless an attribute already uses the name, in which case an
  extra leading underscore is added until unique.
- **Validation**: the CLI validates an imported IR (version, references, descriptors) before
  emitting; unknown `irVersion` is an error, not a best effort.

## Type mapping (the recorded decisions)

| Harper                | Swift                                      | Kotlin                    | SQLite affinity | Row encoding (`HarperValue`)                |
| --------------------- | ------------------------------------------ | ------------------------- | --------------- | ------------------------------------------- |
| `ID`, `String`        | `String`                                   | `String`                  | TEXT            | string                                      |
| `Int` (int32)         | `Int`                                      | `Int`                     | INTEGER         | int                                         |
| `Long` (\|v\| ≤ 2^53) | `Int64`                                    | `Long`                    | INTEGER         | int                                         |
| `Float`               | `Double`                                   | `Double`                  | REAL            | double (ints accepted)                      |
| `BigInt` (arbitrary)  | `HarperBigInt` (decimal-string value type) | `java.math.BigInteger`    | TEXT            | string of digits (ints accepted)            |
| `Boolean`             | `Bool`                                     | `Boolean`                 | INTEGER         | bool (0/1 accepted)                         |
| `Date`                | `Date`                                     | `java.time.Instant`       | REAL (epoch ms) | double epoch ms (ISO-8601 strings accepted) |
| `Bytes`               | `Data`                                     | `ByteArray`               | BLOB            | bytes (base64 strings accepted)             |
| `Blob`                | `HarperValue?`, read-only                  | `HarperValue?`, read-only | BLOB            | whatever the transport delivered            |
| `Any`                 | `HarperValue`                              | `HarperValue`             | TEXT (JSON)     | any                                         |
| `[T]`                 | `[T]` / `[T?]`                             | `List<T>` / `List<T?>`    | TEXT (JSON)     | array                                       |
| nested type           | generated `struct`                         | generated `data class`    | TEXT (JSON)     | object                                      |
| relation              | not a property                             | not a property            | no column       | —                                           |

Reasons for the non-obvious rows:

- **Int → Swift `Int`, not `Int32`**: Swift `Int` is ≥32 bits on every Apple platform, so every
  valid value fits; `Int32` would force conversions at every call site. Server validation stays
  the guard against out-of-range writes. Kotlin `Int` is exactly int32.
- **Long → `Int64`/`Long`**: explicit 64-bit (watchOS `arm64_32` has a 32-bit Swift `Int`).
  Harper bounds `Long` to ±2^53, so the JS core never loses precision in transit.
- **BigInt**: Swift has no arbitrary-precision integer, and `Decimal` silently rounds past 38
  digits; a decimal-string value type is lossless and typed (`int64Value` when it fits). On the
  wire to devices BigInt travels as a decimal string (the gateway's job, #10); decoders also
  accept integers. TEXT storage means local ordering on BigInt columns is lexicographic — local
  query execution (RQL, #7) must compare numerically.
- **Date**: epoch milliseconds in `REAL` matches Harper's own timestamp scale and the version
  column, sorts correctly, and is exact for millisecond values. `java.time.Instant` needs Android
  API 26+ or core-library desugaring.
- **Blob**: content is fetch-on-demand and not inlined in sync (design doc open question 4) and the
  transport placeholder is undecided, so the model exposes what the transport delivered as an
  opaque, optional, read-only `HarperValue`, and the table has no upsert projection (see
  Projections). A typed blob reference replaces this when blob sync is designed.
- **Any → `HarperValue`**: a closed JSON-like enum (`null/bool/int/double/string/bytes/array/
  object`) that is `Sendable`, `Hashable` and (Swift) `Codable`, so models stay value types.
- **Bytes in Kotlin**: `ByteArray` has identity equality, so generated data classes that hold
  byte arrays, directly or in lists, override `equals`/`hashCode` with the runtime's
  `HarperContent`, which compares them by content; `HarperValue.BytesValue` compares by content.

## Client model shape

Per table (Swift `struct` / Kotlin `data class`), named `typeName`:

- one property per stored attribute, typed per the table above, optional per read nullability;
- `_version: Double?` — the record version (Harper's update timestamp); `nil` for records not
  read from the replica (REST bodies carry it in headers, not the body);
- `_extra: [String: HarperValue]` / `Map<String, HarperValue>` on non-sealed tables — attributes
  the schema does not declare, preserved for round trips. Declared names (stored, computed,
  relation) are filtered out of `_extra` when decoding **and when encoding**, so an injected
  computed or relation key can never reach a write;
- `Order.New` (insert projection) and `Order.Patch` (patch projection) nested types, omitted when
  the projection is empty. A patch distinguishes three states per attribute: unset (absent from
  the body, unchanged), value, and cleared — `clear: Set<Order.Patch.Field>` lists `clearable`
  attributes to set to null; a set value wins over a clear;
- decode `init(row:version:)` (Swift, throwing) / `Order.decode(row, version)` (Kotlin) from a
  `HarperRow` (`[String: HarperValue]`, keyed by attribute name — the logical record, extras at
  the top level); `encodeRow()` (full record, for storage) and `encodeUpsertRow()` (PK + writable
  attributes + `_extra`, for `PUT`; throws `HarperEncodingError.replacementUnsupported` when the
  upsert projection is `null`). Absent optional values are omitted, never encoded as null;
- Swift: `let` for the PK and read-only attributes, `var` for writable ones (value semantics make
  edit-then-`put` safe); `Hashable`, `Sendable`, and `Identifiable` (a computed `id` returns the
  PK when it has another name and no attribute is called `id`). Kotlin: all `val` (`copy()` is the
  edit idiom). A missing required value or a mismatched type throws a `HarperDecodingError`
  naming type and attribute: the SDK decides whether to skip and report the row; the model never
  guesses;
- property names: attribute names that are already identifiers are kept verbatim (claimed first);
  others are sanitized like table names; keywords are escaped with backticks; names that collide
  with the generated members (`_version`, `_extra`, `New`, `Patch`, `Field`, `clear`,
  `encodeRow`, `encodeUpsertRow`, `harperValue`, `hashValue`, `Companion`), with a runtime type or
  the owning type's own name (member bodies name those, and a same-named member would shadow
  them), or with each other get a numeric suffix, rechecked against every claimed name. Other
  generated types are never named inside member bodies (Kotlin reaches their converters through
  file-level values), so adding a table never renames an existing property. The raw attribute
  name is always what goes on the row;
- Swift: a typed field per stored attribute, for query builders: `Order.fields.status` is a
  `HarperTableSchema.Fields<Order>.Field<String?>`, holding the attribute's name. The value type is
  the property's own, optional marker included. The fields are properties of an extension of one
  runtime type, constrained to the model, so generic code gets from a model to its fields without a
  requirement on `HarperRecord` that older generated models would lack. Every name involved was
  already reserved (`HarperTableSchema`, `HarperTable`, `Field`), so no table or attribute is renamed.
  The generic parameter must be a reserved name: in `extension Fields where X == Order`, a table whose
  type is called `X` would mean the parameter, and its fields would appear on every model;
- nested object types get the same treatment minus `_version`, `New` and `Patch`, and always keep
  `_extra` (nested sealing is not enforced server-side). A nested type reachable from itself by
  value (not through an array) cannot be a Swift struct; that edge is boxed in Swift as
  `HarperBox<T>` (an immutable final class) and stays a plain reference in Kotlin.

Generated package layout — fixed file names, so a dropped table never leaves a stale file:

- Swift: `<dir>/Package.swift` (written only if absent, then user-owned) and
  `<dir>/Sources/<Module>/{HarperRuntime,HarperSchema,Models}.swift`.
- Kotlin: `<dir>/build.gradle.kts` (written only if absent) and
  `<dir>/src/main/kotlin/<package path>/{HarperRuntime,HarperSchema,Models}.kt`.

Every generated file starts with the same marker line carrying the IR's `schemaHash` and the
generator version, so a mixed generation is visible. Generated files elsewhere under the package
directory (a renamed module or package) are reported, never deleted, and a user-owned manifest
that does not name the current module is reported too.

`HarperRuntime` holds the support types (`HarperValue`, `HarperRow`, `HarperRecord`,
`HarperBigInt`, `HarperBox`, `HarperTableSchema`, `HarperColumn`, `HarperSyncProfile`,
decoding/encoding errors and helpers). It lives in the generated package until the iOS/Android
SDKs (#12/#13) exist; the SDK then ships it and the emitter imports it instead. `HarperSchema`
holds `irVersion`, the schema hash, all table descriptors (columns with affinity, PK, indexed,
read-only, computed expression), and the valid sync profiles (name, direction, retention, tables,
profile `schemaHash`) with one named constant per profile (`HarperSyncProfile.storefront`).

## Sync profiles (`sync.yaml`)

No profile format exists in core or pro yet (searched both, 2026-10-05); the spike hard-codes
`server/app/profiles.js`, and the design doc sketches `sync.yaml`. This package parses that
documented format so the gateway (M1) inherits a tested normalizer:

```yaml
profiles:
  storefront:
    direction: pull # pull (default) | push | bidirectional
    retention: 14d # ms | s | m | h | d | w
    tables: [Product] # list form: profile-level scope (default: all)
  my-orders:
    retention: 30d
    scope:
      customerId: $token.sub # claim reference; $user.<field> for the user record
    tables: [Order]
  orders-by-status:
    scope:
      status: $param.status # a value the client chooses when it connects
    tables: [Order]
  bench-seg10:
    tables:
      BenchItem: # map form: per-table database/scope override
        scope: { seg: s10 } # literal equality; a list means membership
```

Scope values: a scalar is a literal equality; a string starting with `$token.`/`$user.` is a
claim/user reference, and one starting with `$param.` is a value the client chooses when it connects
(`$$` escapes a literal `$`); a list of scalars is literal membership; any other `$` reference, a
reference inside a list, an empty list or an object is invalid. Normalized to per-table
`{type: 'all'}` or `{type: 'match', conditions: [...]}`; a client-chosen value becomes
`{ attribute, operator: 'equals', source: 'param', param: '<name>' }`.

A parameter's name is an identifier that is not one of `Object.prototype`'s standard members
(`isScopeParamName`), so a server that reads the client's parameters by name never reaches
`__proto__` or `constructor`; `assertSchemaIR` applies the same rule to an imported IR. The list is
fixed rather than read from the running `Object.prototype`, so an IR is valid on every host alike
(`--disable-proto=delete` removes `__proto__` from it). It cannot cover names a server's own runtime
adds, so a server still reads parameters as own properties. The client picks the value, so a parameter
narrows what a device syncs rather than what it may see. Parameters do not bump `irVersion`: like
any scope they enter only the profile's definition hash (`profiles[].hash`), never `schemaHash`, so
every existing IR keeps its hashes, and a generator that predates them refuses an IR carrying one,
because its `assertSchemaIR` does not know the source.

**Functions.** A profile may declare the functions it ships to clients, and what each reads:

```yaml
profiles:
  my-orders:
    tables: [Order]
    functions:
      spendSummary:
        reads:
          Order: [customerId, amount]
      ping:
        reads: {}
```

Only the declaration is in `sync.yaml`; the server owns the function's source. A function's name
is an identifier (`[A-Za-z_][A-Za-z0-9_]*`), so every client can call it as written. `reads` is
required (`{}` for a function that reads nothing), so a forgotten declaration is an error rather
than a function declared to read nothing. Its keys are the profile's own tables, by name or as
`database.Table` (a profile lists a name once, so a name is never ambiguous), since a function
reads only what its profile covers. Its values are non-empty lists of stored attribute names; `'*'` and relationships are refused. The IR records `functions: [{ name, reads: [{ database,
table, attributes }] }]`, everything sorted and de-duplicated, only on profiles that declare a
function. Two profiles may declare the same name. The diagnostic for a function error carries
`function` beside `profile`. Functions do not bump `irVersion`: they enter only the profile's
definition hash (`profiles[].hash`), and only when present, never a table hash, `schemaHash` or
the hello-frame hash, so every existing IR keeps its hashes. A generator that predates them refuses
an IR that has them, because the profile hash it recomputes does not match, which fails closed.

**Profiles fail closed.** Any error — unknown table or database, unknown scope attribute, invalid
scope value or reference, empty table list, invalid direction or retention, or a malformed function
(unknown key, a table the profile does not sync, an unknown field, no `reads`) — invalidates the
whole profile: it is left out of `profiles` (and out of generated code), and the IR carries an
`error` diagnostic naming it. A scope that loses a condition can never degrade into `all`.
Warnings (a scope attribute without an index) keep the profile. Profiles bind tables by name in
`sync.yaml` because a `@sync` type directive does not survive into `Table` (the GraphQL parser
keeps only the directives it knows).

`yaml` (already a Harper core dependency, zero transitive dependencies) parses it, with its alias
limit left on; it is loaded only when `syncProfiles` is configured.

## Schema hash and the additive-delta story

- **Contract**: per table — database, name, PK, sealed, the storage metadata column names, and per
  attribute (sorted by name): name, type (object types and embedded tables by name), `nullable`,
  PK, indexed, server-managed, computed `{from, version}`; the shapes of every object type and
  embedded table reachable from the table (an embedded table with its sealing, attributes and
  relations, since the same model decodes it), each listed once by name, so a nested change
  reaches every table that carries it while shared and recursive types hash in linear time;
  relations by name/cardinality/key/target. Excluded: descriptions, `typeName`, attribute order,
  profile membership — none of them changes what a device stores or sends.
- `tables[].hash` = SHA-256 of the canonical JSON (sorted keys) of the table contract;
  `schemaHash` = hash of `{irVersion, tables: [table contracts]}`; `profiles[].hash` = hash of the
  profile definition (its "version"), including its functions and their reads only when it declares
  any, so a profile without functions hashes as before; `profiles[].schemaHash` = hash of the sorted
  `{database, table, hash}` of the profile's tables — **the value the `hello` frame carries**.
  `irVersion` is inside every hash and is bumped whenever a mapping or canonicalization change
  alters what a device stores or sends, so such a change reads as unknown drift, never a false
  match.
- **`diffSchemaIR(from, to)`** classifies each change by what it does to a client generated from
  `from`: `read` (its decode can fail), `write` (the server can reject its writes, or a `PUT`
  can drop data), `storage` (its replica layout cannot be extended in place — rebuild/resync), or
  nothing (additive). Summary: `compatibility: {read, write, storage}`, each
  `identical | additive | breaking`, plus `source` changes (`typeName` renames) and a `delta` an
  old client can apply without regenerating: new tables' storage descriptors, added columns,
  changed computed expressions (recompute pass, issue #18 finding).

| Change (to a table unless noted)                                                                                           | read                            | write                                                                        | storage                                  |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------- |
| table added                                                                                                                | —                               | —                                                                            | — (new table)                            |
| table removed; PK changed; attribute type changed                                                                          | breaking                        | breaking                                                                     | breaking                                 |
| nullable attribute added, table not sealed; index changed                                                                  | —                               | —                                                                            | — (add column)                           |
| attribute added to a `@sealed` table                                                                                       | —                               | breaking (old model drops it on `PUT`)                                       | —                                        |
| required (`!`) attribute added                                                                                             | —                               | breaking (old inserts omit it)                                               | —                                        |
| attribute removed that the old model required on read                                                                      | breaking                        | —                                                                            | —                                        |
| attribute removed from a `@sealed` table                                                                                   | —                               | breaking (old writes send it)                                                | —                                        |
| attribute became nullable where the old model required it                                                                  | breaking                        | —                                                                            | —                                        |
| attribute became required on insert, or writable became read-only                                                          | —                               | breaking                                                                     | —                                        |
| element nullability: `[T!]` → `[T]` / `[T]` → `[T!]`                                                                       | breaking / —                    | — / breaking                                                                 | —                                        |
| computed expression/version changed                                                                                        | —                               | —                                                                            | — (recompute)                            |
| computed attribute or relationship added, table not sealed                                                                 | —                               | breaking (old model echoes it from `_extra` on `PUT`; `validate` rejects it) | — (add column)                           |
| stored attribute turned into a relationship                                                                                | —                               | breaking (old writes send it)                                                | —                                        |
| `sealed` changed                                                                                                           | —                               | breaking                                                                     | — (an orphaned `_extra` column is inert) |
| full replacement became unsupported (`upsert` became `null`: a writable Blob added, in nested types too)                   | —                               | breaking (an old `PUT` erases Blob content that sync does not deliver)       | —                                        |
| version/extra column relocated (attribute named `_version`/`_extra` added)                                                 | —                               | —                                                                            | breaking                                 |
| nested object type: same rules, never sealed; each type pair is compared once per table, at the first path that reaches it |                                 |                                                                              |                                          |
| an embedded table's change (reported for each table embedding it, beside its own changes)                                  | the embedded table's read break | the embedded table's write break                                             | —                                        |

The gateway (#10) chooses by profile direction: `pull` checks `read`, `push` checks `write`,
`bidirectional` both; `storage` always forces a resync. With no consumer for the hello negotiation
yet, the diff has two consumers today: the dev-mode component warns when a regeneration is
breaking against the previous IR file, and `schema-codegen diff` exits non-zero on a breaking
change — the CI check the design doc's risk (4) asks for.

## Client contracts and manifests

A client build declares the fields it depends on, so the server can send it only those fields,
count which builds use which field, and deprecate or remove a field without breaking a build that
shipped. The declaration is a **contract manifest**, emitted with every generated package.

- **Selection.** Without a contract file the selection is every stored attribute of every table
  the IR describes, resolved into explicit lists at generation time (the frozen default): a field
  added later belongs to the next build, never to one already shipped. A `harper-contract.yaml`
  (`app`, optional quoted `build`, `select: { Table: [fields] | '*' }`, `database.Table` keys for
  other databases or ambiguous names, optional `functions: [names]`) narrows it. Unknown keys,
  tables and fields, relationships, fields that embed an unselected table, an empty `select` and an unquoted numeric `build` (YAML
  reads `1.10` as `1.1`) are errors, reported together, and nothing is regenerated; a missing
  contract file is an error rather than a silent widening.
- **Narrowing** (`narrowSchemaIR`) produces a valid IR over the selected tables: their selected
  attributes plus the primary key and every attribute a kept `@computed(from:)` expression
  mentions, as a bare name or a string literal (`this['first-name']`), transitively; over-keeping a
  name costs a column, never data. Nothing else adds a field: sync scopes are server-side filters,
  so a profile may scope by an omitted attribute, and a server-side profile change never changes a
  narrowed selection or its manifest hash. A profile covering an unselected table is dropped with a
  `CONTRACT_PROFILE_DROPPED` warning; an omitted attribute the server requires on insert raises
  `CONTRACT_REQUIRED_OMITTED`. Nested types only omitted fields
  reach are dropped. Projections and hashes are recomputed, so emitters need no narrowing logic.
  The IR file the component publishes always describes the whole schema; only the packages are
  narrowed.
- **Omitted attributes.** A narrowed table lists what it left out as
  `omitted: [{ name, readOnly }]`. Models add those names to the ones kept out of `_extra`, so an
  omitted value the server still sends is neither stored nor echoed back, and a table that omits a
  writable attribute has `upsert: null`: the client never holds the value, so a `PUT` would erase it
  (`HarperTableSchema.replaceable` is false and a client writes with a patch instead). An
  attribute whose value embeds a narrowed table at any depth (a record, a list of them, a nested
  type holding one, or a record that embeds one) is `unwritable` like a Blob: the model encodes the
  embedded record without its omitted attributes, so any write of the value would erase them.
  It stays readable, leaves every write projection, nulls `upsert`, and raises
  `CONTRACT_EMBEDDED_UNWRITABLE`; selecting the embedded table whole makes it writable again.
  `omitted` enters the table contract hash only when present, and an embedding table's hash covers
  it through the embedded table's shape.
- **Functions.** `functions` lists the sync profile functions the build calls (`[]` or absent: none).
  `applyClientContract` checks each against the profiles the client keeps after narrowing (those
  whose every table it selects); a function no kept profile declares is an error that says whether
  its profile was dropped by the selection, left out for errors, or never declared it. The manifest
  lists the names, sorted, and leaves out their reads: the server owns them, and they can change
  without changing the build.
- **Publication.** A manifest is never written over a file at its path that does not parse as a
  generated manifest, so a contract kept in the package directory is safe.
- **Manifest** (`harper-contract-manifest.json` at the package root; `buildContractManifest`). Swift
  also has its text, as `HarperSchema.manifest`: one string goes to both, so they can't differ, and an
  app can't be built without it. It carries `build`, so a new build id changes `HarperSchema.swift`:

```jsonc
{
	"manifestVersion": 2, // 1 when it lists no functions
	"hash": "<sha256 hex>", // HarperSchema.manifestHash / MANIFEST_HASH
	"app": "com.example.shop", // null without a contract
	"platform": "swift", // or "kotlin"
	"build": "1.4.0 (212)", // null unless given
	"generator": "@harperfast/schema-codegen@<version>",
	"irVersion": 1,
	"schemaHash": "<sha256 hex>", // the whole schema the client was generated from
	"tables": [
		{
			"database": "data",
			"name": "Product",
			"primaryKey": "id",
			"sealed": false,
			"read": [
				{ "name": "price", "type": { "kind": "scalar", "scalar": "Float" }, "optional": true },
			],
			"filter": ["category"], // indexed read fields
			"write": ["id", "price"], // read fields in the insert, upsert or patch projection
		},
	],
	// nested types the read fields reach, with the same field shape
	"types": [{ "name": "Address", "attributes": [] }],
	"functions": ["spendSummary"], // sync profile functions the build calls, sorted
}
```

`manifestVersion` is the oldest version that can read the manifest (`manifestVersionOf`): 2 when it
lists functions, 1 when it lists none. `MANIFEST_VERSION` (2) is the newest this package reads.

`generator` is the schema-codegen that wrote the manifest (`GENERATOR`), not the one recorded in the
IR it was generated from: a newer codegen generating from an older IR file says so. It is not
hashed.

- **Manifest hash** = SHA-256 of the canonical JSON of `{manifestVersion, irVersion, tables,
  types, functions}`, everything sorted by name, with `functions` dropped when it is empty or
  absent. App, platform, build, generator and the full schema hash are publication metadata and
  stay out, so equal hashes mean the same field-level contract and the same functions, a field the
  client does not select never changes it, and builds of different apps or platforms that depend on
  the same fields and call the same functions share it. Nested types and `'*'` tables are
  selected whole: a field added to one is selected by the next generation. Whether a table can be replaced in full is a request shape,
  not a field dependency, and is not part of it either.
- **`manifestVersion` 2 adds `functions`, and only a manifest that lists some is version 2.** The
  version is in the hash, so writing every manifest as 2 would rehash every manifest already
  published and every shipped build would lose its contract. Leaving every manifest at 1 would keep
  hashes but let a 2.3.0 reader take a manifest with functions for one without: its `schema check
  --against <dir>` groups manifests by the hash it recomputes, so it only warns and then checks the
  manifest without its functions. As the oldest version that can read it, a manifest that lists no
  functions stays version 1 with its 2.3.0 hash, and one that lists some is version 2, which 2.3.0
  refuses (`newer than this generator reads`, exit 2 in both checks). `assertContractManifest`
  refuses a version that does not match the list, so a contract has one hash. The hash sorts
  `functions` itself, so its order never matters. A 2.3.0 manifest does not say what its build
  calls, so the checks treat it as calling nothing.

## Contract checks

Two CLI commands turn manifests into CI gates (`utils/client/contractCheck.js`,
`utils/client/schemaCheck.js`, `utils/client/contractSources.js`).

- **`contract check <manifest|package-dir>... --ir <file> [--date] [--json]`**
  (`checkContractManifest`) compares a manifest with the IR it will meet. Errors: a missing table,
  field or nested type; a changed primary key or field type; a field the manifest reads as required
  that the IR may now leave out; a field in `write` that is in no write projection; a field whose
  `sunset` is before `--date` (default today, UTC), compared as `YYYY-MM-DD` text, or is not a
  real `YYYY-MM-DD` day (`SUNSET_INVALID`, since it could never be enforced); and a manifest whose
  recomputed hash differs from `hash`. A deprecated field on or before its sunset day is a warning
  carrying `deprecationText`. A field required on insert that a
  writing manifest does not send is a warning, `INSERT_REJECTED`, as the generator warns when it
  generates such a client, and so is a `filter` field outside the IR's `query` projection,
  `FILTER_NOT_INDEXED`. A function in the manifest's `functions` that no profile the build keeps
  declares is an error, `FUNCTION_MISSING` (with `function` in place of a table). The build keeps
  the profiles whose every table its manifest lists (`profilesCoveredBy`), as `applyClientContract`
  kept them when it was generated, so a function declared only by a profile covering a table the
  build does not select is missing too. `checkContractManifests` validates the IR once for a
  batch. Exit 1 on any error.
- **`schema check <from-ir> <to-ir> --against <source> [--json]`**
  (`checkSchemaAgainstContracts`) runs `diffSchemaIR(from, to)` once and judges each change
  against each live contract's manifest, so no per-contract IR is rebuilt and a selection that no
  longer narrows cleanly cannot make the check throw.
  - Relevance: a change on an attribute is read-relevant when the contract's `read` holds it and
    write-relevant when its `write` does; a field becoming nullable is not read-relevant to a
    contract that already reads it as optional. The diff reports a change inside a nested type
    once per table and pair of old and new types, at the first path that reaches the pair, so
    `locate` walks the change's path through the old and new IR together to the deepest pair and
    member, and `viewOf` collects the pairs each contract's fields reach on each table. It walks
    the build's own field types from the manifest beside the old and new IR, member by member, so
    a type renamed since the build is still followed, and it records, per pair, the members the
    build has on the paths that reach it. The change concerns a contract that reaches its pair, so
    a field moved to another type (`Address` to `Location`) is judged apart from the fields that
    kept the old one. A member the build lacks on those paths was never generated into it: only
    its becoming required concerns the build, which writes the type without it. A list's
    elements becoming nullable does not break reads for a build whose type already allows null
    elements.

    `attributeAdded`, `relationAdded`, `attributeBecameRequired`, `sealedChanged` and
    `replacementChanged` break any contract that writes the table. A narrowed build never had a
    replacement to lose, but the manifest does not record replacement, and its hash leaves out
    `schemaHash`, so builds sharing a contract may come from different schemas: one that lacks an
    attribute may have narrowed it away or predate it and still send PUTs. `replacementChanged`
    therefore breaks every writing build. `embeddedTableChanged` and
    `contractChanged` summarize other changes and are skipped. An attribute that leaves every
    write projection with no removal or read-only change to show for it (its nested type gained a
    Blob) is reported as `attributeBecameUnwritable` and breaks the contracts that write it.

  - Removing a selected table, field or nested field is breaking even when the diff calls it
    compatible (an optional field): the selection is what the client depends on.
  - **Shims.** When an attribute that was not computed becomes `@deprecated` and
    `@computed(from:)`, its `attributeBecameReadOnly`, `computedChanged` and
    `serverManagedChanged` fold into one `attributeShimmed` change naming the added attributes its
    expression reads (`replaces`): identifiers outside string literals and inside template
    substitutions, and string keys in brackets (`this['first-name']`). It is `shim` for a contract that reads the field and
    `breaking` (write) for one whose `write` holds it, because core rejects assignment to a scalar
    computed attribute. Other changes on the field (a type change, or a required field becoming
    optional) are judged on their own. The IR marks every computed attribute nullable, but one
    whose expression only names another non-null attribute of its table
    (`computedServesNonNull`: `title`, `this.title`, `this['title']`) serves that attribute's
    value, so its `attributeBecameNullable` is dropped here and `contract check` reads it as
    required. Any other expression stays nullable: the check does not evaluate expressions.
  - An `indexChanged` that drops a top-level index stays `safe`, and adds a report-level
    `FILTER_NOT_INDEXED` warning (`filterWarnings`) for the live contracts whose `filter` holds
    the field.
  - **Profiles and functions.** Each view records the profiles the contract keeps in `from` and in
    `to` (`profilesCoveredBy`: every table of the profile is in the manifest). A profile of `from`
    missing from `to`, removed or refused by the normalizer (such as a function that reads a
    removed attribute), is a `profileRemoved` change (`profile`, its `tables`, `breaks:
    ['sync']`), breaking for every live contract that keeps it in `from`, whether or not it calls
    the profile's functions. A function that some profile of `from` declares and that profile does
    not declare in `to` is a `functionRemoved` change (`function`, the `profiles` that stopped
    declaring it, `breaks: ['call']`), breaking for a live contract that calls it when a profile it
    keeps declares it in `from` and none does in `to`. So a function moved to a profile that covers
    a table the contract does not select breaks the contract, and one moved to another profile it
    keeps does not. Neither change carries a `database` or `table`. A contract that keeps a profile
    only because it selects every table may never have synced through it, which over-reports, never
    under-reports. A change to a function's reads is the server's and breaks no build. A profile that
    gains a table a contract does not select is not reported.
  - A change's status is the worst over the live contracts; its `liveDevices` sums the contracts
    at that status (null when the source has no counts) and `builds` lists their builds.
- **Sources** (`loadContracts`): a directory (recursive, following symbolic links once each;
  every `.json` file must parse, after a leading byte-order mark is stripped, since a build may
  name its manifest `<app>-<build>.manifest.json`; every `harper-contract-manifest.json` must be
  valid, and other `.json` files count when they have `manifestVersion` and `tables`;
  `node_modules`, dot-files, dot-directories and `tsconfig`/`jsconfig` files, which allow
  comments, are skipped; an empty result is an error), a JSON file holding one manifest or a registry array, a `file:` URL, or an
  `http(s):` URL answering with the registry read format
  `[{ hash, manifest, builds: [{ app, platform, build, publishedAt }], liveDevices, lastSeen, status, reasonCode, reason }]`.
  In a directory, a link whose target is missing, and a `harper-contract-manifest.json` that is
  not a file, are errors, since either could hide a live build.
  Manifests from files are live with `liveDevices: null` and are grouped by the hash of their
  contents, recomputed, so an edited manifest that kept another's `hash` is checked on its own
  (with a warning). A registry entry is not live when its `status` is `retired`, or when it is
  `active` with `liveDevices` 0 and `lastSeen` set (the
  registry counts devices within its support window, and every device has moved on); with
  `lastSeen: null` no device has sent it yet, and a contract is published before its build ships,
  so it stays live. An unknown `status` is a warning and counts as live, never idle. An empty
  registry, an entry whose manifest does not hash to its `hash`, a `status` that is not text, and
  a `lastSeen` that is not an ISO 8601 date-time are errors: the check fails closed rather than pass a change against a selection it
  cannot trust. An `http(s):` request carries `SCHEMA_CODEGEN_REGISTRY_AUTHORIZATION` as its
  `Authorization` header: Node's `fetch` refuses credentials embedded in a URL, and an environment
  variable keeps them out of process listings. The header is sent only over `https:` or to a
  loopback address (`sendsCredentialsSafely`). Messages name the URL without user info, query or
  fragment (`redactURL`), and an HTTP error by its status alone, since a reason phrase can echo
  the URL.

## Deprecation

`@deprecated(reason:)` is a GraphQL-spec directive; Harper keeps it on the attribute as
`deprecated: { reason, sunset }`. The IR copies it to table and nested attributes as
`deprecated: { reason: string | null, sunset: string | null }` (`true` and a bare reason string are
accepted, and a `Date` sunset becomes its UTC day, `YYYY-MM-DD`), present only on deprecated
attributes. Like `description` it is metadata: no hash
covers it, because it changes nothing a device stores or sends. Emitters annotate it:

- Swift: `@available(*, deprecated, message:)` on the property, its `New`/`Patch` counterparts, and
  its `Patch.Field` case. Swift has no warning suppression, so the public property is a computed
  property over a private stored one (named to avoid every member) that the generated
  initializers, decoders and encoders use; synthesized `Hashable` still covers the stored value.
- Kotlin: `@Deprecated(...)` on the property and enum entry; the generated files suppress
  `DEPRECATION`, which leaves warnings in the app's own files.
- TypeScript (`schemaTypes`): a `/** @deprecated reason */` doc comment on the interface property.

Initializer and `copy` arguments carry no annotation in either language, so passing a deprecated
field there does not warn.

**IR version.** Neither change bumps `irVersion`. Deprecation is not hashed. `omitted` exists only
on narrowed IRs, which are never published as the IR file, and it is hashed only when present, so
every existing IR keeps its hashes; a generator that predates it refuses a narrowed IR (its
recomputed projections and hashes do not match), which fails closed.

## Entry points and publication

Component options (dev mode, flat like the existing `schemaTypes`/`jsdoc`):

```yaml
'@harperfast/schema-codegen':
  package: '@harperfast/schema-codegen'
  schemaIR: client/harper-schema.json
  syncProfiles: sync.yaml
  contract: harper-contract.yaml # optional; narrows the packages
  swift: ios/HarperModels
  swiftModule: HarperModels # default HarperModels
  kotlin: android/harper-models
  kotlinPackage: com.example.harper # default harper.models
```

- Client generation runs only when `schemaIR`, `swift` or `kotlin` is set; otherwise nothing new
  is imported, parsed or hashed. The client modules and `yaml` are loaded lazily.
- Paths resolve against `scope.directory` (the application directory). Today's outputs resolve
  against the process working directory, which writes to the wrong place whenever Harper is not
  started from the application directory (observed with `harper dev <dir>`); existing options get
  the same fix.
- Event-driven regenerations (`updateTable`/`dropTable`/`dropDatabase`, and `sync.yaml` edits)
  are coalesced into one trailing run and serialized, so a burst of schema events renders once and
  an older run can never finish after a newer one. Each run reads the type registry afresh, and a
  run still in flight when its scope closes stops before publishing. A scope closed before the initial five-second
  delay installs nothing.
- Everything is rendered and validated in memory before any write. Every changed file is then
  staged beside its target before any is renamed into place, so a failed write (a full disk)
  publishes nothing, and a failed rename restores the files already replaced from the previous
  contents; generated sources are renamed before the IR file, which is the baseline the next run
  diffs against. Renames resolve symlinks (the link survives), and a target Windows holds
  open is overwritten in place. Errors (YAML, IR validation, I/O) are logged at the component
  boundary and leave the previous outputs in place; they never take Harper down.
- An IR read from a file is validated before use, including its hashes: each is recomputed from
  the contents, so a hand-merged IR that kept an old hash is refused rather than diffed as
  unchanged. The fields derived from the contract (`readOnly`, the projections, column
  affinities) must match what the builder derives, and type names may not be reserved, so an
  edited IR cannot emit a model that disagrees with its own hash.
- `swiftModule` must be a Swift identifier and `kotlinPackage` dot-separated identifiers (keyword
  segments are backtick-escaped in source), so neither can traverse out of the output directory.
  Every string emitted into source is escaped for the target language (Kotlin `$` included).

CLI (`bin/schema-codegen.js`, `npx @harperfast/schema-codegen …`), working from an IR file so it
runs in CI without a Harper instance; errors exit non-zero with a one-line message:

```
schema-codegen generate-client --ir client/harper-schema.json --swift ios/HarperModels --kotlin android/harper-models [--contract harper-contract.yaml] [--build <id>]
schema-codegen diff old.json new.json [--json] [--fail-on read,write,storage]
schema-codegen contract check ios/HarperModels --ir client/harper-schema.json [--date YYYY-MM-DD] [--json]
schema-codegen schema check old.json new.json --against <dir|file|url> [--json]
```

A remote `--url` mode is deliberately absent: the only remote schema surface today is
`describe_all`, which is lossy (do-less (a)); the gateway's IR endpoint (#16) is the right
source and will serve `buildSchemaIR` output.

Package: `bin`, and `main` for `index.js`, which exports `buildSchemaIR`, `normalizeSyncProfiles`,
`diffSchemaIR`, `assertSchemaIR`, `emitSwiftPackage` and `emitKotlinModule` for the gateway and
Studio, and `parseClientContract`, `applyClientContract`, `narrowSchemaIR`,
`buildContractManifest` and `hashContractManifest` for whatever reads manifests; `files` gains `index.js` and `bin/`. There is deliberately no `exports` map: it would block
the deep imports existing users may have, which is a breaking change for a feature release.
Toolchain floor for generated code: Swift 5.9 (iOS 13,
macOS 10.15), Kotlin 1.9 on the JVM (Android API 26 or desugaring for `java.time`/`Base64`).

## Planning review resolutions (cross-model, codex, 2026-10-05)

Framing verdict: `chosen-approach-sound`. Adopted: coalesced/lazy generation and reuse of the
filtered table list (P2); patch null states, Blob replacement safety, encode-time `_extra`
filtering (P1-2); the read/write/storage diff axes including sealed-table and metadata-relocation
rows, and "hash = wire/storage identity" (P1-3); full member/type/profile namespaces, verbatim
names claimed first, `id` synthesis, previous-IR type-name stability, empty projections skipped,
by-value cycles boxed (P1-4); render-then-atomic-publish, serialized runs, close-before-start,
boundary error handling, CLI exit codes (P1-5); fail-closed profiles, IR import validation,
module/package validation and per-language escaping (P1-6); compile + SQLite round-trip native
tests made mandatory on a macOS CI job, reordered-input byte equality, `defineTable` source in the
e2e (P1-7); packaging metadata and a pack-content test (P1-8). Overruled: "new source modules
must be TypeScript" — the package is loaded from `node_modules`, where Node does not type-strip,
and CI runs Node 20; a compile step for one package is out of scope, so the repository's
JavaScript + JSDoc convention stands.

## Verification plan

- Unit tests for the IR builder (nullability, projections incl. Blob and clearable, nested types
  via the type registry, relations from GraphQL and `defineTable` metadata, naming collisions and
  stability, storage columns), profile normalization and fail-closed diagnostics, hashing
  (stability under input reordering, sensitivity to contract changes), every row of the diff
  table, both emitters (escaping, keywords, empty projections), publication (atomic writes,
  manifests written once, stale-file reports), coalescing and close-before-start, the CLI, and the
  packed file list.
- Native tests (mandatory on the macOS CI job, skipped elsewhere): generated Swift compiled in
  Swift 5 and 6 language modes and Kotlin with `kotlinc`, each driven by a harness that decodes
  rows (JSON, Foundation/JVM maps), round-trips encode/decode, checks null states and extras, and
  (Swift) writes and re-reads a SQLite replica built from the generated descriptors. A second Swift
  client is compiled apart from the models, so it sees only their public API: it builds conditions
  from the fields, compares the manifest's text with the file, and must fail to compile for a wrong
  name, type or model.
- End-to-end: the component in a hermetic `harper dev` instance writes the IR, Swift and Kotlin
  for the spike's schema, a coverage schema and a `defineTable` table; the spike's iOS app is
  switched to the generated package (models deleted, `SpikeStorage` driven by the generated
  descriptors), built with `xcodebuild`, and run in the simulator against the spike gateway.

## Not in scope (follow-ups)

- Porting the TS/JSDoc emitters onto the IR.
- Typed query builders (#7/#12), relation navigation, blob references, function sources and typed
  call stubs (the IR records only a profile's function names and reads), the gateway's IR endpoint
  and hello negotiation (#10/#16).
