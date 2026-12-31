# Agent contracts, canonical signatures and validation receipts

This page documents the contract-export, signing and receipt surface added for
the TypeScript runtime. Every helper derives its output from the LML bundle or
manifest declarations; no schema copy is maintained by hand and no key
material is embedded in a document.

## Contract identity

`contractIdentity(bundle, options?)` returns a frozen, versioned
`lutaml-contract-identity-v1` object:

| Field | Meaning |
|---|---|
| `format` | `lutaml-contract-identity-v1`. |
| `bundle_checksum` | Canonical SHA-256 of the bundle without provenance (`bundleChecksum`). |
| `profile` | Wire profile named by the identity; defaults to `portable-exact-json-v1`. |
| `schema_profile` | `strict` or `permissive` (see the JSON Schema section). |
| `generator_version` | `lutaml-ts/<package version>` by default, or the caller's override. |
| `roots` | Ordered `{model_id, model_checksum}` entries for the selected roots. |
| `contract_digest` | SHA-256 of the canonical JSON identity without this field, using UTF-8 sorted keys. |

`selectRoots(bundle, {root?, roots?})` resolves the selection order as one
explicit root, then an explicit root list, then the bundle roots. A root that
is not a model in the bundle is refused with `dangling_reference`.

The identity is embedded as `x-lutaml-contract` on exported JSON Schemas and
as `_meta["lutaml/contract"]` on MCP tools. ODCS carries the same object in
the top-level `customProperties` entry `lutamlContractIdentity`.

## JSON Schema 2020-12 export

`exportJsonSchema(bundle, options?)` returns a JSON Schema 2020-12 document
that is valid against the 2020-12 meta-schema and describes the wire form of
the generated key-value JSON codecs.

- A single selected root is exported as the root object schema with `$defs`
  containing every reachable model (keyed by model ID and referenced through
  JSON-Pointer-escaped `$ref` values). Multiple roots produce an `anyOf` of
  the root references. Recursive models resolve through `$defs`.
- Properties follow the JSON mapping rules. Every wire alias is listed as a
  property; a required attribute with several aliases emits an `allOf` entry
  with an `anyOf` of `required` alternatives because any alias satisfies the
  reader. Required attributes that have a default or `initialize_empty`
  collection are not in `required`, matching the constructor.
- Optional attributes accept `null` (`anyOf` with `{type: "null"}`); required
  attributes do not. `additionalProperties` is `true` because the key-value
  reader ignores unknown keys.
- Collections accept an array or a lone value, because the reader wraps a
  lone value; a lone value is permitted only when a one-item collection
  satisfies the declared bounds. Collection bounds are omitted for attributes
  owned by explicit model `choices`, whose collection checks are deferred by
  the runtime.
- Discriminated attributes and rules produce an `anyOf` of case branches
  (each intersecting the case model with a constant discriminator property)
  plus a base-model fallback that requires the discriminator to be absent.
  An unknown discriminator value therefore matches no branch, as the reader
  refuses it.
- Value types apply string facets (`min_length`, `max_length`, `length`,
  `pattern` wrapped as `^(?:...)$`), integer facet annotations and
  `enumeration`. Attribute-level `values` become an `enum` on the wire form.

### Profiles

The `strict` profile (the default) describes `portable-exact-json-v1`:
integers, decimals, rationals and floats are strings with their lexical
patterns, booleans and strings keep their JSON types, and `qname`, binary and
hash values use their declared shapes.

The `permissive` profile widens the exact numeric positions to JSON numbers as
well (`anyOf` of the portable string pattern and a JSON number). It exists so
a schema can describe Ruby-native JSON producers to agents and other
consumers. Generated TypeScript codecs still consume `strict` only; a
permissive schema does not change what the runtime reader accepts.

### Refusals and losses

The exporter refuses rather than emitting a misleading schema:

- serialized hooks (`custom`) and hook-only rules: `unsupported_mapping`;
- `root_mappings`, `child_mappings`, `polymorphic_map`, unknown rule keys,
  unknown render policies and duplicate wire keys: `unsupported_mapping`;
- a required attribute without a JSON rule: `unsupported_mapping`;
- `double`: `unsupported_type`; unknown builtins: `unknown_type`;
- a facet with no JSON Schema form: `missing_type_binding`, with the detail
  naming the `typeSchemas` entry that can supply a schema;
- an unsafe regex facet: `invalid_document`, using the generator's regex
  vetting.

Callers can supply `typeSchemas` keyed by `builtin:<name>` or a value type ID
to describe a custom binding's lexical form.

The following facts cannot be expressed in JSON Schema 2020-12 alone and are
documented in the schema as annotations:

- integer facets on exact integer strings appear under
  `x-lutaml-integer-facets` as canonical decimal strings because JSON Schema
  cannot compare numeric strings; the runtime validates them;
- floats carry `x-lutaml-validator: "canonical-float-v1"` because the pattern
  expresses the lexical family while canonical round-trip needs the runtime;
- date/time patterns express the lexical form; calendar-day validity is
  enforced by the runtime;
- normalized `token` whitespace is enforced by the runtime;
- model `choices` groups are deferred explicit validation and are not encoded
  in the input schema.

## MCP tool export

`exportMcpTools(bundle, options?)` returns one MCP tool definition per
selected root, sorted by tool name. Each definition has:

- `name`: `lml_` plus the lowercased model ID with each non-`[a-z0-9_-]` run
  replaced by `_`, at most 128 characters (long names end with an 8-hex digest
  suffix); two roots that sanitize to the same name raise `duplicate_id`;
- `description`: the model identity, wire profile, model checksum and bundle
  checksum;
- `inputSchema` and `outputSchema`: the root JSON Schema as an object schema
  with `$defs` (without `$id` or `x-lutaml-contract`);
- `_meta["lutaml/contract"]`: the full contract identity.

Refusals are the same as `exportJsonSchema`; the function emits schema
definitions only and starts no server.

## ODCS v3.2 export

`exportOdcsContract(bundle, options?)` returns a `DataContract` object that
validates against the Open Data Contract Standard v3.2 JSON Schema (the
vendored `test/contract/fixtures/odcs-json-schema-v3.2.0.json`, Bitol
`open-data-contract-standard` at `1507cf49`). Each selected root becomes one
`schema` object whose `properties` follow the JSON mapping rules:

- property `name` is the first wire key, aliases become `synonyms`, and a
  differing LML attribute name becomes `businessName`;
- `logicalType` is semantic (`integer`, `number`, `string`, `date`,
  `timestamp`, `time`, `boolean`, `object`, `array`, `map`) while
  `physicalType` states the wire spelling for the selected profile (`string`
  or `string|number` for exact numerics in `strict`/`permissive`);
- string facets map to `logicalTypeOptions`; integer facets that fit a safe
  JSON number map to `minimum`/`maximum` variants, and larger bounds are
  recorded as canonical decimal strings in `customProperties`;
- enumeration facets and attribute `values` map to ODCS `enum` entries when
  the values are scalar; object values are recorded as `lutamlEnumValues`;
- nested models expand into `properties`; collection items expand into
  `items`; recursive model references stop at `lutamlModelRef`;
- polymorphic attributes are described by `lutamlPolymorphic` metadata
  because ODCS has no union type;
- every property records `lutamlAttribute` and `lutamlType`, and each root
  records `lutamlModelId` and `lutamlModelChecksum`;
- `qname` is an object with `namespace` and `local` properties, and `hash`
  is a `map` whose key and value item are strings with the neutral-JSON note.

The contract `id` defaults to `lutaml-<bundle checksum hex>` and can be
overridden by a caller value that matches the ODCS `StableId` pattern;
invalid IDs raise `invalid_document`. The default contract version is
`1.0.0`, `apiVersion` is `v3.2.0`, `kind` is `DataContract` and `status`
defaults to `draft`.

## Detached canonical signatures

The signature helpers use Node `crypto` with real asymmetric keys; they never
derive a signature from a hash and never invent a key. The envelope format,
serialized as canonical JSON, is:

```json
{
  "format": "lutaml-detached-signature-v1",
  "algorithm": "ed25519",
  "key_id": "optional hint",
  "payload_sha256": "sha256:<digest of the signed bytes>",
  "signature": "<unpadded base64url>"
}
```

The signed bytes are the UTF-8 bytes of the LML canonical form:
`bundleCanonicalJson(bundle, {includeProvenance: false})` for a bundle (the
same bytes as `bundleChecksum`) and `canonicalManifestJson(manifest)` for a
manifest.

Supported algorithms and keys:

| Algorithm | Key | Signature encoding |
|---|---|---|
| `ed25519` | Ed25519 | 64 bytes |
| `ES256` | ECDSA P-256 (`prime256v1`) with SHA-256 | 64-byte IEEE P1363 `r\|\|s` |
| `RS256` | RSA with SHA-256, RSASSA-PKCS1-v1_5, at least 2048 bits | PKCS#1 length for the key |

Keys may be PEM/DER strings or bytes, or Node `KeyObject` values. Verification
requires a public key (a private key is accepted and derives its public half).
The functions are:

- `signPayload(payload, privateKey, options?)` and
  `verifyPayload(payload, envelope, publicKey)` for exact bytes;
- `signBundle(bundle, ...)` and `verifyBundleSignature(bundle, ...)`;
- `signManifest(manifest, ...)` and `verifyManifestSignature(manifest, ...)`;
- `parseSignatureEnvelope` and `signatureEnvelopeJson` for strict envelope
  parsing and canonical serialization;
- `bundleSignaturePayload` and `manifestSignaturePayload` for the exact bytes.

A malformed envelope, unknown algorithm (`unsupported_format`), wrong key
type, weak RSA key or mismatched key/algorithm raises `invalid_document`. A
payload digest mismatch or a signature that does not verify raises
`checksum_mismatch`. Envelope signatures must be canonical unpadded base64url
and have the algorithm's byte length. Because the signed payload excludes
bundle provenance, adding provenance does not invalidate a bundle signature.
The envelope format is the TypeScript package's `v1` contract; it is
documented here so other runtimes can verify the same canonical bytes.

## Validation receipts

`createValidationReceipt({input, format, kind})` runs the LML loader for
`kind` (`document`, `bundle` or `manifest`) and returns a frozen
`lutaml-validation-receipt-v1` object:

| Field | Meaning |
|---|---|
| `format` | `lutaml-validation-receipt-v1`. |
| `tool` | `{name: "lutaml", version: <package version>}`. |
| `kind` | `document`, `bundle` or `manifest`. |
| `input_format` | `json` or `yaml`. |
| `input_sha256` | SHA-256 of the exact input bytes. |
| `lml_checksum` | Canonical document or bundle checksum, manifest `lml_checksum`, or `null` when validation fails. |
| `result` | `{valid: true}` or `{valid: false, reason, location?, detail?}`. |
| `receipt_digest` | SHA-256 of the canonical JSON receipt without this field. |

Invalid input produces a receipt with `result.valid: false`; it does not
throw. `verifyValidationReceipt(receipt, options?)` validates the receipt
shape and digest, checks optional `expectedInputSha256` and
`expectedLmlChecksum` pins, and, when `input` bytes are supplied, recomputes
the validation and refuses with `checksum_mismatch` unless the recorded
result, `lml_checksum`, input digest and kind match. The tool version is
informational during input revalidation so a receipt produced by an older
package version can still be checked against the same input. Use
`validationReceiptJson(receipt)` as signature payload bytes when an external
authenticity anchor is required.

## CLI

```sh
lutaml export json-schema bundle.json --out schema.json
lutaml export mcp bundle.json --profile strict
lutaml export odcs bundle.yaml --root Example::Order@default --out contract.odcs.json
lutaml sign bundle bundle.json --key release-key.pem --key-id release-2026 --out bundle.sig.json
lutaml verify signature bundle bundle.json --signature bundle.sig.json --public-key release-key.pub.pem
lutaml receipt bundle bundle.json --out bundle.receipt.json
lutaml verify receipt bundle.receipt.json --input bundle.json --expected-lml-checksum sha256:...
```

`export` prints the document to stdout when `--out` is omitted and prints the
contract digest when `--out` writes a file. `sign --out` prints the payload
digest. `receipt` prints the receipt JSON or the receipt digest with `--out`.
All commands exit 2 on usage errors and 1 on `LmlError` refusals.

## Build, browser and clean-install gates

- `npm run check-lockfile` verifies exact dependency pins, commit-pinned
  GitHub git dependencies, lockfile integrity digests and the absence of
  `link:` or `file:` sources.
- `npm run smoke:browser` bundles generated models and JSON codecs for the
  Ruby oracle bundle with rolldown for `--platform browser`, checks the bundle
  for Node built-ins, `eval` and `new Function`, and executes it in a vm
  context with no `process`, `Buffer` or `require`, checking the codec output
  against the oracle. Generated models and JSON/YAML codecs are browser-safe;
  the XML runtime depends on `moxml-ts`, and the signing, receipt and contract
  export helpers use Node modules.
- `npm run smoke:clean-install` packs the package, installs the tarball into
  an empty consumer directory, imports `lutaml` and `lutaml/exact`, generates
  models, signs and verifies a payload, compares the installed version with
  `package.json`, and runs the CLI `version`, `generate`, and `check-version`
  commands.
- CI runs the browser smoke on Node 22 and the clean-install smoke on Node 22
  alongside the Node 22/24 test matrix. The release workflow checks the
  lockfile before install and runs the clean-install tarball smoke after
  stamping the requested version and before `npm publish --provenance`.
