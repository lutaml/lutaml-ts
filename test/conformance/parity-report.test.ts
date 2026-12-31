import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const REPO = resolve(import.meta.dirname, "../..");
const readJson = (path: string): unknown => JSON.parse(readFileSync(join(REPO, path), "utf8")) as unknown;

interface Report {
  readonly schema: string;
  readonly runtime: { readonly required_wire_profile: string; readonly contract_schema_profiles: string[] };
  readonly surfaces: { readonly runtime_exports: number; readonly export_index: string };
  readonly conformance: {
    readonly core_v2: { readonly source_revision: string; readonly shared_cases: number; readonly required_case_ids: string[] };
    readonly ruby_validation_parity: {
      readonly source_revision: string;
      readonly cases: number;
      readonly documents: number;
      readonly bundles: number;
      readonly accepted_by_ruby: number;
      readonly recorded_ruby_checksums: number;
    };
    readonly json_oracle: { readonly cases: number };
    readonly yaml_oracle: { readonly cases: number };
    readonly xml_oracle: { readonly cases: number; readonly documented_divergences: number };
    readonly exact_vectors: { readonly decimals: number; readonly rationals: number };
    readonly testsuite_portable_corpus: { readonly source_revision: string };
    readonly graph_path_parity: { readonly source_revision: string; readonly accepted_paths: number; readonly refused_paths: number };
    readonly odcs_v3_2: { readonly source_revision: string };
  };
  readonly boundaries: readonly { readonly area: string; readonly state: string; readonly detail: string }[];
}

interface SurfaceIndex {
  readonly operations: Record<string, { readonly vectors: string[]; readonly tests: string[] }>;
  readonly source_revisions: { readonly lutaml_conformance_core: string };
}

const report = readJson("docs/parity-report.json") as Report;
const surface = readJson("test/conformance/surface.json") as SurfaceIndex;

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function cases(path: string): readonly Record<string, unknown>[] {
  const data = readJson(path);
  if (Array.isArray(data)) return data as readonly Record<string, unknown>[];
  return (data as { readonly cases: readonly Record<string, unknown>[] }).cases;
}

describe("TypeScript parity report data", () => {
  it("matches the exported runtime surface and core profile", () => {
    expect(report.schema).toBe("lutaml-ts-parity-report-v1");
    expect(report.surfaces.runtime_exports).toBe(Object.keys(surface.operations).length);
    expect(report.surfaces.export_index).toBe("test/conformance/surface.json");
    expect(report.runtime.required_wire_profile).toBe("portable-exact-json-v1");
    expect(report.runtime.contract_schema_profiles).toEqual(["strict", "permissive"]);
    const core = readJson("test/fixtures/lml_conformance/core/index.json") as {
      readonly cases: readonly unknown[];
      readonly profiles: Record<string, { readonly required_case_ids: string[] }>;
      readonly target_profiles: Record<string, readonly string[]>;
    };
    expect(report.conformance.core_v2.shared_cases).toBe(core.cases.length);
    expect(report.conformance.core_v2.source_revision).toBe(surface.source_revisions.lutaml_conformance_core);
    expect(report.conformance.core_v2.required_case_ids).toEqual(core.profiles["portable-exact-json-v1"]?.required_case_ids);
    expect(core.target_profiles["ts"]).toEqual([report.runtime.required_wire_profile]);
  });

  it("matches the committed validation parity and oracle fixture populations", () => {
    const parity = readJson("test/lml/fixtures/ruby_parity_validation.json") as {
      readonly provenance: { readonly revision: string };
      readonly cases: readonly { readonly kind: string; readonly ruby: string; readonly ruby_checksum?: string }[];
    };
    expect(report.conformance.ruby_validation_parity.source_revision).toBe(parity.provenance.revision);
    expect(report.conformance.ruby_validation_parity.cases).toBe(parity.cases.length);
    expect(report.conformance.ruby_validation_parity.documents).toBe(parity.cases.filter((c) => c.kind === "document").length);
    expect(report.conformance.ruby_validation_parity.bundles).toBe(parity.cases.filter((c) => c.kind === "bundle").length);
    expect(report.conformance.ruby_validation_parity.accepted_by_ruby).toBe(parity.cases.filter((c) => c.ruby === "OK").length);
    expect(report.conformance.ruby_validation_parity.recorded_ruby_checksums).toBe(parity.cases.filter((c) => c.ruby_checksum !== undefined).length);

    expect(report.conformance.json_oracle.cases).toBe(cases("test/json/fixtures/oracle.json").length);
    expect(report.conformance.yaml_oracle.cases).toBe(cases("test/yaml/fixtures/oracle.json").length);
    const xml = readJson("test/xml/fixtures/oracle.json") as { readonly cases: readonly { readonly divergence?: string; readonly expected_error?: string }[] };
    expect(report.conformance.xml_oracle.cases).toBe(xml.cases.length);
    expect(report.conformance.xml_oracle.documented_divergences).toBe(xml.cases.filter((c) => c.divergence !== undefined).length);

    const exact = readJson("test/values/exact-vectors.json") as { readonly decimals: readonly unknown[]; readonly rationals: readonly unknown[] };
    expect(report.conformance.exact_vectors.decimals).toBe(exact.decimals.length);
    expect(report.conformance.exact_vectors.rationals).toBe(exact.rationals.length);
  });

  it("pins the shared testsuite, path and ODCS fixtures by revision and digest", () => {
    const portable = readJson("test/fixtures/lutaml_testsuite/portable/provenance.json") as {
      readonly revision: string;
      readonly files: Record<string, string>;
    };
    expect(report.conformance.testsuite_portable_corpus.source_revision).toBe(portable.revision);
    for (const [name, digest] of Object.entries(portable.files)) {
      expect(sha256(readFileSync(join(REPO, "test/fixtures/lutaml_testsuite/portable", name))), name).toBe(digest);
    }

    const path = readJson("test/path/fixtures/ruby_path_parity.json") as {
      readonly cases: readonly unknown[];
      readonly invalid: readonly unknown[];
    };
    expect(report.conformance.graph_path_parity.source_revision).toBe("193e17f3aac03a6f3955f7aedf23b70a00e61e0f");
    expect(report.conformance.graph_path_parity.accepted_paths).toBe(path.cases.length);
    expect(report.conformance.graph_path_parity.refused_paths).toBe(path.invalid.length);

    const odcs = readJson("test/contract/fixtures/odcs-json-schema-v3.2.0.provenance.json") as {
      readonly source_revision: string;
      readonly sha256: string;
    };
    expect(report.conformance.odcs_v3_2.source_revision).toBe(odcs.source_revision);
    expect(sha256(readFileSync(join(REPO, "test/contract/fixtures/odcs-json-schema-v3.2.0.json")))).toBe(odcs.sha256);
  });

  it("documents the explicit runtime boundaries", () => {
    const areas = new Set(report.boundaries.map((b) => b.area));
    for (const area of [
      "JSON wire profile",
      "XML parity",
      "TOML and INI codecs",
      "LML text compiler",
      "Live graph kernel and path editing",
      "Model DSL and evolution closures",
      "Serialization hooks in declarative contracts",
      "Grammar pipeline and constrained generation",
      "Canonical equivalence (C14N, JCS, YAML diff)",
      "WASM binding",
      "Node-only helpers",
    ]) {
      expect(areas.has(area), area).toBe(true);
    }
    for (const boundary of report.boundaries) {
      expect(boundary.state.length).toBeGreaterThan(0);
      expect(boundary.detail.length).toBeGreaterThan(0);
    }
  });
});
