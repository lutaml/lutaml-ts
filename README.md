# lutaml

TypeScript/Node.js runtime for the LML cross-language schema
([LML contract](https://github.com/lutaml/lutaml/blob/main/docs/_references/lml-contract.adoc)):
strict LML document and bundle validation, deterministic TypeScript model and
codec generation (JSON, YAML and XML), exact-value helpers, artifact manifest
generation and verification, and the `lutaml` CLI.

Requires Node.js 22 or newer. The package is ESM and has no Ruby dependency to
build, test or consume. Installing fetches the `moxml-ts` git dependency (used
by generated XML codecs), so installation needs GitHub access; CI supplies
`GH_TOKEN` for its `prepare` script. Ruby is needed only to regenerate the
committed Ruby oracle vectors.

```sh
npm ci
npm test
npm run build
npm pack --dry-run
```

`npm test` runs the TypeScript typecheck, the Vitest suite (LML goldens, JSON,
YAML and XML oracle replays, generator, artifacts, CLI and cross-runtime
conformance vectors) and the original Node test-runner compatibility suite.
CI runs the same checks on Node.js 22 and 24, plus the artifact conformance
workflow that verifies generated output with Ruby's `ArtifactVerifier`.
Dependency versions are pinned in `package.json`; `package-lock.json` pins the
`moxml-ts` git dependency. The package exports ESM JavaScript and TypeScript
declarations from `dist`.

## Validation API

The original parsed-JSON validator remains available as `validateBundle`:

```ts
import { validateBundle, ValidationError } from "lutaml";

try {
  const validated = validateBundle(bundleData, {
    expectedChecksum: trustedBundleChecksum,
    expectedModelChecksums: trustedModelChecksums,
    supportedCapabilities: ["json", "xml"],
  });
  console.log(validated.checksum, validated.modelChecksums);
  // validated.bundle is an independent, deeply frozen snapshot.
} catch (error) {
  if (!(error instanceof ValidationError)) throw error;
  console.error(error.reason, error.model_id, error.location, error.detail);
}
```

`bundleData` is a parsed plain JSON object. Parsing text (including detecting
repeated JSON object keys before they are discarded by a parser) belongs to the
caller. The validator checks:

- Exact bundle and model versions, stable `Model@register` identities, duplicate
  model names and attributes, and sorted unique roots and capabilities.
- Graph closure for roots, model/value types, discriminator targets, mapping
  targets, and model-choice members. Ruby export resolves imports and references
  into the closed model graph before emitting the bundle.
- Declared mapping and model-choice capabilities, plus availability on the
  consuming target. Missing capabilities raise `capability_missing`.
- Canonical SHA-256 bundle and full-model digests. Bundle identity excludes only
  top-level provenance; all other data and declaration-array order are covered.
  Incorrect expected digests raise `checksum_mismatch`.
- Neutral JSON values, safe structural integers, valid Unicode, and bounded
  nesting. Exact values remain strings, without conversion through floating point.

All options are optional. Without checksum pins, validation computes identity
but cannot detect changes relative to an earlier export. Supply trusted external
pins to detect tampering. `expectedModelChecksums` verifies every supplied entry;
it need not name every model. Default target capabilities are `json`, `xml`,
`yaml`, `toml`, and `model.choices.v1`. A caller can provide its own capability list.
These describe bundle declarations.

For byte input, Ruby-matching validation and graph identity use `loadBundle`,
`loadDocument` and `loadManifest`; they read JSON and safe YAML, refuse unsafe
or ambiguous input, and expose the full contract error codes. The compatibility
`emitModels`/`modelNames` API from the original package scaffold is also
preserved; new code should use `generateModels`, `generateJsonCodecs`,
`createKeyValueEmitter`, `createXmlEmitter`, `generateArtifacts` and
`verifyArtifacts`.

## Runtime surface and parity boundary

The full runtime surface is documented in
[`docs/runtime-surface.md`](docs/runtime-surface.md), with the complete list of
runtime exports mapped to vectors in `test/conformance/surface.json`. In brief:

- **LML validation and identity:** `loadBundle`, `loadDocument`, `loadManifest`,
  canonical JSON, bundle/model SHA-256 digests, Ruby float formatting, exact
  integer/decimal/rational helpers (`lutaml/exact` subpath).
- **Generation:** `generateModels` / `generateModelsWith` emit static TypeScript
  classes, validators, constructors, explicit model-choice validation,
  `custom_initialize` stubs and typed hooks; `generateJsonCodecs`,
  `createKeyValueEmitter`, `createXmlEmitter` emit JSON, YAML and XML codecs.
- **Artifacts and CLI:** `generateArtifacts` writes deterministic,
  checksummed source files with `manifest.json` and `manifest.sha256`;
  `verifyArtifacts` checks the pinned digest, file digests and the directory
  contents; `lutaml generate`, `lutaml verify` and `lutaml check-version` expose
  the same operations.
- **JSON codecs** consume `portable-exact-json-v1` (exact integers, decimals,
  rationals and floats as strings; JSON numbers, duplicate keys and inexact
  numbers are refused). Ruby's ordinary `to_json` (`ruby-native-v1`) is refused
  by design; export portable text with `Lml.portable_json`.
- **YAML codecs** delegate parse/stringify to a caller-supplied YAML library;
  parity is the parsed tree, key order and model data, not Psych's bytes.
- **XML codecs** run on the pinned `moxml-ts` facade. Parity is XML tree and
  model-data equality, not byte equality with Ruby's pretty-printed XML.
  DOCTYPE, >255 attributes, malformed XML, unbound prefixes and duplicate
  attributes are refused by name. CDATA, comments, processing instructions,
  ordered/mixed content, `any_attribute` and hooks are supported as documented
  in [`docs/serialization-hooks.md`](docs/serialization-hooks.md) and
  [`docs/xml-capabilities.md`](docs/xml-capabilities.md).
- **Not provided:** TOML/INI codecs, LML text (`.lml`) compiler and includes,
  live graph kernel/path lenses, grammar pipeline, canonical equivalence and
  WASM binding. These remain in `lutaml-rs`, `lutaml-py` or Ruby.

Cross-runtime conformance uses the shared `core-v2` LML package (vendored
byte-identical at `test/fixtures/lml_conformance/core`; TypeScript's required
profile is `portable-exact-json-v1`), Ruby-generated JSON/YAML/XML oracles, the
shared exact-value and float vectors, and the artifact digest verified by Ruby's
`ArtifactVerifier` in `.github/workflows/conformance.yml`. See
[`docs/runtime-surface.md`](docs/runtime-surface.md) for every vector set and
the per-runtime boundary against `lutaml-rs` and `lutaml-py`.

## Fixtures and regeneration

The `validateBundle` fixtures are generated by `Lutaml::Model::Lml.export_bundle`
from Ruby model declarations in `test/fixtures/generate.rb`. Their provenance
records the producer revision; checksums and canonical bytes come directly from
Ruby. They include a valid graph with a named value type, Unicode/default data,
a tampered graph, and a graph missing its XML capability. To regenerate all
fixture JSON (never edit the generated files by hand), use a checkout of
`lutaml` with its dependencies installed, at the revision in
`test/fixtures/valid.json`:

```sh
ruby -I /path/to/lutaml/lib test/fixtures/generate.rb
npm test
```

The cross-runtime oracle vectors have their own generators and pinned
provenance: `test/json/oracle/generate.rb`, `test/yaml/oracle/generate.rb` and
`test/xml/oracle/generate.rb`. The shared LML core package is copied
byte-identical from `lutaml/lutaml` `spec/fixtures/lml_conformance/core`; its
hash is pinned in `test/conformance/surface.json`.

## Scope and ecosystem

This package provides LML validation, TypeScript generation and codecs for
Node and browser-compatible generated code. The full LutaML modelling and
serialization runtime lives in the Ruby gem
[`lutaml`](https://github.com/lutaml/lutaml); the Rust engine and its Python
bindings live in [`lutaml-rs`](https://github.com/lutaml/lutaml-rs) and
[`lutaml-py`](https://github.com/lutaml/lutaml-py). A cross-runtime
compatibility matrix is maintained in the `lutaml` repository at
[`docs/runtime-matrix.adoc`](https://github.com/lutaml/lutaml/blob/main/docs/runtime-matrix.adoc).

Historical pilot notes for the generated MathML/UnitsML/Uncertainty/Conversions
targets are in [`docs/mml-pilot.md`](docs/mml-pilot.md); those numbers are
historical snapshots, not fresh conformance evidence.
