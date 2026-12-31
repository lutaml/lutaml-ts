# Usage recipes

These recipes show the supported TypeScript runtime surfaces with working
calls. The complete export list and parity boundary are in
[`runtime-surface.md`](runtime-surface.md); contract export, signature and
receipt details are in [`contract-and-signing.md`](contract-and-signing.md).

## Validate a bundle or document without a checksum pin

```ts
import { loadBundle, loadDocument, bundleChecksum } from "lutaml";
import { readFileSync } from "node:fs";

const bundle = loadBundle(readFileSync("bundle.json"), "json");
const checksum = bundleChecksum(bundle);
const document = loadDocument(readFileSync("model.json"), "json");
console.log(checksum, document.version, document.checksum);
```

`loadBundle`, `loadDocument` and `loadManifest` reject duplicate JSON keys,
unsafe or ambiguous YAML, lone surrogates, excessive nesting and unsupported
versions with `LmlError`. Read `error.info.reason`, `location` and `detail` to
classify a refusal.

## Pin a bundle checksum and verify an artifact directory

```ts
import { verifyBundleChecksum, verifyArtifacts } from "lutaml";
import { readFileSync } from "node:fs";

const digest = verifyBundleChecksum(readFileSync("bundle.json"), "json", trustedBundleChecksum);
verifyArtifacts({ root: "generated", expectedSha256: trustedManifestDigest, lmlChecksum: digest });
```

`verifyBundleChecksum` raises `checksum_mismatch` unless the canonical bundle
identity equals the pin. `verifyArtifacts` checks the canonical manifest
digest, optional pins, every listed file, exact case paths, symlinks and
special files, and refuses unlisted files.

## Generate models and JSON/YAML codecs and check them in CI

```sh
lutaml generate bundle.json --bindings bindings.json --format json --format yaml --out src/generated
lutaml generate bundle.json --bindings bindings.json --format json --format yaml --out src/generated --check
lutaml verify artifacts src/generated --expected-sha256 "$(cat src/generated/manifest.sha256)"
```

The same output comes from `generateArtifacts({bundleBytes, bundleFormat,
bindings, formats})` in code. Output is byte-identical for identical input and
does not depend on the JavaScript toolchain. A non-empty staging directory or
missing binding refuses by name.

## Decode portable-exact JSON and keep exact numbers

```ts
import { createKeyValueEmitter, generateModelsWith } from "lutaml";

const files = generateModelsWith(bundle, bindings, [
  createKeyValueEmitter("json", { contractsModule: "lutaml" }),
]);
```

Generated JSON codecs consume `portable-exact-json-v1` only. Integer, decimal,
rational and float values travel as exact strings; JSON numbers, duplicate
keys and inexact values are refused. Ruby's ordinary `to_json`
(`ruby-native-v1`) is refused by design; export portable text with
`Lml.portable_json`. Exact bindings are supplied through `lutaml/exact`:

```ts
import { parseInteger, parseDecimal, decimalLexical, rational, rationalToDecimalString } from "lutaml";
import { parseDecimal as parseExactDecimal, formatDecimal } from "lutaml/exact";

parseInteger("9007199254740993"); // 9007199254740993n
decimalLexical(parseDecimal("1.50")); // "1.50"
rationalToDecimalString(rational(1n, 8n)); // "0.125"
formatDecimal(parseExactDecimal("0.10")); // "0.10"
```

A rational whose reduced denominator has a prime factor other than 2 or 5 has
no finite decimal expansion and raises `nonterminating_rational`; nothing is
rounded.

## Decode an older wire record with evolution steps

```ts
import { applyEvolution, wireDrop, wireMerge, wireRename } from "lutaml";

const steps = [
  wireRename("author", "creator"),
  wireMerge(["first_name", "last_name"], "full_name", (...parts) =>
    parts.filter(Boolean).join(" ")),
  wireDrop("first_name", "last_name", "deprecated_field"),
];

const oldWire = { author: "Ruth", first_name: "Ada", last_name: "L", deprecated_field: "x" };
const current = applyEvolution(oldWire, steps);
// { creator: "Ruth", full_name: "Ada L" }
```

Steps run in declaration order over a deep copy; the caller's object is not
mutated. `wireMove(from, "meta.name")` or `wireMove(from, ["meta", "name"])`
relocates a key into a nested object, and `wireMerge(keys, to)` without a
function merges plain objects shallowly. Ruby's `evolution from:` blocks are
closures and do not travel in LML bundles; these declarative wire steps are
the TypeScript equivalent.

## Read a data path from a decoded record

```ts
import { parsePath, resolvePath, pathStepLabel } from "lutaml";

const data = { address: { city: "Oslo" }, tags: ["a", "b"], "a.b": "dotted" };
resolvePath(data, "address.city"); // "Oslo"
resolvePath(data, "tags.1"); // "b"
resolvePath(data, "a\\.b"); // "dotted"
parsePath("@children[0]").steps.map(pathStepLabel); // ["children", "index:0"]
```

`parsePath` follows the shared `ruby_path_parity.json` syntax: `.` separates
segments, `[n]` and numeric segments are collection indices, `\` escapes, and
`@children`, `@links` and `@residue` are live-graph selectors. `resolvePath`
reads own attributes and array indices from plain data or generated model
instances and refuses missing or mistyped steps with `PathError` codes.
Structural selectors parse but resolve with `unsupported_path`: the live
graph kernel is not provided by this package.

## Export agent contracts from a bundle

```ts
import {
  contractIdentity,
  exportJsonSchema,
  exportMcpTools,
  exportOdcsContract,
  loadBundle,
} from "lutaml";

const bundle = loadBundle(readFileSync("bundle.json"), "json");
const identity = contractIdentity(bundle, { schemaProfile: "strict" });
const schema = exportJsonSchema(bundle, { profile: "strict", schemaId: "urn:example:schema" });
const tools = exportMcpTools(bundle);
const contract = exportOdcsContract(bundle, { profile: "strict", id: "example-contract" });
```

The strict JSON Schema describes the `portable-exact-json-v1` wire form;
`profile: "permissive"` additionally accepts JSON numbers for exact numeric
positions. MCP tools carry `inputSchema`, `outputSchema` and the contract
identity in `_meta`. ODCS output validates against the ODCS v3.2 JSON Schema
and records LML metadata in `customProperties`. Mappings that use hooks,
`root_mappings`, `child_mappings` or `polymorphic_map`, unsupported builtins
and unbound facets refuse by name rather than producing misleading schemas.
The CLI exposes the same exports:

```sh
lutaml export json-schema bundle.json --profile strict --out schema.json
lutaml export mcp bundle.json --out tools.json
lutaml export odcs bundle.json --root Example::Order@default --out contract.odcs.json
```

## Sign a bundle and verify it without embedding keys

```ts
import { readFileSync, writeFileSync } from "node:fs";
import { loadBundle, signBundle, signatureEnvelopeJson, verifyBundleSignature } from "lutaml";

const bundle = loadBundle(readFileSync("bundle.json"), "json");
const privateKey = readFileSync(process.env.LUTAML_SIGNING_KEY!);
const publicKey = readFileSync(process.env.LUTAML_VERIFY_KEY!);
const envelope = signBundle(bundle, privateKey, { keyId: "release-2026" });
writeFileSync("bundle.sig.json", signatureEnvelopeJson(envelope));
verifyBundleSignature(bundle, readFileSync("bundle.sig.json", "utf8"), publicKey);
```

`signBundle` and `signManifest` support Ed25519, ECDSA P-256 (`ES256`) and
RSA >= 2048-bit (`RS256`) keys supplied by the caller as PEM/DER or KeyObject
values. The signature covers the canonical bundle bytes without provenance
(the same bytes as `bundleChecksum`). Tampering with the bundle, the
signature or the envelope digest raises `checksum_mismatch`; malformed
envelopes, weak keys and wrong key types raise `invalid_document` or
`unsupported_format`. The CLI offers the same flow:

```sh
lutaml sign bundle bundle.json --key release-key.pem --key-id release-2026 --out bundle.sig.json
lutaml verify signature bundle bundle.json --signature bundle.sig.json --public-key release-key.pub.pem
```

## Record and verify a validation receipt

```ts
import { readFileSync } from "node:fs";
import { createValidationReceipt, verifyValidationReceipt, validationReceiptJson } from "lutaml";

const bytes = readFileSync("bundle.json");
const receipt = createValidationReceipt({ input: bytes, format: "json", kind: "bundle" });
writeFileSync("bundle.receipt.json", validationReceiptJson(receipt));
verifyValidationReceipt(readFileSync("bundle.receipt.json", "utf8"), {
  input: bytes,
  expectedLmlChecksum: trustedBundleChecksum,
});
```

A receipt records the input digest, kind, format, canonical `lml_checksum`,
result or first error, tool version and `receipt_digest`. Invalid input gives
a receipt with `result.valid: false`; it is not an exception. Verification
checks the digest and pins, and with `input` supplied it reruns validation and
refuses when the recorded result or identity no longer matches the bytes.
`validationReceiptJson(receipt)` can be signed with `signPayload` when an
external authenticity anchor is required. The CLI commands are `lutaml
receipt <kind> <input> [--out receipt.json]` and `lutaml verify receipt
receipt.json --input <input> --expected-lml-checksum <digest>`.

## Run the generated code in a browser

Generated model classes and JSON/YAML codecs import only relative modules and
the contract module; they have no Node built-in dependency. Bundle them with
the browser platform (for example `rolldown --platform browser --format
iife`) and execute them in the page or a Worker. The XML runtime imports
`moxml-ts` and needs that package bundled for the browser; the signing,
receipt and contract-export helpers use Node `crypto`, `fs` and `path` and are
intended for Node or a build/CI process. `npm run smoke:browser` verifies the
generated models and JSON codecs in a vm context with no Node globals.

## Check a fresh checkout and the publishable tarball

```sh
npm run check-lockfile
npm ci
npm test
npm run build
npm run smoke:browser
npm run smoke:clean-install
```

`smoke:clean-install` runs `npm pack`, installs the tarball into an empty
directory, imports `lutaml` and `lutaml/exact`, generates models, signs and
verifies a payload, compares the installed version with `package.json`, and
runs the CLI. CI runs the browser and clean-install smokes on Node 22
alongside the Node 22 and 24 test matrix; the release workflow runs the
lockfile check before install and the clean-install smoke before publishing
with provenance.

## Boundaries to remember

The package does not provide TOML or INI codecs, the LML text (`.lml`)
compiler and include resolver, the live graph kernel and editing operations,
the grammar pipeline, canonical equivalence (C14N, JCS, YAML diff), or a WASM
binding. XML parity is tree and model-data equality, not byte equality with
Ruby's pretty-printed output. Ruby-native JSON is not consumed; export
portable text with `Lml.portable_json`. The signing, receipt and contract
export helpers are Node-only; generated model and key-value codec code is
browser-safe. Ruby-only behaviors such as the model DSL, evolution closures,
`import_bundle` and live graph lenses have no TypeScript runtime counterpart
and are represented only by the explicit helpers and refusals documented in
[`runtime-surface.md`](runtime-surface.md).
