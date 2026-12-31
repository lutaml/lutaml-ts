import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { LmlError } from "../../src/contracts.js";
import type { Bindings, Bundle, ErrorCode } from "../../src/contracts.js";
import { createKeyValueEmitter } from "../../src/codecs/index.js";
import { generateModelsWith } from "../../src/generator/index.js";
import { bundleChecksum, loadBundle, loadManifest } from "../../src/lml/index.js";
import { sha256Of } from "../../src/artifacts/index.js";

// Cross-runtime LML conformance core package (corpus 1, generation core-v2),
// copied byte-identical from lutaml/lutaml spec/fixtures/lml_conformance/core
// at e8da9859c01dfe0634dd925493380293795aa9e3. Ruby, Rust and TypeScript share
// this index; the TypeScript required profile is portable-exact-json-v1.
const CORE = resolve(import.meta.dirname, "../fixtures/lml_conformance/core");
const read = (name: string): Buffer => readFileSync(join(CORE, name));

interface CoreCase {
  id: string;
  model_id: string;
  lml_checksum: string;
  format: string;
  input: string;
  comparison: "data" | "xml_tree" | "bytes";
  wire_profile: string;
  data_profile: string;
  expected_data?: unknown;
  expected_output?: string | null;
  expected_error?: { reason: ErrorCode; model_id: string; format: string; location: string } | null;
}
interface CoreIndex {
  corpus: number;
  generation: string;
  source_revision: string;
  xml_canon_profile: string;
  profiles: Record<string, { required_case_ids: readonly string[] }>;
  target_profiles: Record<string, readonly string[]>;
  cases: readonly CoreCase[];
}
interface CoreManifest {
  manifest: number;
  schema_version: number;
  target: string;
  lml_checksum: string;
  generator_version: string;
  corpora: readonly { generation: string; sha256: string }[];
  files: readonly { path: string; sha256: string }[];
  dependencies: readonly { name: string; revision: string; sha256: string }[];
}

const index = JSON.parse(read("index.json").toString("utf8")) as CoreIndex;
const manifest = JSON.parse(read("manifest.json").toString("utf8")) as CoreManifest;
const schemaJson = read("schema.json");
const schemaYaml = read("schema.yaml");

const REPO = resolve(import.meta.dirname, "../..");
const NONE: Bindings = { types: {} };
const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function infoOf(run: () => unknown): LmlError["info"] | undefined {
  try {
    run();
  } catch (error) {
    const info = (error as { name?: string; info?: LmlError["info"] }).info;
    if ((error as Error).name === "LmlError" && info !== undefined) return info;
    throw error;
  }
  return undefined;
}

async function generatedCodecs(bundle: Bundle): Promise<Record<string, any>> {
  const dir = mkdtempSync(join(tmpdir(), "lml-core-conformance-"));
  created.push(dir);
  const contractsModule = "./contracts-shim.js";
  const files = generateModelsWith(bundle, NONE, [createKeyValueEmitter("json", { contractsModule })], { contractsModule });
  for (const [path, text] of files) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  copyFileSync(join(REPO, "src/contracts.ts"), join(dir, "contracts-shim.ts"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  const mod = (await import(pathToFileURL(join(dir, "index.ts")).href)) as Record<string, any>;
  return { codecs: mod["json"].CODECS as Record<string, any>, absent: mod["ABSENT"] };
}

function neutral(value: unknown, absent: symbol): unknown {
  if (value === undefined || value === absent) return undefined;
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map((item) => neutral(item, absent));
  if (value !== null && typeof value === "object") {
    const names = (value.constructor as { memberNames?: readonly string[] }).memberNames;
    if (names !== undefined) {
      const out: Record<string, unknown> = {};
      for (const name of names) {
        const item = neutral((value as Record<string, unknown>)[name], absent);
        if (item !== undefined) out[name] = item;
      }
      return out;
    }
  }
  return value;
}

describe("shared LML conformance core (core-v2)", () => {
  it("pins the shared corpus and its source revision", () => {
    expect([index.corpus, index.generation, index.source_revision]).toEqual([
      1, "core-v2", "8a8ef040963b7965388b01b58af33af2b0995f91",
    ]);
    expect(index.target_profiles["ts"]).toEqual(["portable-exact-json-v1"]);
  });

  it("loads the core schema from JSON and YAML with Ruby's checksum", () => {
    const fromJson = loadBundle(schemaJson, "json");
    const fromYaml = loadBundle(schemaYaml, "yaml");
    expect(fromJson).toEqual(fromYaml);
    const checksum = bundleChecksum(fromJson);
    expect(checksum).toBe(manifest.lml_checksum);
    for (const c of index.cases) expect(c.lml_checksum).toBe(checksum);
  });

  it("validates the shared manifest and every listed file digest", () => {
    const loaded = loadManifest(read("manifest.json"), "json");
    expect(loaded).toMatchObject({
      manifest: 1,
      schema_version: 2,
      target: "ruby",
      generator_version: "ruby-core-oracle-v2",
      lml_checksum: manifest.lml_checksum,
    });
    for (const record of manifest.files) {
      expect(record.sha256).toBe(sha256Of(read(record.path)));
    }
    expect(manifest.corpora[0]?.sha256).toBe(sha256Of(read("index.json")));
  });

  const tsProfiles = index.target_profiles["ts"] as readonly string[];
  const requiredIds = [...new Set(tsProfiles.flatMap((profile) => index.profiles[profile]?.required_case_ids ?? []))];
  const requiredCases = requiredIds.map((id) => index.cases.find((c) => c.id === id) as CoreCase);

  it("covers every case TS requires, and only portable-profile cases are required", () => {
    expect(requiredIds.length).toBeGreaterThan(0);
    for (const c of requiredCases) {
      expect(c.wire_profile).toBe("portable-exact-json-v1");
      expect(c.comparison).toBe("data");
      expect(c.format).toBe("json");
    }
  });

  for (const c of requiredCases) {
    it(`${c.id}: generated JSON codec matches the Ruby core oracle`, async () => {
      const bundle = loadBundle(schemaJson, "json");
      const { codecs, absent } = await generatedCodecs(bundle);
      const codec = codecs[c.model_id];
      expect(codec).toBeDefined();
      const value = codec.parse(c.input);
      expect(neutral(value, absent)).toEqual(c.expected_data);
      const output = codec.stringify(value) as string;
      expect(output).toBe(c.expected_output);
      expect(JSON.parse(output)).toEqual(JSON.parse(c.expected_output as string));
    });
  }

  it("records the boundary: Ruby-native profile vectors are not claimed and are refused by the portable codec", async () => {
    const native = index.cases.find((c) => c.wire_profile === "ruby-native-v1" && c.expected_error === null) as CoreCase;
    expect(native.id).toBe("core-json");
    expect(tsProfiles).not.toContain("ruby-native-v1");
    const { codecs } = await generatedCodecs(loadBundle(schemaJson, "json"));
    const info = infoOf(() => codecs[native.model_id].parse(native.input));
    // Ruby-native JSON carries count as a JSON number; the portable-exact
    // profile requires exact decimal strings and refuses numbers.
    expect(info?.reason).toBe("invalid_document");
    expect(info?.format).toBe("json");
  });
});
