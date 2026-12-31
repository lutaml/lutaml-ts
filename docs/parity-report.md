# TypeScript parity report data

[`parity-report.json`](parity-report.json) is the machine-readable status
report for the TypeScript runtime, intended for the website conformance
dashboard and release tooling. Its `schema` field is
`lutaml-ts-parity-report-v1` and it records:

- runtime identity, package name, module type, Node engine floor and the
  required `portable-exact-json-v1` wire profile;
- the supported surface inventory, including the contract export, signature,
  receipt, evolution and path helpers and the CLI commands;
- cross-runtime conformance evidence with fixture paths and pinned source
  revisions for the shared `core-v2` package, the 325-case Ruby validation
  parity table, the JSON/YAML/XML oracles, exact-value vectors, the
  `lutaml-testsuite` portable corpus, the graph path parity table and the
  ODCS v3.2 schema;
- explicit runtime boundaries, including unsupported features and Node-only
  helpers;
- the verification commands and their latest observed local results.

`test/conformance/parity-report.test.ts` checks the committed report against
the exported surface index, fixture populations, pinned fixture revisions and
digests, so the report cannot drift silently from the tested repository state.
Regenerate the local verification results after running the listed commands;
the conformance counts are checked automatically.
