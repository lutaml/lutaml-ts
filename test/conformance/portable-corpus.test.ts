import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  LmlError,
  createKeyValueEmitter,
  exportJsonSchema,
  exportMcpTools,
  exportOdcsContract,
  generateModelsWith,
  loadBundle,
} from "../../src/index.js";
import type { Bundle } from "../../src/index.js";

// Cross-runtime corpus/portable fixtures from lutaml/lutaml-testsuite at
// 85de8ef (copied byte-identical; digests pinned in provenance.json).
const DIR = new URL("../fixtures/lutaml_testsuite/portable/", import.meta.url);
const KENNEL = join(DIR.pathname, "ruby-polymorphic-kennel.bundle.json");
const HOOKS = join(DIR.pathname, "serialization_hooks_bundle.json");
const SAMPLES = join(DIR.pathname, "runtime_samples.json");
const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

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

async function loadJsonCodecs(bundle: Bundle): Promise<Record<string, { parse(text: string): unknown; stringify(value: unknown): string }>> {
  const dir = mkdtempSync(join(tmpdir(), "lml-testsuite-"));
  created.push(dir);
  const contractsModule = "./contracts-shim.js";
  const files = generateModelsWith(bundle, { types: {} }, [createKeyValueEmitter("json", { contractsModule })], { contractsModule });
  for (const [path, text] of files) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  copyFileSync(new URL("../../src/contracts.ts", import.meta.url), join(dir, "contracts-shim.ts"));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  const mod = (await import(pathToFileURL(join(dir, "index.ts")).href)) as { json: { CODECS: Record<string, { parse(text: string): unknown; stringify(value: unknown): string }> } };
  return mod.json.CODECS;
}

describe("lutaml-testsuite portable corpus (TS supported profile)", () => {
  it("pins the vendored files to the shared testsuite revision", () => {
    const provenance = JSON.parse(readFileSync(join(DIR.pathname, "provenance.json"), "utf8")) as {
      repository: string;
      revision: string;
      files: Record<string, string>;
    };
    expect(provenance.repository).toBe("lutaml/lutaml-testsuite");
    expect(provenance.revision).toMatch(/^[0-9a-f]{40}$/);
    for (const name of ["ruby-polymorphic-kennel.bundle.json", "serialization_hooks_bundle.json", "runtime_samples.json"]) {
      expect(sha256(readFileSync(join(DIR.pathname, name))), name).toBe(provenance.files[name]);
    }
  });

  it("replays the shared polymorphic kennel runtime sample byte-identically", async () => {
    const bundle = loadBundle(readFileSync(KENNEL), "json");
    const samples = JSON.parse(readFileSync(SAMPLES, "utf8")) as { kennel: { input: string; expected: string } };
    const codecs = await loadJsonCodecs(bundle);
    const codec = codecs["LmlImportFixtures::Kennel@default"];
    expect(codec).toBeDefined();
    const value = codec?.parse(samples.kennel.input);
    expect(codec?.stringify(value)).toBe(samples.kennel.expected);
  });

  it("derives contract exports from the shared kennel bundle that validate against their meta-schemas", () => {
    const bundle = loadBundle(readFileSync(KENNEL), "json");
    const ajv2020 = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
    const schema = exportJsonSchema(bundle);
    const validate = ajv2020.compile(schema as object) as (data: unknown) => boolean;
    const sample = JSON.parse((JSON.parse(readFileSync(SAMPLES, "utf8")) as { kennel: { input: string } }).kennel.input) as unknown;
    expect(validate(sample)).toBe(true);
    const tools = exportMcpTools(bundle);
    expect(tools.map((t) => t.name)).toEqual(["lml_lmlimportfixtures_kennel_default"]);
    expect(ajv2020.compile(tools[0]?.inputSchema as object)).toBeDefined();

    const odcsSchema = JSON.parse(readFileSync(new URL("../contract/fixtures/odcs-json-schema-v3.2.0.json", import.meta.url), "utf8")) as Record<string, unknown>;
    const odcsValidator = new Ajv2019({ strict: false, allErrors: true, validateFormats: false }).compile(odcsSchema);
    const contract = exportOdcsContract(bundle);
    expect(odcsValidator(contract), JSON.stringify(odcsValidator.errors)).toBe(true);
    expect(contract["id"]).toMatch(/^lutaml-[0-9a-f]{64}$/);
  });

  it("refuses the hooks bundle for declarative contract export while its codecs generate", () => {
    const bundle = loadBundle(readFileSync(HOOKS), "json");
    expect([...generateModelsWith(bundle, { types: {} }, [createKeyValueEmitter("json")]).keys()]).toContain("json/codecs.ts");
    for (const exportFn of [
      () => exportJsonSchema(bundle),
      () => exportMcpTools(bundle),
      () => exportOdcsContract(bundle),
    ]) {
      const info = infoOf(exportFn);
      expect(info?.reason).toBe("unsupported_mapping");
      expect(info?.detail).toContain("serialized hooks");
    }
  });
});
