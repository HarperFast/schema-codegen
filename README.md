# @HarperFast/Schema-Codegen

Schema Codegen will generate TypeScript types for your GraphQL schemas, making it easier to work with your data in TypeScript and JavaScript applications. It can also generate Swift and Kotlin client models, plus a schema IR that describes your tables and sync profiles for client SDKs — see [Client models](#client-models-swift-and-kotlin).

## Installation

Install this with your favorite package manager!

```bash
npm install --save @harperfast/schema-codegen
```

Drop this in your Harper application's config.yaml:

```yaml
'@harperfast/schema-codegen':
  package: '@harperfast/schema-codegen'
  globalTypes: 'schemas/globalTypes.d.ts'
  schemaTypes: 'schemas/types.ts'
```

Alternatively, if you are using pure JavaScript, you can generate JSDoc instead:

```yaml
'@harperfast/schema-codegen':
  package: '@harperfast/schema-codegen'
  jsdoc: 'schemas/jsdocTypes.js'
```

When you `harper dev`, it will generate types based on the schema that's actually in your Harper database. If you change the schema, we will automatically regenerate the types for you.

## Options

| Option             | Default  | Description                                                                                                                                                |
| ------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `globalTypes`      | —        | Path to write the ambient module augmentation (`.d.ts`).                                                                                                   |
| `schemaTypes`      | —        | Path to write the exported interfaces (`.ts`).                                                                                                             |
| `jsdoc`            | —        | Path to write JSDoc types instead, for pure JavaScript projects.                                                                                           |
| `module`           | `harper` | The runtime package to augment. Harper 5.x apps import from `harper`; set this to `harperdb` for Harper 4.x apps.                                          |
| `includeDatabases` | (all)    | List of database names to generate types for. When set, only matching databases are emitted. Supports `*` as a wildcard, e.g. `metrics-*`.                 |
| `excludeDatabases` | (none)   | List of database names to skip. Useful on a shared instance to keep other applications' databases out of your generated types. Supports `*` as a wildcard. |

Output paths are relative to your application directory. Client model options are described
[below](#client-models-swift-and-kotlin).

`includeDatabases`/`excludeDatabases` scope generation to your application's own
databases. On a shared local instance, codegen otherwise sees every database on
the instance — including ones belonging to other projects — so scoping keeps
your generated types focused:

```yaml
'@harperfast/schema-codegen':
  package: '@harperfast/schema-codegen'
  globalTypes: 'schemas/globalTypes.d.ts'
  schemaTypes: 'schemas/types.ts'
  includeDatabases:
    - data
    - 'metrics-*'
```

## Example

For example, here's a tracks.graphql schema:

```graphql
type Tracks @table @sealed {
	id: ID @primaryKey
	name: String! @indexed
	mp3: Blob
}
```

Next to it, a schemas/types.ts file will get generated with this:

```typescript
/**
 Generated from HarperDB schema
 Manual changes will be lost!
 > harper dev .
 */
export interface Track {
	id: string;
	name: string;
	mp3?: any;
}

export type NewTrack = Omit<Track, 'id'>;
export type Tracks = Track[];
export type { Track as TrackRecord };
export type TrackRecords = Track[];
export type NewTrackRecord = Omit<Track, 'id'>;
```

An ambient declaration will also be generated in globalTypes.d.ts to enhance the global `tables` and `databases` from Harper:

```typescript
/**
 Generated from your schema files
 Manual changes will be lost!
 > harper dev .
 */
import type { Table } from 'harper';
import type { Track } from './types.ts';

declare module 'harper' {
	export const tables: {
		Tracks: { new (...args: any[]): Table<Track> };
	};
	export const databases: {
		data: {
			Tracks: { new (...args: any[]): Table<Track> };
		};
	};
}
```

## Client models (Swift and Kotlin)

Schema Codegen can also generate the typed models a mobile client works with: a Swift package and a
Kotlin module, built from a schema IR (a versioned JSON description of your tables, nested types and
sync profiles). Turn it on with any of these options:

| Option                | Default         | Description                                                                                                                                                                                             |
| --------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaIR`            | —               | Path to write the schema IR (`.json`). Set it whenever you generate `swift` or `kotlin`: it is the baseline that keeps generated type names stable and lets a regeneration warn about breaking changes. |
| `swift`               | —               | Directory of the Swift package to generate.                                                                                                                                                             |
| `swiftModule`         | `HarperModels`  | The Swift module (and target) name.                                                                                                                                                                     |
| `swiftRuntime`        | —               | A Swift module that already has the runtime types. The generated models import it, and the package gets no copy of its own (see [Sharing the Swift runtime](#sharing-the-swift-runtime)).               |
| `swiftRuntimePackage` | —               | Where that module's package is: a path from the generated package's directory, or a git URL and version (`https://…/runtime.git@1.2.0`). Needed with `swiftRuntime`.                                    |
| `kotlin`              | —               | Directory of the Kotlin module to generate.                                                                                                                                                             |
| `kotlinPackage`       | `harper.models` | The Kotlin package.                                                                                                                                                                                     |
| `syncProfiles`        | —               | Path to a `sync.yaml` describing sync profiles; edits regenerate without a restart.                                                                                                                     |
| `contract`            | —               | Path to a `harper-contract.yaml` that narrows the generated models to the fields the app uses (see [Client contracts](#client-contracts)); edits regenerate without a restart.                          |

```yaml
'@harperfast/schema-codegen':
  package: '@harperfast/schema-codegen'
  schemaIR: 'client/harper-schema.json'
  syncProfiles: 'sync.yaml'
  swift: 'ios/HarperModels'
  kotlin: 'android/harper-models'
  kotlinPackage: 'com.example.harper'
```

Each table becomes a Swift `struct` and a Kotlin `data class` with one typed property per attribute,
`_version` (the record's version), and — unless the table is `@sealed` — `_extra`, which keeps
attributes the schema does not declare so they survive a round trip. Every model also has a nested
`New` (insert body) and `Patch` (patch body) type, and a schema descriptor for the device's SQLite
replica. For the `Order` table of a schema like this:

```graphql
type Order @table @export {
	id: ID @primaryKey
	customerId: ID @indexed
	status: String @indexed
	amount: Float
	points: Float @computed(from: "Math.round((amount || 0) * 10)")
}
```

```swift
import HarperModels

var order = try Order(row: row, version: version) // row: HarperRow, e.g. [String: HarperValue]
order.status = "closed"
let body = try order.encodeUpsertRow()             // PUT body: key, writable attributes, _extra
let patch = Order.Patch(status: "closed", clear: [.amount]).encodeRow()
```

```kotlin
val order = Order.decode(row, version)
val patch = Order.Patch(status = "closed", clear = setOf(Order.Patch.Field.amount)).encodeRow()
```

How Harper types map, and why, is recorded in [docs/design/client-codegen.md](docs/design/client-codegen.md):

| Harper         | Swift                     | Kotlin                    |
| -------------- | ------------------------- | ------------------------- |
| `ID`, `String` | `String`                  | `String`                  |
| `Int`          | `Int`                     | `Int`                     |
| `Long`         | `Int64`                   | `Long`                    |
| `Float`        | `Double`                  | `Double`                  |
| `BigInt`       | `HarperBigInt`            | `java.math.BigInteger`    |
| `Boolean`      | `Bool`                    | `Boolean`                 |
| `Date`         | `Date`                    | `java.time.Instant`       |
| `Bytes`        | `Data`                    | `ByteArray`               |
| `Blob`         | `HarperValue?`, read-only | `HarperValue?`, read-only |
| `Any`          | `HarperValue`             | `HarperValue`             |
| `[T]`          | `[T]`                     | `List<T>`                 |
| nested type    | generated `struct`        | generated `data class`    |

Attributes are optional unless they are the primary key, server-managed (`@createdTime`,
`@updatedTime`), or declared non-null (`String!`). Computed attributes are read-only and optional;
relationships are not stored on the model. A table with a `Blob` attribute cannot be replaced in full
(`encodeUpsertRow` throws), because a client has no way to send a blob back yet; use a patch. A
`Blob` is always optional on the model, since sync does not deliver blob content; declaring one
required (`Blob!`) makes client inserts into its table fail, and generation warns about it.

The generated Swift package needs Swift 5.9 (iOS 13, macOS 10.15); the Kotlin module targets the JVM
and needs Android API 26 (or core library desugaring) for `java.time`. `Package.swift` and
`build.gradle.kts` are created once and then left to you; the sources are regenerated.

### Sharing the Swift runtime

By default the Swift package includes its own copy of the runtime types the models are built on
(`HarperRecord`, `HarperValue`, `HarperTableSchema`, …). A Swift library that takes your models can't
use that copy, since every app generates its own module. If the library has the runtime types
itself, point the models at it:

```yaml
'@harperfast/schema-codegen':
  package: '@harperfast/schema-codegen'
  swift: 'ios/HarperModels'
  swiftRuntime: 'SharedRuntime' # the module to import
  swiftRuntimePackage: '../SharedRuntime' # from ios/HarperModels; or 'https://…/runtime.git@1.2.0'
```

The generated sources then import `SharedRuntime`, `HarperRuntime.swift` isn't generated, and a new
`Package.swift` depends on the package's product of the same name. The module must declare
everything this version of schema-codegen's
[`HarperRuntime.swift`](utils/client/runtime/HarperRuntime.swift) does, as `public`.

`Package.swift` is created once, so `swiftRuntimePackage` only decides what it says then: to move to
another version later, edit the file. If you turn this on for a package you have already generated,
add the dependency to its `Package.swift` and delete its `HarperRuntime.swift`; generation warns
about both.

### Client contracts

Every generated package carries a contract manifest, `harper-contract-manifest.json`, at its root: the app
id, platform, build, schema hash and the version of schema-codegen that wrote it (`generator`); per
table, the fields the client reads, the fields it can filter and sort on (indexed), and the fields it
can write, each read field with its IR type; and the [sync profile functions](#sync-profiles) the
client calls (`functions`, sorted). Its `hash` is exposed as `HarperSchema.manifestHash` (Swift) and
`HarperSchema.MANIFEST_HASH` (Kotlin), so the app can tell the server exactly which fields and
functions it depends on.

Without a contract file the client depends on every field of every generated table, resolved into
an explicit list when it is generated: a field the server adds later is not part of a build already
shipped. A `harper-contract.yaml` narrows that selection:

```yaml
app: com.example.shop # recorded in the manifest
build: '1.4.0 (212)' # optional, quoted; --build on the CLI overrides it
select:
  Product: [title, price] # only these fields
  Order: '*' # every field the table has when the client is generated
  analytics.Event: [kind] # database.Table outside the default database, or when a name is ambiguous
functions: [spendSummary] # optional: the sync profile functions the client calls
```

Tables not listed are not generated; leave `select` out to select everything (an empty `select`
is an error). Models, `New` and `Patch` bodies then hold only the selected fields, plus the primary
key and the attributes a selected `@computed` attribute is computed from — nothing else, so a
change to a sync profile on the server never adds or removes a field. Attributes the contract
leaves out are dropped when decoding and never sent back. Because the client never holds them:

- a table that omits a writable attribute cannot be replaced in full (`encodeUpsertRow` throws), so
  write it with a patch;
- a field whose value embeds such a narrowed table (directly, in a list or in a nested type) is
  read-only on the client, with a warning, since writing it would erase the embedded record's
  omitted fields. Select the embedded table with `'*'` to write it.

A sync profile covering a table the contract does not select is left out, with a warning. Selecting
an unknown table or field, a relationship, or a field that embeds a table the contract does not
select is an error, and nothing is regenerated.

`functions` lists the functions the client calls; leave it out, or write `[]`, when it calls none.
Each must be declared by a sync profile the client keeps: one whose every table the contract
selects. Calling a function no profile declares, or one whose profile the contract leaves out, is an
error. The manifest lists the functions but not what they read: the server owns their reads, which
can change without changing the build.

A manifest that lists functions is `manifestVersion` 2, which schema-codegen 2.3.0 and earlier
refuse rather than ignore its functions. A manifest that lists none stays version 1, as every
manifest was before, and keeps its hash.

The manifest hash is the SHA-256 of the canonical JSON (keys sorted) of the manifest's
`{ manifestVersion, irVersion, tables, types, functions }`, with `functions` sorted and left out
when the client calls none, so a manifest without functions hashes as it did before functions were
listed. It stays the same across regenerations while nothing the client selected or calls changes, and does
not depend on the app, platform, build or generator, so builds that depend on the same fields and
call the same functions share it. A build that calls a different set of functions gets its own
hash. A field the server adds to a table listed field by field, or to a table the contract does not
select, leaves it unchanged. Tables selected with `'*'` and nested types are selected whole, so a
field added to one of them is part of the next generation and changes the hash.

### Deprecated fields

An attribute declared `@deprecated(reason: "...")` (with an optional `sunset` date) is annotated in
every output: Swift `@available(*, deprecated, message:)`, Kotlin `@Deprecated(...)`, and a
TypeScript `/** @deprecated */` doc comment, so the compiler warns wherever the app reads or writes
it. The generated code itself compiles without warnings. Initializer and `copy` arguments carry no
annotation, so passing a deprecated field there does not warn. Deprecation does not change any
schema or manifest hash.

### Sync profiles

A `sync.yaml` declares which tables replicate to devices, scoped to the rows each device may see:

```yaml
profiles:
  storefront:
    retention: 14d # how long a device may stay offline and still catch up
    tables: [Product]
  my-orders:
    direction: pull # pull (default), push or bidirectional
    retention: 30d
    scope:
      customerId: $token.sub # a token claim; $user.<field> reads the user record
    tables: [Order]
  regional:
    tables:
      Store:
        database: retail
        scope: { region: [us-east, us-west] } # literal values; a list means "any of"
  orders-by-status:
    scope:
      status: $param.status # a value the client chooses when it connects
    tables: [Order]
```

Profiles fail closed: a profile with any error — an unknown table or attribute, a mistyped key, an
invalid value — is left out entirely and reported, so a typo can never widen a scope to every row.
Scoping by an attribute without `@indexed` works but logs a warning.

A `$param.<name>` scope takes its value from the client when it connects, such as the order
status a screen lists. Its name is an identifier, and never one every object already has, such as
`__proto__` or `constructor`. The client picks the value, so a parameter narrows what a device
syncs but does not limit what it may see: pair it with a `$token` or `$user` condition when the
rows are private.

A profile can also declare the functions it ships to clients, with the fields each one reads. Only
the declaration lives in `sync.yaml`; the function's source does not:

```yaml
profiles:
  my-orders:
    retention: 30d
    scope:
      customerId: $token.sub
    tables: [Order]
    functions:
      spendSummary:
        reads:
          Order: [customerId, amount] # a table the profile syncs: its fields the function reads
      ping:
        reads: {} # a function that reads nothing still declares it
```

A function is named by an identifier and reads only the profile's own tables, by name or as
`database.Table`, and only their stored attributes, listed by name. Every function must declare
`reads`. Function declarations fail closed like the rest of a profile: an unknown key, a table the
profile does not sync, an unknown field, a relationship, `'*'`, an empty field list or a function
without `reads` leaves the whole profile out, with an error naming the function. Clients name the
functions they call in their [contract](#client-contracts).

### Schema hashes and compatibility

The IR records a SHA-256 hash of each table's wire and storage contract, of the whole schema, and of
the tables in each sync profile (the value a device sends when it connects). When a regeneration
would break clients built from the previous IR — for example, a changed attribute type, a removed
table, a new required attribute, or a new computed attribute or relationship on a table that is not
`@sealed` (older models keep it in `_extra` and send it back, which the server rejects) — the
component logs which changes break reads, writes or the device's storage. To enforce this in CI,
compare two IR files with the CLI; an IR file whose hashes do not match its contents is refused.

### Contract checks

Two CLI commands check contract manifests in CI: `contract check` in the app's pipeline, and
`schema check` in the server's.

**`contract check`** checks one or more manifests (a manifest file, or a generated package
directory that holds one) against the schema IR the app will meet:

```bash
npx @harperfast/schema-codegen contract check ios/HarperModels android/harper-models --ir client/harper-schema.json
```

It fails (exit 1) when a manifest selects:

- a table or field the schema no longer has, or a field whose type changed;
- a field the client requires that the schema may now leave out, or a field it can write that is
  no longer writable;
- a field past its `sunset` date, or whose `sunset` is not a `YYYY-MM-DD` day. Dates are UTC
  days: a field fails the day after its sunset. Use `--date YYYY-MM-DD` to judge sunsets against
  another day, such as a planned release date.

It also fails when a manifest calls a function that no sync profile the build keeps declares any
more (`FUNCTION_MISSING`). A build keeps the profiles whose every table it selects, so a function
moved to a profile that covers a table the build does not select counts as missing.

A deprecated field whose sunset has not passed is a warning that gives the reason and the sunset
date, and so is a field required on insert that a client can write the table without, since its
inserts are rejected, and a field the client filters on that is no longer indexed. A manifest whose hash does not match its contents also fails, because it was edited after
generation. `--json` prints every finding with a stable `code`.

**`schema check`** classifies a schema change against the contracts still in use: it takes the
current IR and the proposed one, like `diff`, and a source of live contracts:

```bash
npx @harperfast/schema-codegen schema check previous-schema.json client/harper-schema.json --against contracts/
```

`--against` takes:

- a directory: every contract manifest under it (each `harper-contract-manifest.json`, and any
  other `.json` file that is one) counts as live. Every `.json` file under it must parse, so a
  corrupt manifest fails the check rather than dropping a build; `node_modules`, dot-files,
  dot-directories and `tsconfig`/`jsconfig` files are skipped. Manifests with the same contents
  share a contract;
- a JSON file, or a `file:` or `http(s):` URL, holding a registry of contracts in this read format:

  ```jsonc
  [
  	{
  		"hash": "<manifest hash>",
  		"manifest": {}, // the harper-contract-manifest.json
  		"builds": [
  			{
  				"app": "com.example.shop",
  				"platform": "swift",
  				"build": "1.4.0 (212)",
  				"publishedAt": "<ISO 8601>",
  			},
  		],
  		"liveDevices": 1204, // null when unknown
  		"lastSeen": "<ISO 8601>",
  		"status": "active", // or "retired"
  		"reasonCode": null, // why a contract was retired: a stable code...
  		"reason": null, // ...and its English text
  	},
  ]
  ```

  A registry contract is live unless its `status` is `retired`, or devices have used it but none
  is counted now (`liveDevices` is 0 and `lastSeen` is set). A contract no device has sent yet
  stays live, since a build's contract is published before the build ships. The check fails
  (exit 2) rather than pass a change on a registry it cannot trust: an empty one, or an entry whose
  manifest does not hash to its `hash`.

  An `http(s):` registry is sent the `SCHEMA_CODEGEN_REGISTRY_AUTHORIZATION` environment variable,
  when set, as its `Authorization` header, so credentials stay out of the command line and the URL.
  It is sent only over `https:` or to a loopback address:

  ```bash
  SCHEMA_CODEGEN_REGISTRY_AUTHORIZATION="Basic $(printf '%s' "$REGISTRY_USER:$REGISTRY_PASSWORD" | base64)" \
    npx @harperfast/schema-codegen schema check previous-schema.json client/harper-schema.json --against https://registry.example.com/ContractRegistry
  ```

Each change `diff` reports is judged against what each live contract selects:

- **safe**: it touches nothing a live contract selects, or touches it compatibly (an added
  optional field, a new index);
- **safe with a shim**: a selected field was renamed or retyped, and the old field stays as
  `@deprecated @computed(from: "...")` over its replacement, so clients that read it keep working.
  A computed attribute rejects writes, so the shim is breaking for a contract that can write the
  field. A computed field counts as possibly missing unless its expression only names another
  required field (`title`, `this.title` or `this['title']`), so a required field stays required
  through a shim over a required replacement, but not through one like `title ?? ''`;
- **breaking**: a live contract selects what the change removes or breaks. Removing a selected
  field is breaking even when the field is optional, because the clients that select it lose its
  data. A breaking change lists the devices (from a registry) and the builds it breaks.

Sync profiles are judged by the contracts that keep them (that select every table a profile
covers). These changes name the `profile` or `function` instead of a table:

- `profileRemoved`: a profile of the current schema that the proposed one does not have, because it
  was removed or is left out for errors (such as a function that reads a removed field). It breaks
  (`breaks sync`) every live contract that keeps it, whether or not the contract calls its
  functions.
- `functionRemoved`: a function that some profile stops declaring. It breaks (`breaks call`) a live
  contract that calls it when a profile the contract keeps declared it before and none does now, so
  moving a function to a profile that covers a table the contract does not select breaks the
  contract too.

A nested type is selected whole, so a change inside one is judged by whether a contract reaches
that type from the changed table. A new required field, or a field that becomes required, breaks
every contract that writes the table, and a field that can no longer be written (such as one whose
nested type gains a Blob) breaks every contract that writes it.

```text
breaking: 2 changes checked against 2 live contracts
breaking: data.Product.name removed
  for 1,204 devices on builds com.example.shop 1.0 (swift, kotlin)
    4a995437f28e breaks read: it selects this field
safe: data.Product.title added
```

Dropping the index on a field a live contract filters on is safe for decoding, but is reported as
a warning naming the builds that filter on it. The command exits with 1 when any change is
breaking; `--json` prints the full report, warnings included. To remove a
field, deprecate it with a `sunset` date, keep it as a shim if it is being replaced, and remove it
once `schema check` reports the removal as safe: no live contract selects it any more.

### CLI

The `schema-codegen` command generates client packages from an IR file, without a running Harper:

```bash
npx @harperfast/schema-codegen generate-client --ir client/harper-schema.json --swift ios/HarperModels --kotlin android/harper-models --kotlin-package com.example.harper
```

Add `--contract harper-contract.yaml` to narrow the packages, and `--build <id>` to record the
build in their manifests.

```bash
npx @harperfast/schema-codegen diff previous-schema.json client/harper-schema.json --fail-on read,write
```

`diff` exits with 1 when the change breaks any of the listed axes (`read`, `write`, `storage`; all
three by default), and `--json` prints the full report. `contract check` and `schema check` are
described in [Contract checks](#contract-checks). Every command exits with 2 on a usage or input
error.

## Development

To use this in an application, first link it:

```bash
git clone git@github.com:HarperFast/schema-codegen.git
cd schema-codegen
npm link
```

Then cd to your awesome application you want to test this with:

```bash
cd ~/my-awesome-app
npm link @harperfast/schema-codegen
```
