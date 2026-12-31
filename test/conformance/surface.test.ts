import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as api from "../../src/index.js";
import type { Bindings } from "../../src/index.js";

// Export-surface conformance index. Every runtime export of the package is
// listed in surface.json with its cross-runtime vectors and test coverage.
// The shared LML core package (core-v2), Ruby JSON/YAML/XML oracles, exact
// value vectors, Ruby ArtifactVerifier digest and the Ruby-generated fixture
// set are pinned by SHA-256 below.
const REPO = resolve(import.meta.dirname, "../..");
const SURFACE = JSON.parse(readFileSync(join(import.meta.dirname, "surface.json"), "utf8")) as {
  corpus: number;
  generation: string;
  vector_hashes: Record<string, string>;
  operations: Record<string, { vectors: readonly string[]; tests: readonly string[] }>;
};
const CORE = join(REPO, "test/fixtures/lml_conformance/core");
const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function infoOf(run: () => unknown): api.LmlError["info"] | undefined {
  try {
    run();
  } catch (error) {
    const info = (error as { name?: string; info?: api.LmlError["info"] }).info;
    if ((error as Error).name === "LmlError" && info !== undefined) return info;
    throw error;
  }
  return undefined;
}

describe("exported operation conformance index", () => {
  it("covers every runtime export of src/index.ts", () => {
    expect(SURFACE.corpus).toBe(1);
    expect(SURFACE.generation).toBe("lutaml-ts-exported-surface-v1");
    expect(Object.keys(api).sort()).toEqual(Object.keys(SURFACE.operations).sort());
  });

  it("names only existing vector and test files", () => {
    const files = new Set<string>();
    for (const entry of Object.values(SURFACE.operations)) {
      for (const path of [...entry.vectors, ...entry.tests]) files.add(path);
      expect(entry.vectors.length).toBeGreaterThan(0);
      expect(entry.tests.length).toBeGreaterThan(0);
    }
    for (const path of files) {
      expect(statSync(join(REPO, path)).isFile(), path).toBe(true);
    }
  });

  it("pins every cross-runtime vector file by SHA-256", () => {
    expect(Object.keys(SURFACE.vector_hashes).length).toBeGreaterThan(0);
    for (const [path, expected] of Object.entries(SURFACE.vector_hashes)) {
      expect(api.sha256Of(readFileSync(join(REPO, path))), path).toBe(expected);
    }
  });
});

describe("exported operation vectors", () => {
  const schemaJson = readFileSync(join(CORE, "schema.json"));
  const schemaYaml = readFileSync(join(CORE, "schema.yaml"));
  const coreIndex = JSON.parse(readFileSync(join(CORE, "index.json"), "utf8")) as {
    cases: { id: string; model_id: string; lml_checksum: string }[];
  };
  const coreBundle = api.loadBundle(schemaJson, "json");

  it("checkDocumentVersion and the LML loaders agree with the shared core package", () => {
    expect(api.checkDocumentVersion(coreBundle)).toBe("bundle");
    expect(api.checkDocumentVersion(coreBundle.models[coreIndex.cases[0]!.model_id])).toBe("document");
    expect(infoOf(() => api.checkDocumentVersion({ lml: 3 }))?.reason).toBe("unsupported_version");
    expect(infoOf(() => api.checkDocumentVersion({ lml_bundle: 2 }))?.reason).toBe("unsupported_version");
    expect(infoOf(() => api.checkDocumentVersion(null))?.reason).toBe("invalid_document");

    const fromYaml = api.loadBundle(schemaYaml, "yaml");
    expect(fromYaml).toEqual(coreBundle);
    expect(api.bundleChecksum(coreBundle)).toBe(coreIndex.cases[0]!.lml_checksum);
    expect(api.bundleCanonicalJson(coreBundle)).toBe(api.bundleCanonicalJson(fromYaml));

    const modelId = coreIndex.cases[0]!.model_id;
    const document = api.loadDocument(new TextEncoder().encode(JSON.stringify(coreBundle.models[modelId])), "json");
    expect(document.version).toBe(2);
    expect(document.checksum).toBe(api.modelChecksum(coreBundle, modelId));

    const manifest = api.loadManifest(readFileSync(join(CORE, "manifest.json")), "json");
    expect(manifest.lml_checksum).toBe(coreIndex.cases[0]!.lml_checksum);
    expect(api.manifestChecksum(manifest)).toBe(api.sha256Of(api.canonicalManifestJson(manifest as never)));
  });

  it("rubyFloat and the exact value helpers match the Ruby vectors", () => {
    const floats: [number, string][] = [
      [1, "1.0"], [0.1, "0.1"], [1e15, "1e+15"], [1.5e-9, "0.0000000015"],
      [0.1 + 0.2, "0.30000000000000004"], [-0, "-0.0"], [5e-324, "5e-324"],
    ];
    for (const [value, expected] of floats) expect(api.rubyFloat(value)).toBe(expected);

    const vectors = JSON.parse(readFileSync(join(REPO, "test/values/exact-vectors.json"), "utf8")) as {
      decimals: { input: string; canonical: string }[];
      rationals: { numerator: string; denominator: string; reduced: string; canonical: string | null; refusal: string | null }[];
    };
    for (const v of vectors.decimals) {
      expect(api.canonicalDecimalString(v.input)).toBe(v.canonical);
      expect(api.decimalLexical(api.parseDecimal(v.input))).toBe(v.input);
    }
    for (const v of vectors.rationals) {
      const r = api.rational(BigInt(v.numerator), BigInt(v.denominator));
      expect(`${r.numerator}/${r.denominator}`).toBe(v.reduced);
      if (v.refusal === null) expect(api.rationalToDecimalString(r)).toBe(v.canonical);
      else expect(infoOf(() => api.rationalToDecimalString(r))?.reason).toBe(v.refusal);
    }
    expect(api.formatInteger(api.parseInteger("9007199254740993"))).toBe("9007199254740993");
  });

  it("generators and emitters are the same exported emitters the codec oracles run", () => {
    expect([api.jsonEmitter.name, api.yamlEmitter.name, api.xmlEmitter.name]).toEqual(["json", "yaml", "xml"]);
    const models = api.generateModels(coreBundle, { types: {} });
    expect([...models.keys()]).toEqual(["index.ts", "models.ts", "runtime.ts"]);
    const json = api.generateJsonCodecs(coreBundle, { types: {} });
    expect([...json.keys()]).toEqual(["json/codecs.ts", "json/index.ts", "json/runtime.ts"]);
    const yaml = api.createKeyValueEmitter("yaml").emit(coreBundle, { types: {} });
    expect([...yaml.keys()]).toEqual(["yaml/codecs.ts", "yaml/index.ts", "yaml/runtime.ts"]);
    const xml = api.createXmlEmitter().emit(coreBundle, { types: {} });
    expect([...xml.keys()]).toEqual(["xml/codecs.ts", "xml/index.ts", "xml/runtime.ts"]);
    const combined = api.generateModelsWith(coreBundle, { types: {} }, [api.jsonEmitter, api.xmlEmitter]);
    expect([...combined.keys()]).toContain("json/codecs.ts");
    expect([...combined.keys()]).toContain("xml/codecs.ts");
  });

  it("generateArtifacts reproduces the Ruby-verified digest and verifyArtifacts accepts only intact output", () => {
    const dir = mkdtempSync(join(tmpdir(), "lml-surface-artifacts-"));
    created.push(dir);
    const input = {
      bundleBytes: readFileSync(join(REPO, "test/cli/bundle.json")),
      bundleFormat: "json" as const,
      bindings: JSON.parse(readFileSync(join(REPO, "test/cli/bindings.json"), "utf8")) as Bindings,
      formats: ["json", "yaml"] as const,
    };
    const set = api.generateArtifacts(input);
    expect(set.manifestSha256).toBe(readFileSync(join(REPO, "test/conformance/expected-digest.txt"), "utf8").trim());
    expect(set.manifestJson).toBe(api.canonicalManifestJson(set.manifest as never));
    expect(api.manifestChecksum(set.manifest)).toBe(set.manifestSha256);
    expect(api.sha256Of("abc")).toBe("sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

    for (const [path, text] of set.files) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    expect(api.listArtifactFiles(dir).files).toEqual([...set.files.keys()].sort());
    api.verifyArtifacts({ root: dir, expectedSha256: set.manifestSha256 });
    expect(api.staleFiles(set.files, (path) => readFileSync(join(dir, path), "utf8"))).toEqual({ missing: [], changed: [] });
    writeFileSync(join(dir, "models.ts"), "// tampered\n");
    expect(api.staleFiles(set.files, (path) => readFileSync(join(dir, path), "utf8"))).toEqual({ missing: [], changed: ["models.ts"] });
    expect(infoOf(() => api.verifyArtifacts({ root: dir, expectedSha256: set.manifestSha256 }))?.reason).toBe("checksum_mismatch");

    const bundleSum = api.bundleChecksum(api.loadBundle(input.bundleBytes, "json"));
    expect(api.verifyBundleChecksum(input.bundleBytes, "json", bundleSum)).toBe(bundleSum);
    expect(infoOf(() => api.verifyBundleChecksum(input.bundleBytes, "json", `sha256:${"0".repeat(64)}`))?.reason).toBe("checksum_mismatch");
  });

  it("the compatibility validator/emitter surface matches its Ruby-generated fixtures", () => {
    const valid = JSON.parse(readFileSync(join(REPO, "test/fixtures/valid.json"), "utf8"));
    const pins = JSON.parse(readFileSync(join(REPO, "test/fixtures/checksums.json"), "utf8")) as {
      bundle: string;
      models: Record<string, string>;
    };
    const validated = api.validateBundle(valid, { expectedChecksum: pins.bundle, expectedModelChecksums: pins.models });
    expect(validated.checksum).toBe(pins.bundle);
    expect(api.modelNames(validated)["BundleFixture::Record@default"]).toBeDefined();
    const emitted = api.emitModels(validated);
    expect(Object.keys(emitted)).toEqual(["models.ts"]);
  });
});
