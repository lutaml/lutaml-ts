# TypeScript runtime surface and parity boundary

Status:: Living document; matches this package at the LML contract revision
cited in the README. Cross-runtime versions are tracked in `lutaml/lutaml`
`docs/runtime-matrix.adoc`.

The npm package `lutaml` is the TypeScript/Node runtime for the LML
cross-language schema. It validates LML documents and bundles, generates
static TypeScript models and codecs, provides exact-value helpers and artifact
verification, and ships a CLI. Ruby remains the reference producer of LML
bundles and goldens; Rust (`lutaml-rs`) and Python (`lutaml-py`) are the other
execution targets. This page states what the TypeScript package supports and
where it deliberately differs from those runtimes.

## Supported runtime surface

All runtime exports are enumerated with their cross-runtime vectors in
`test/conformance/surface.json`; `test/conformance/surface.test.ts` fails if an
export is added without a vector and test entry.

| Surface | Exports | Behaviour |
|---|---|---|
| Contract types and errors | `ABSENT`, `ERROR_CODES`, `LML_DOCUMENT_VERSION`, `LML_BUNDLE_VERSION`, `MANIFEST_VERSION`, `REPLAY_CORPUS_VERSION`, `LmlError`, `PACKAGE_NAME`, `checkDocumentVersion` | LML v2 documents in v1 bundles, v1 legacy document loading, manifest v1, replay corpus v1, choices v1. Structured `reason`, `model_id`, `location`, `detail` and JSON-pointer paths. |
| LML loading and identity | `loadBundle`, `loadDocument`, `loadManifest`, `bundleCanonicalJson`, `bundleChecksum`, `modelChecksum`, `rubyFloat`, `RawFloat` | Reads JSON and safe YAML without aliases, anchors or tags; refuses inputs that Ruby (Psych) and YAML 1.2 read differently, duplicate bundle keys, lone UTF-16 surrogates, excessive depth and non-neutral values. Canonical JSON and SHA-256 digests match Ruby. |
| Exact values | `parseInteger`, `formatInteger`, `parseDecimal`, `decimalLexical`, `decimalCanonical`, `canonicalDecimalString`, `compareDecimal`, `rational`, `rationalFromDecimalString`, `rationalToDecimalString`, `compare`, `equals`, `add`, `sub`, `mul`, `div`, `gcd`, `MAX_DECIMAL_DIGITS` | Arbitrary-precision integers and decimals (lexical form preserved) and bigint rationals. Non-terminating decimal expansion raises `nonterminating_rational`; no IEEE-754 intermediate is used. The `lutaml/exact` subpath exports `Decimal`/`Rational` bindings (`is*`, `parse*`, `format*`). |
| TypeScript model generator | `generateModels`, `generateModelsWith` | Emits deterministic `runtime.ts`, `models.ts` and `index.ts`: typed classes, static validators, constructors, apply-default provenance, explicit model `choices` validation, `custom_initialize` stubs and typed handwritten serialization hooks. Output compiles under strict `tsc`; no schema code is evaluated. |
| Key-value codecs | `createKeyValueEmitter`, `generateJsonCodecs`, `jsonEmitter`, `yamlEmitter` | Emits `json/` and `yaml/` codec modules (`codecs.ts`, `runtime.ts`, `index.ts`) with per-model `parse`/`stringify`/`decode`/`encode`, nil/empty/default render policies, polymorphism, unions of discriminator cases and hooks. JSON uses the strict `portable-exact-json-v1` reader/writer; YAML delegates parse/stringify to a caller-supplied YAML library. |
| XML codecs | `createXmlEmitter`, `xmlEmitter` | Emits `xml/` codecs over the pinned `moxml-ts` facade: namespace policies, aliases, ordered and mixed content (`__lml_content` tokens for elements, text, CDATA, comments and processing instructions, plus input attribute order), sequences/choices, scalar content, CDATA sections, catch-all `any_attribute` rules, polymorphic elements and XML hook handlers. |
| Artifacts and verification | `generateArtifacts`, `canonicalManifestJson`, `sha256Of`, `staleFiles`, `manifestChecksum`, `listArtifactFiles`, `verifyArtifacts`, `verifyBundleChecksum` | Generates models, codecs, `manifest.json` and `manifest.sha256` byte-identically from the same input; verifies canonical manifest digest, file digests, exact case paths, forbidden symlinks/FIFOs and extra or missing files; `staleFiles` supports `--check`. |
| CLI (`lutaml` bin) | `dist/cli.js` commands | `version`, `check-version`, `generate <bundle> --out <dir>` (`--format json|yaml`, `--bindings`, `--check`), `verify bundle|artifacts --expected-sha256`. |
| Compatibility validator and emitter | `validateBundle`, `ValidationError`, `emitModels`, `modelNames` | Preserved from the original package scaffold: parsed-JSON bundle validation with optional checksum pins, and a standalone `models.ts` interface/validator emitter using the Rust emitter's name normalization. Existing consumers keep this API; new code should prefer the full surface above. |

### Explicit model choices

The optional v2 `choices` declaration uses version 1, validation `explicit`,
and ordered groups (`min`, `max`, `format`, `members`). A null maximum is
unbounded. Members name one declared `attribute` or carry one nested `choice`.
Bundles must advertise `model.choices.v1`. Generated models expose explicit
validation; constructors and codecs defer group checks. Existing field/type
validation remains independent. Nested alternatives, false values, finite
collection batches, optional empty collections and XML render policies follow
the Ruby source algorithm. Unsupported metadata is refused. The source-produced
fixture records each construction, JSON read/write and XML read/write phase
separately; passing it establishes those cases, not full OMML or arbitrary
custom-value-type compatibility.

### Handwritten serialization hooks

Key-value and XML rules may carry hook names (`custom: {to?, from?}`); bodies
never travel in a bundle and no document code is evaluated. The generators emit
typed interfaces (`<Class>Hooks<S>`, `CodecHooks<S>`, `withHooks`) and XML
operation-scoped hook bindings for the consumer to implement. The full contract
is in [`docs/serialization-hooks.md`](serialization-hooks.md).

### Package and build facts

* Package name `lutaml`, ESM, Node.js 22 or newer, exports `.` and `./exact`.
* Runtime dependencies: `moxml-ts` (git dependency pinned to
  `lutaml/moxml-ts` `77d01eb8d5008666f894868bb80f617ce990b5a2`, package
  version 0.1.8) and `yaml` 2.9.1. Installing fetches the `moxml-ts` git
  dependency, which needs GitHub access; CI supplies `GH_TOKEN` for its
  `prepare` script.
* Generated code imports contract types from `"lutaml"` by default (the
  generators accept a `contractsModule` override). Exact value types bind
  through `"lutaml/exact"`.
* Ruby is not needed to build, test or consume the package. Ruby is needed
  only to regenerate the committed Ruby oracle vectors.

## Wire profiles and codec boundaries

* **JSON key-value codecs consume `portable-exact-json-v1` only.** Integers,
  decimals, rationals and floats travel as their exact decimal/lexical strings;
  JSON numbers are refused, duplicate object keys are refused, and integers
  beyond 2^53 keep full precision. Ruby's ordinary `to_json` writes the
  `ruby-native-v1` profile (numeric JSON and `BigDecimal` exponent spellings);
  it is refused, not coerced. Export portable text with Ruby's
  `Lml.portable_json` (the shared `ruby_portable_interop` fixture). Rust also
  consumes `portable-exact-json-v1`.
* **YAML codecs** use the caller's YAML parser/writer, so Psych's exact bytes
  are not claimed. Parity is the parsed YAML tree, key order and model data,
  checked against `test/yaml/fixtures/oracle.json` generated by Ruby `lutaml`
  0.12.73. Loaders (`loadBundle`, `loadDocument`, `loadManifest`) use the strict
  `yaml` parser and refuse anchors, aliases, tags and YAML-1.1/1.2 divergent
  scalars.
* **XML codecs** target the pinned `moxml-ts` facade. Parity with Ruby is XML
  tree and model-data equality; byte equality with Ruby's pretty-printed
  output is not claimed (see `docs/mml-pilot.md` for the historical MML pilot
  and its residual mismatch classes). DOCTYPE is refused before parsing because
  the dependency has no entity-expansion limit; elements with more than 255
  attributes are refused (byte counter limit in the wasm engine); malformed
  XML, undefined or semicolon-less references, unbound prefixes and duplicate
  attributes are refused by name. CDATA content containing `]]>`, comment text
  containing `--`, PI target `xml` and PI data containing `?>` are refused as
  `not_serializable`. XML hooks are asynchronous; the write hook receives a
  builder and writes the rule's whole output.
* **TOML and INI.** `toml` is part of the LML capability vocabulary and is
  accepted during bundle validation, but this package has no TOML or INI
  model/codec generator. No parity is claimed for them.

## Parity boundary against lutaml-rs and lutaml-py

The shared LML core conformance package (`core-v2`, vendored byte-identical at
`test/fixtures/lml_conformance/core`) declares `target_profiles` per runtime:
Ruby requires both `ruby-native-v1` and `portable-exact-json-v1`; Rust and
TypeScript require `portable-exact-json-v1`. The TypeScript test replays the
required `core-json-portable-exact` case, checks its model data and exact JSON
output, and records that the native profile cases (`core-json`,
`core-xml-tree`, `core-xml-bytes`, `core-json-invalid`) are outside the TS JSON
profile and are refused by the portable reader. The core index makes no XML
replay claim for TS; XML parity is covered by the Ruby XML oracle in this
repository instead.

| Area | lutaml-rs (0.1.x) | lutaml-py (0.1.x) | lutaml-ts (this package, 0.1.x) |
|---|---|---|---|
| LML JSON/YAML bundle + document validation | Shared contracts; portable runtime | `validate_bundle`, `validate_portable`, `PortableBundle.load`, `write_portable`, `Record.parse/serialize` | `loadBundle`, `loadDocument`, `loadManifest`, checksums, `validateBundle` compatibility API, strict safe YAML/JSON |
| Model generation | Rust model generator (`generate_models`), plan executor | `model_names`, `generate_models`, `generate_json_codecs` via Rust; dynamic classes from LML text (`compile`/`load`) | Static TypeScript files (`generateModels`), strict `tsc` output, choices, `custom_initialize`, hooks, key-value + XML codec emitters |
| JSON codec | Portable exact JSON profile; executable LML codecs | ModelCodec plans over the Rust engine | Generated `json/` codecs, `portable-exact-json-v1` only |
| YAML codec | LML tooling/transfers; LML text models support `from_yaml`/`to_yaml` | Pure-LML classes support `from_yaml`/`to_yaml` | Generated `yaml/` codecs; caller-supplied YAML library; data parity oracle |
| XML codec | LML XML transfer with source spans; opt-in `xml` feature | Pure-LML classes support `from_xml`/`to_xml` | Generated `xml/` codecs over `moxml-ts`; tree/data parity, no byte parity |
| TOML / INI | Built-in registry formats, TOML codecs | Pure-LML classes support `from_toml`/`to_toml` | Not provided |
| LML text compiler (`.lml` source, includes, schemas) | `parse_lml`, `lutaml_rs::lml::live`, schema generation | `lutaml.compile`, `lutaml.load` with require/include resolution and metadata | Not provided; consumes JSON/YAML LML documents and bundles only |
| Artifact manifest + verification + CLI | Artifacts module; shared manifest contract and Ruby `ArtifactVerifier` | `PortableBundle` serialization; no file-emitting artifact CLI | `generateArtifacts`, `verifyArtifacts`, `staleFiles`, `manifest.sha256`, `lutaml` CLI; Ruby `ArtifactVerifier` accepts generated artifacts |
| Live graph, path lenses, editing | `graph` kernel, `NodeView`, path lenses, `delta_put` | `Graph`, `NodeView`, `GraphError`, shared operation JSON | Not provided |
| Grammar pipeline / constrained generation | Optional `grammar` feature (parsanol) | Optional `grammar` feature bindings | Not provided |
| Canonical equivalence (C14N, JCS, YAML, diff) | Optional `canon` feature | Optional `canon` bindings | Not provided; canonical JSON/checksums for the LML contract only |
| WASM binding | Published WASM binding (`wasm` feature) | n/a | No WASM build in this package |

Against Ruby `lutaml` 0.12.x, this package consumes bundles exported by
`Lutaml::Model::Lml.export_bundle` (and legacy v1 `Lml.export`), validates them
with Ruby-matching error codes and checksums, and generates TypeScript targets.
It does not implement Ruby's model DSL, `import_bundle`/
`verify_materialization`, LML text compiler, `canon`, or grammar surface. XML
tree/data parity is the boundary; byte-for-byte Ruby XML output is not claimed.
Ruby's `ArtifactVerifier` is the external verifier for generated manifests.

## Cross-runtime conformance vectors

| Vector set | Location | Oracle / provenance |
|---|---|---|
| Shared LML core (`core-v2`) | `test/fixtures/lml_conformance/core/`, `test/conformance/core.test.ts` | `lutaml/lutaml` `spec/fixtures/lml_conformance/core` at `e8da9859c01dfe0634dd925493380293795aa9e3`; TS required profile `portable-exact-json-v1` |
| Exported surface index | `test/conformance/surface.json`, `test/conformance/surface.test.ts` | Every runtime export mapped to vectors and tests; vector files pinned by SHA-256; live checks for loaders, exact values, generators, artifacts and compatibility API |
| JSON codec oracle | `test/json/fixtures/oracle.json`, `test/json/oracle/generate.rb` | Ruby `lutaml` serializer outputs; exact cases, named refusals and stated strictness divergences |
| YAML codec oracle | `test/yaml/fixtures/oracle.json`, `test/yaml/oracle/generate.rb` | Ruby `lutaml` 0.12.73 at `e8da9859c01dfe0634dd925493380293795aa9e3`; data/key-order parity and round-trip |
| XML codec oracle + data | `test/xml/fixtures/oracle.json`, `test/xml/oracle/generate.rb`, `test/fixtures/ts_generated/` | Ruby `lutaml` outputs, MML/UnitsML/Plurimath/Conversions source-produced fixtures |
| LML validator and checksum goldens | `test/lml/fixtures/` | Ruby-generated v1/v2 canonical bytes, float vectors, R2 refusals, `ruby_portable_interop`; owned by `lutaml/lutaml` `spec/fixtures/lml_conformance` |
| Exact value vectors | `test/values/exact-vectors.json` | Ruby `BigDecimal#to_s('F')` / rational vectors |
| Artifact digest and Ruby verification | `test/conformance/expected-digest.txt`, `.github/workflows/conformance.yml` | Generated artifacts are regenerated twice, compared byte-for-byte, then verified by `lutaml/lutaml` `scripts/lml/verify_artifacts.rb` with a tamper control |
| Compatibility fixtures | `test/fixtures/*.json`, `test/fixtures/generate.rb` | Ruby `Lutaml::Model::Lml.export_bundle` bundle identity, tamper and capability cases |

Regenerate the Ruby-owned vectors only from the cited Ruby revision, then run
`npm test`. `npm test` runs the TypeScript typecheck, the Vitest suite
(including all oracle replays and the exported-surface index) and the original
Node test-runner suite.

## Refused or unsupported by name

* `double` and unsupported builtin/platform types: `unsupported_type`.
* Named value types and facets without a trusted binding: `missing_type_binding`.
* JSON `ruby-native-v1` numbers, duplicate keys and inexact numbers:
  `invalid_document`.
* DOCTYPE, >255 attributes, malformed XML, unbound prefixes, duplicate
  attributes, undefined or semicolon-less entity references: named refusals.
* Mapping features the emitters cannot reproduce faithfully (for example
  key-value `root_mappings`, `child_mappings`, `polymorphic_map`, unknown render
  policies, several rules on one attribute): `unsupported_mapping`.
* Imperative ordered-element callbacks: `imperative_element_order`; reserved
  member names: `reserved_member`; missing hook implementations:
  `custom_serialization`; non-terminating rationals: `nonterminating_rational`.
* A non-empty output directory with unlisted files, symlinks, FIFOs or
  unreadable entries: `invalid_document`; any digest mismatch:
  `checksum_mismatch`.
