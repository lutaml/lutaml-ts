import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import {
  CONTRACT_IDENTITY_FORMAT,
  canonicalManifestJson,
  LmlError,
  PORTABLE_WIRE_PROFILE,
  bundleChecksum,
  contractIdentity,
  defaultGeneratorVersion,
  exportJsonSchema,
  exportMcpTools,
  exportOdcsContract,
  loadBundle,
  mcpToolName,
  modelChecksum,
  selectRoots,
  sha256Of,
} from "../../src/index.js";
import type { Bundle, ContractIdentity, JsonSchemaObject, McpTool } from "../../src/index.js";

const oracleFixture = JSON.parse(readFileSync(new URL("../json/fixtures/oracle.json", import.meta.url), "utf8")) as {
  readonly bundle: Bundle;
  readonly cases: readonly {
    readonly id: string;
    readonly model_id: string;
    readonly input: string;
    readonly expected_output?: string;
    readonly expected_error?: string;
    readonly divergence?: string;
  }[];
};
const oracleBundle = oracleFixture.bundle;
const cliBundle = loadBundle(readFileSync(new URL("../cli/bundle.json", import.meta.url)), "json");
const odcsSchema = JSON.parse(
  readFileSync(new URL("./fixtures/odcs-json-schema-v3.2.0.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

const ajv2020 = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
const ajv2019 = new Ajv2019({ strict: false, allErrors: true, validateFormats: false });
const odcsValidator = ajv2019.compile(odcsSchema);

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

function validatorFor(schema: JsonSchemaObject): (data: unknown) => boolean {
  return ajv2020.compile(schema as object) as (data: unknown) => boolean;
}

/** An optional property's schema is `anyOf: [declared, null]`; unwrap for structural assertions. */
function declared(schema: JsonSchemaObject, key: string): JsonSchemaObject {
  const property = (schema["properties"] as Record<string, JsonSchemaObject>)[key] as JsonSchemaObject;
  const anyOf = property["anyOf"] as JsonSchemaObject[] | undefined;
  if (anyOf !== undefined && anyOf.length === 2 && (anyOf[1] as JsonSchemaObject)["type"] === "null") {
    return anyOf[0] as JsonSchemaObject;
  }
  return property;
}

function cloneBundle(bundle: Bundle): Bundle {
  return structuredClone(bundle) as Bundle;
}

// Test-only mutable view of a cloned bundle for constructing refusal cases.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
interface Draft {
  roots: string[];
  capabilities: string[];
  models: Record<string, any>;
  value_types: Record<string, any>;
}

function asDraft(bundle: Bundle): Draft {
  return bundle as unknown as Draft;
}

describe("contract identity", () => {
  it("binds bundle checksum, per-root model checksums, profile and generator version", () => {
    const identity = contractIdentity(oracleBundle);
    expect(identity.format).toBe(CONTRACT_IDENTITY_FORMAT);
    expect(identity.bundle_checksum).toBe(bundleChecksum(oracleBundle));
    expect(identity.profile).toBe(PORTABLE_WIRE_PROFILE);
    expect(identity.schema_profile).toBe("strict");
    expect(identity.generator_version).toBe(defaultGeneratorVersion());
    expect(defaultGeneratorVersion()).toMatch(/^lutaml-ts\/\d+\.\d+\.\d+/);
    expect(identity.roots.map((r) => r.model_id)).toEqual(oracleBundle.roots);
    for (const entry of identity.roots) {
      expect(entry.model_checksum).toBe(modelChecksum(oracleBundle, entry.model_id));
    }
    expect(identity.contract_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(contractIdentity(oracleBundle)).toEqual(identity);
    expect(Object.isFrozen(identity)).toBe(true);
  });

  it("changes the digest with profile, generator version or root selection", () => {
    const base = contractIdentity(oracleBundle);
    const permissive = contractIdentity(oracleBundle, { schemaProfile: "permissive" });
    const generator = contractIdentity(oracleBundle, { generatorVersion: "lutaml-ts/9.9.9" });
    const oneRoot = contractIdentity(oracleBundle, { root: "OracleModels::Rec@default" });
    expect(permissive.contract_digest).not.toBe(base.contract_digest);
    expect(permissive.schema_profile).toBe("permissive");
    expect(generator.contract_digest).not.toBe(base.contract_digest);
    expect(oneRoot.roots).toHaveLength(1);
    expect(oneRoot.roots[0]?.model_id).toBe("OracleModels::Rec@default");
    expect(oneRoot.contract_digest).not.toBe(base.contract_digest);
    const { contract_digest, ...body } = base;
    expect(contract_digest).toBe(sha256Of(canonicalManifestJson(body as never)));
  });

  it("refuses a root that is not in the bundle", () => {
    expect(() => selectRoots(oracleBundle, { root: "Missing@default" })).toThrow(LmlError);
    expect(infoOf(() => contractIdentity(oracleBundle, { root: "Missing@default" }))?.reason).toBe("dangling_reference");
  });
});

describe("JSON Schema 2020-12 export", () => {
  it("exports a multi-root schema with every reachable model and a 2020-12 meta-valid document", () => {
    const schema = exportJsonSchema(oracleBundle);
    expect(schema["$schema"]).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema["anyOf"]).toEqual([
      { $ref: "#/$defs/OracleModels::Kennel@default" },
      { $ref: "#/$defs/OracleModels::Rec@default" },
    ]);
    const defs = schema["$defs"] as Record<string, JsonSchemaObject>;
    expect(Object.keys(defs)).toEqual([
      "OracleModels::Animal@default",
      "OracleModels::Dog@default",
      "OracleModels::Kennel@default",
      "OracleModels::Rec@default",
      "OracleModels::Tag@default",
      "__lutaml_neutral_value__",
    ]);
    const validate = validatorFor(schema);
    expect(validate({ owner: "Ann" })).toBe(true);
    expect(validate({ pets: [] })).toBe(true);
    expect(validate([])).toBe(false);
    expect((schema["x-lutaml-contract"] as ContractIdentity).bundle_checksum).toBe(bundleChecksum(oracleBundle));
  });

  it("describes the portable-exact strict wire form of every builtin and value shape", () => {
    const schema = exportJsonSchema(cliBundle);
    expect(schema["title"]).toBe("Codec::Order@default");
    expect(schema["x-lutaml-contract"]).toMatchObject({
      format: CONTRACT_IDENTITY_FORMAT,
      profile: PORTABLE_WIRE_PROFILE,
      schema_profile: "strict",
      bundle_checksum: bundleChecksum(cliBundle),
    });
    const props = schema["properties"] as Record<string, JsonSchemaObject>;
    expect(schema["required"]).toEqual(["order_id"]);
    expect(props["order_id"]).toEqual({ type: "string" });
    expect(declared(schema, "qty")).toMatchObject({ type: "string", pattern: "^[+-]?[0-9]+$" });
    expect(declared(schema, "price")).toMatchObject({ type: "string", pattern: "^[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)$" });
    expect(declared(schema, "ratio")).toMatchObject({ type: "string" });
    expect(declared(schema, "blob")).toMatchObject({ type: "string", pattern: "^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$" });
    expect(declared(schema, "raw")).toMatchObject({ type: "string", pattern: "^(?:[0-9a-fA-F]{2})*$" });
    expect(declared(schema, "qn")).toMatchObject({
      type: "object",
      required: ["local", "namespace"],
      properties: { namespace: { anyOf: [{ type: "string" }, { type: "null" }] }, local: { type: "string" } },
    });
    expect(declared(schema, "when")).toMatchObject({
      type: "string",
      pattern: "^-?(?:[1-9]\\d{3,}|0\\d{3})-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])(?:Z|[+-](?:0\\d|1[0-3]):[0-5]\\d|[+-]14:00)?$",
    });
    expect(declared(schema, "extras")).toMatchObject({ $ref: "#/$defs/__lutaml_neutral_value__" });
    expect(declared(schema, "code")).toMatchObject({
      allOf: [
        { type: "string" },
        { type: "string", pattern: "^(?:[A-Z]{3}[0-9]+)$" },
      ],
    });
    expect(declared(schema, "lines")).toMatchObject({ anyOf: [{ type: "array" }, { $ref: "#/$defs/Codec::Line@default" }] });
    expect(props["open"]).toMatchObject({ anyOf: [{ type: "boolean" }, { type: "null" }] });
    expect(props["currency"]).toMatchObject({ anyOf: [{ type: "string" }, { type: "null" }] });
    expect(schema["required"]).not.toContain("currency");
    // The nested model is reachable through the array or the lone-value ref.
    const defs = schema["$defs"] as Record<string, JsonSchemaObject>;
    expect(defs["Codec::Line@default"]).toMatchObject({ type: "object", required: ["sku"] });
    const validate = validatorFor(schema);
    const valid = {
      order_id: "o",
      qty: "-7",
      big: "9007199254740993",
      price: "0.10",
      ratio: "0.125",
      blob: "AQID",
      raw: "0aff",
      qn: { namespace: null, local: "a" },
      when: "2024-02-29",
      extras: { k: [1, null], nested: { okay: true } },
      currency: "EUR",
      code: "ABC12",
      lines: [{ sku: "s", units: "3" }, { sku: "t" }],
      open: false,
    };
    expect(validate(valid)).toBe(true);
    expect(validate({ order_id: "o", qty: 5 })).toBe(false);
    expect(validate({ order_id: "o", price: 1.5 })).toBe(false);
    expect(validate({ order_id: "o", ratio: 0.125 })).toBe(false);
    expect(validate({ order_id: "o", code: "abc12" })).toBe(false);
    expect(validate({ order_id: "o", when: "2024/02/29" })).toBe(false);
    expect(validate({ order_id: "o", lines: { sku: "single" } })).toBe(true);
    expect(validate({ order_id: "o", open: "false" })).toBe(false);
    expect(validate({})).toBe(false);
    expect(validate({ order_id: null })).toBe(false);
    // Unknown keys are ignored by the reader, so the schema allows them.
    expect(validate({ order_id: "o", extra_key: 1 })).toBe(true);
  });

  it("widens exact numeric positions to JSON numbers in the permissive profile only", () => {
    const strict = validatorFor(exportJsonSchema(cliBundle, { profile: "strict" }));
    const permissive = validatorFor(exportJsonSchema(cliBundle, { profile: "permissive" }));
    expect(strict({ order_id: "o", qty: 5 })).toBe(false);
    expect(permissive({ order_id: "o", qty: 5 })).toBe(true);
    expect(permissive({ order_id: "o", qty: "5" })).toBe(true);
    expect(permissive({ order_id: "o", price: 1.5 })).toBe(true);
    expect(permissive({ order_id: "o", ratio: 0.125 })).toBe(true);
    expect(permissive({ order_id: "o", qty: "not-an-int" })).toBe(false);
    const contract = exportJsonSchema(cliBundle, { profile: "permissive" })["x-lutaml-contract"] as ContractIdentity;
    expect(contract.schema_profile).toBe("permissive");
  });

  it("agrees with the generated JSON codec on every accepted and refused Ruby oracle case", () => {
    const schemas = new Map<string, (data: unknown) => boolean>();
    for (const modelId of ["OracleModels::Rec@default", "OracleModels::Kennel@default"]) {
      schemas.set(modelId, validatorFor(exportJsonSchema(oracleBundle, { root: modelId })));
    }
    let accepted = 0;
    let refused = 0;
    for (const c of oracleFixture.cases) {
      const validate = schemas.get(c.model_id);
      expect(validate, c.id).toBeDefined();
      const input = JSON.parse(c.input) as unknown;
      const rubyLenient = c.divergence === "ruby-lenient-ts-strict";
      if (c.expected_error !== undefined) {
        expect(validate?.(input), c.id).toBe(false);
        refused += 1;
      } else if (rubyLenient) {
        expect(validate?.(input), c.id).toBe(false);
        refused += 1;
      } else {
        expect(validate?.(input), c.id).toBe(true);
        expect(validate?.(JSON.parse(c.expected_output as string)), c.id).toBe(true);
        accepted += 1;
      }
    }
    expect([accepted, refused]).toEqual([25, 5]);
  });

  it("encodes aliases, required alias groups, defaults and closed enum values", () => {
    const bundle = cloneBundle(oracleBundle);
    const draft = asDraft(bundle);
    const rec = draft.models["OracleModels::Rec@default"] as {
      attributes: { name: string; required: boolean; default: { present: boolean; value?: unknown }; type: { kind: string; name?: string }; values?: unknown }[];
      mappings: { json: { rules: { to?: string; key: string[] }[] } };
    };
    const label = rec.attributes.find((a) => a.name === "label") as { required: boolean };
    label.required = true;
    const flag = rec.attributes.find((a) => a.name === "flag") as { default: { present: boolean; value?: unknown }; values?: unknown };
    flag.values = [true];
    const tags = rec.attributes.find((a) => a.name === "tags") as { required: boolean; default: { present: boolean; value?: unknown } };
    tags.required = true;
    tags.default = { present: true, value: ["d"] };
    const validate = validatorFor(exportJsonSchema(bundle, { root: "OracleModels::Rec@default" }));
    expect(validate({ label: "x" })).toBe(true);
    expect(validate({ lbl: "x" })).toBe(true);
    expect(validate({ lab: "x" })).toBe(true);
    expect(validate({})).toBe(false);
    expect(validate({ label: "x", flag: false })).toBe(false);
    expect(validate({ label: "x", flag: true })).toBe(true);
    // `tags` is required but has a default: absence is accepted; present null is not.
    expect(validate({ label: "x" })).toBe(true);
    expect(validate({ label: "x", tags: null })).toBe(false);
    expect(validate({ label: "x", tags: ["a"] })).toBe(true);
  });

  it("records integer facets that JSON Schema cannot compare on exact strings and enforces string facets", () => {
    const bundle = cloneBundle(cliBundle);
    const draft = asDraft(bundle);
    draft.value_types["tiny"] = { base: "string", facets: { min_length: 2, max_length: 4, pattern: "[A-Z]+" } };
    draft.value_types["bounded"] = { base: "integer", facets: { min_inclusive: 5, max_inclusive: 9007199254740993n } };
    draft.value_types["choice"] = { base: "string", facets: { enumeration: ["a", "b"] } };
    draft.models["Codec::Order@default"].attributes.push(
      { name: "tiny", type: { kind: "value", id: "tiny" }, required: false, collection: false, default: { present: false }, initialize_empty: false },
      { name: "bounded", type: { kind: "value", id: "bounded" }, required: false, collection: false, default: { present: false }, initialize_empty: false },
      { name: "choice", type: { kind: "value", id: "choice" }, required: false, collection: false, default: { present: false }, initialize_empty: false },
    );
    draft.models["Codec::Order@default"].mappings.json.rules.push(
      { key: ["tiny"], to: "tiny" },
      { key: ["bounded"], to: "bounded" },
      { key: ["choice"], to: "choice" },
    );
    const schema = exportJsonSchema(bundle);
    expect(declared(schema, "tiny")).toMatchObject({ allOf: [{ type: "string" }, { type: "string", minLength: 2, maxLength: 4, pattern: "^(?:[A-Z]+)$" }] });
    expect(declared(schema, "bounded")).toMatchObject({ "x-lutaml-integer-facets": { min_inclusive: "5", max_inclusive: "9007199254740993" } });
    expect(declared(schema, "choice")).toMatchObject({ allOf: [{ type: "string" }, { enum: ["a", "b"] }] });
    const validate = validatorFor(schema);
    expect(validate({ order_id: "o", tiny: "ABC", bounded: "6", choice: "a" })).toBe(true);
    expect(validate({ order_id: "o", tiny: "A" })).toBe(false);
    expect(validate({ order_id: "o", tiny: "ABCDE" })).toBe(false);
    expect(validate({ order_id: "o", tiny: "abc" })).toBe(false);
    expect(validate({ order_id: "o", choice: "c" })).toBe(false);
    expect(infoOf(() => exportJsonSchema(cloneBundle(cliBundle), { typeSchemas: { "builtin:integer": { type: "string" } } }))).toBeUndefined();
  });

  it("refuses unsupported models, types, facets and hooks by name", () => {
    const withMutation = (mutate: (draft: ReturnType<typeof asDraft>) => void): LmlError["info"] | undefined => {
      const bundle = cloneBundle(cliBundle);
      mutate(asDraft(bundle));
      return infoOf(() => exportJsonSchema(bundle));
    };
    expect(withMutation((d) => { d.value_types["bad"] = { base: "double", facets: {} }; d.models["Codec::Order@default"].attributes.push({ name: "bad", type: { kind: "value", id: "bad" }, required: false, collection: false, default: { present: false }, initialize_empty: false }); d.models["Codec::Order@default"].mappings.json.rules.push({ key: ["bad"], to: "bad" }); })?.reason).toBe("unsupported_type");
    expect(withMutation((d) => { d.models["Codec::Order@default"].attributes.push({ name: "x", type: { kind: "builtin", name: "nope" }, required: false, collection: false, default: { present: false }, initialize_empty: false }); d.models["Codec::Order@default"].mappings.json.rules.push({ key: ["x"], to: "x" }); })?.reason).toBe("unknown_type");
    expect(withMutation((d) => { d.models["Codec::Order@default"].mappings.json.rules[0]!.custom = { to: "hook" }; })?.reason).toBe("unsupported_mapping");
    expect(withMutation((d) => { d.models["Codec::Order@default"].mappings.json.root_mappings = { a: "b" }; })?.reason).toBe("unsupported_mapping");
    expect(withMutation((d) => { d.models["Codec::Order@default"].mappings.json.child_mappings = { a: "b" }; })?.reason).toBe("unsupported_mapping");
    expect(withMutation((d) => { d.models["Codec::Order@default"].mappings.json.rules[0]!.polymorphic_map = {}; })?.reason).toBe("unsupported_mapping");
    expect(withMutation((d) => { d.value_types["odd"] = { base: "string", facets: { weird: 1 } }; d.models["Codec::Order@default"].attributes.push({ name: "odd", type: { kind: "value", id: "odd" }, required: false, collection: false, default: { present: false }, initialize_empty: false }); d.models["Codec::Order@default"].mappings.json.rules.push({ key: ["odd"], to: "odd" }); })?.reason).toBe("missing_type_binding");
    expect(withMutation((d) => { d.models["Codec::Order@default"].attributes.push({ name: "req", type: { kind: "builtin", name: "string" }, required: true, collection: false, default: { present: false }, initialize_empty: false }); })?.reason).toBe("unsupported_mapping");
    expect(withMutation((d) => { delete d.models["Codec::Order@default"].mappings.json; })?.reason).toBe("unsupported_mapping");
    expect(withMutation((d) => { d.models["Codec::Order@default"].attributes[0]!.type = { kind: "model", id: "Missing@default" }; })?.reason).toBe("dangling_reference");
    expect(withMutation((d) => { d.value_types["unsafe"] = { base: "string", facets: { pattern: "(a+)+b" } }; d.models["Codec::Order@default"].attributes.push({ name: "unsafe", type: { kind: "value", id: "unsafe" }, required: false, collection: false, default: { present: false }, initialize_empty: false }); d.models["Codec::Order@default"].mappings.json.rules.push({ key: ["unsafe"], to: "unsafe" }); })?.reason).toBe("invalid_document");
  });
});

describe("MCP tool export", () => {
  it("emits one object-schema tool per root with matching input/output schemas and contract identity", () => {
    const tools = exportMcpTools(oracleBundle);
    expect(tools.map((t) => t.name)).toEqual([
      "lml_oraclemodels_kennel_default",
      "lml_oraclemodels_rec_default",
    ]);
    for (const tool of tools) {
      expect(tool.inputSchema["type"]).toBe("object");
      expect(tool.outputSchema["type"]).toBe("object");
      expect(tool.inputSchema["$defs"]).toBeDefined();
      expect(tool.inputSchema["x-lutaml-contract"]).toBeUndefined();
      expect((tool._meta["lutaml/contract"] as ContractIdentity).format).toBe(CONTRACT_IDENTITY_FORMAT);
      expect((tool._meta["lutaml/contract"] as ContractIdentity).roots).toHaveLength(1);
      const sample = tool.name.endsWith("kennel_default") ? { owner: "Ann" } : { label: "x" };
      expect(validatorFor(tool.inputSchema)(sample)).toBe(true);
      expect(validatorFor(tool.outputSchema)(sample)).toBe(true);
      expect(validatorFor(tool.inputSchema)(tool.name.endsWith("kennel_default") ? { owner: 5 } : { flag: "yes" })).toBe(false);
    }
    const kennel = tools[0] as McpTool;
    expect(kennel.description).toMatch(/OracleModels::Kennel/);
    expect(kennel.description).toMatch(/portable-exact-json-v1/);
    expect(kennel.description).toContain((kennel._meta["lutaml/contract"] as ContractIdentity).roots[0]?.model_checksum);
    expect(validatorFor(kennel.inputSchema)({ pet: { kind: "cat" } })).toBe(false);
    expect(validatorFor(kennel.inputSchema)({ pet: { kind: "dog", name: "Rex" } })).toBe(true);
  });

  it("derives deterministic, allowed MCP names and refuses collisions", () => {
    expect(mcpToolName("OracleModels::Kennel@default")).toBe("lml_oraclemodels_kennel_default");
    expect(mcpToolName("A::B@d")).toBe("lml_a_b_d");
    expect(mcpToolName("A-B@default")).toBe("lml_a-b_default");
    const long = mcpToolName(`${"VeryLongModel".repeat(20)}@default`);
    expect(long.length).toBeLessThanOrEqual(128);
    expect(long).toMatch(/^[a-z0-9_-]+$/);
    expect(long).toBe(mcpToolName(`${"VeryLongModel".repeat(20)}@default`));

    const bundle = cloneBundle(cliBundle);
    const draft = asDraft(bundle);
    const line = structuredClone(draft.models["Codec::Line@default"]) as { [key: string]: unknown };
    draft.models["Codec_Order@default"] = { ...line, model: "Codec_Order", register: "default" };
    draft.roots = ["Codec::Order@default", "Codec_Order@default"];
    expect(infoOf(() => exportMcpTools(bundle))?.reason).toBe("duplicate_id");
  });

  it("propagates schema refusals and returns no tools for an empty root list", () => {
    const bundle = cloneBundle(cliBundle);
    const draft = asDraft(bundle);
    draft.models["Codec::Order@default"].mappings.json.rules[0]!.custom = { to: "hook" };
    expect(infoOf(() => exportMcpTools(bundle))?.reason).toBe("unsupported_mapping");
    const empty = cloneBundle(oracleBundle);
    asDraft(empty).roots = [];
    expect(exportMcpTools(empty)).toEqual([]);
  });
});

describe("ODCS v3.2 contract export", () => {
  it("validates against the vendored ODCS v3.2 JSON Schema and preserves model metadata", () => {
    const contract = exportOdcsContract(cliBundle);
    expect(odcsValidator(contract), JSON.stringify(odcsValidator.errors)).toBe(true);
    expect(contract["apiVersion"]).toBe("v3.2.0");
    expect(contract["kind"]).toBe("DataContract");
    expect(contract["version"]).toBe("1.0.0");
    expect(contract["name"]).toBe("Codec::Order");
    expect(contract["id"]).toBe(`lutaml-${bundleChecksum(cliBundle).replace(/^sha256:/, "")}`);
    expect(contract["id"]).toMatch(/^[^\s.#/\\@!%&^]+$/);
    expect(contract["status"]).toBe("draft");
    const schema = (contract["schema"] as Record<string, unknown>[])[0] as Record<string, unknown>;
    expect(schema["name"]).toBe("Codec::Order");
    expect(schema["logicalType"]).toBe("object");
    const properties = schema["properties"] as Record<string, unknown>[];
    const byName = new Map(properties.map((p) => [p["name"] as string, p]));
    expect(byName.get("order_id")).toMatchObject({ logicalType: "string", required: true });
    expect(byName.get("qty")).toMatchObject({ logicalType: "integer", physicalType: "string" });
    expect(byName.get("price")).toMatchObject({ logicalType: "number", physicalType: "string" });
    expect(byName.get("blob")).toMatchObject({ logicalType: "string", physicalType: "base64 string" });
    expect(byName.get("qn")).toMatchObject({
      logicalType: "object",
      properties: [{ name: "namespace" }, { name: "local" }],
    });
    expect(byName.get("when")).toMatchObject({ logicalType: "date", physicalType: "string" });
    expect(byName.get("extras")).toMatchObject({
      logicalType: "map",
      map: { key: { name: "key", logicalType: "string" }, value: { name: "value", logicalType: "string" } },
    });
    expect(byName.get("code")).toMatchObject({
      logicalType: "string",
      logicalTypeOptions: { pattern: "^(?:[A-Z]{3}[0-9]+)$" },
      customProperties: expect.arrayContaining([
        { property: "lutamlAttribute", value: "code" },
        { property: "lutamlType", value: "value:code" },
        { property: "lutamlValueType", value: "code" },
      ]),
    });
    expect(byName.get("lines")).toMatchObject({
      logicalType: "array",
      logicalTypeOptions: { minItems: 0 },
      items: { name: "item", logicalType: "object", properties: expect.any(Array) },
    });
    const contractProps = contract["customProperties"] as { property: string; value: unknown }[];
    const identity = contractProps.find((p) => p.property === "lutamlContractIdentity")?.value as ContractIdentity;
    expect(identity).toEqual(contractIdentity(cliBundle, { schemaProfile: "strict" }));
    expect(contractProps.find((p) => p.property === "lutamlWireProfile")?.value).toBe(PORTABLE_WIRE_PROFILE);
  });

  it("validates polymorphic and recursive models without expanding endlessly", () => {
    const oracleContract = exportOdcsContract(oracleBundle);
    expect(odcsValidator(oracleContract), JSON.stringify(odcsValidator.errors)).toBe(true);
    const oracleSchemas = oracleContract["schema"] as Record<string, unknown>[];
    expect(oracleSchemas.map((s) => s["name"])).toEqual(["OracleModels::Kennel", "OracleModels::Rec"]);
    const kennelProps = oracleSchemas[0]?.["properties"] as Record<string, unknown>[];
    const animals = kennelProps.find((p) => p["name"] === "animals") as Record<string, unknown>;
    expect(animals["logicalType"]).toBe("array");
    const items = animals["items"] as Record<string, unknown>;
    expect(items["logicalType"]).toBe("object");
    expect((items["customProperties"] as { property: string }[]).some((p) => p.property === "lutamlPolymorphic")).toBe(true);

    const recursive = cloneBundle(cliBundle);
    const draft = asDraft(recursive);
    draft.models["Codec::Line@default"].attributes.push({
      name: "parent", type: { kind: "model", id: "Codec::Line@default" }, required: false, collection: false, default: { present: false }, initialize_empty: false,
    } as never);
    draft.models["Codec::Line@default"].mappings.json.rules.push({ key: ["parent"], to: "parent" });
    const contract = exportOdcsContract(recursive);
    expect(odcsValidator(contract), JSON.stringify(odcsValidator.errors)).toBe(true);
    const orderSchema = (contract["schema"] as Record<string, unknown>[])[0] as Record<string, unknown>;
    const lines = (orderSchema["properties"] as Record<string, unknown>[]).find((p) => p["name"] === "lines") as Record<string, unknown>;
    const lineItems = (lines["items"] as Record<string, unknown>)["properties"] as Record<string, unknown>[];
    const parent = lineItems.find((p) => p["name"] === "parent") as Record<string, unknown>;
    expect(parent["logicalType"]).toBe("object");
    expect(parent["customProperties"]).toContainEqual({ property: "lutamlModelRef", value: "Codec::Line@default" });
    expect(parent["properties"]).toBeUndefined();
  });

  it("carries enums, numeric facets and permissive physical types", () => {
    const bundle = cloneBundle(cliBundle);
    const draft = asDraft(bundle);
    draft.value_types["status"] = { base: "string", facets: { enumeration: ["draft", "active"] } };
    draft.value_types["bounded"] = { base: "integer", facets: { min_inclusive: 5, max_inclusive: 9007199254740993n } };
    draft.models["Codec::Order@default"].attributes.push(
      { name: "status", type: { kind: "value", id: "status" }, required: false, collection: false, default: { present: false }, initialize_empty: false },
      { name: "bounded", type: { kind: "value", id: "bounded" }, required: false, collection: false, default: { present: false }, initialize_empty: false },
      { name: "level", type: { kind: "builtin", name: "integer" }, required: false, collection: false, default: { present: false }, initialize_empty: false, values: [1, 2] },
    );
    draft.models["Codec::Order@default"].mappings.json.rules.push(
      { key: ["status"], to: "status" },
      { key: ["bounded"], to: "bounded" },
      { key: ["level", "lvl"], to: "level" },
    );
    const contract = exportOdcsContract(bundle, { profile: "strict" });
    expect(odcsValidator(contract), JSON.stringify(odcsValidator.errors)).toBe(true);
    const props = ((contract["schema"] as Record<string, unknown>[])[0] as Record<string, unknown>)["properties"] as Record<string, unknown>[];
    const byName = new Map(props.map((p) => [p["name"] as string, p]));
    expect(byName.get("status")?.["enum"]).toEqual([{ value: "draft" }, { value: "active" }]);
    const bounded = byName.get("bounded") as Record<string, unknown>;
    expect(bounded["logicalTypeOptions"]).toEqual({ minimum: 5 });
    expect(bounded["customProperties"]).toContainEqual({ property: "lutamlMaximum", value: "9007199254740993" });
    const level = byName.get("level") as Record<string, unknown>;
    expect(level["synonyms"]).toEqual([{ synonym: "lvl" }]);
    expect(level["enum"]).toEqual([{ value: 1 }, { value: 2 }]);
    const permissive = exportOdcsContract(bundle, { profile: "permissive" });
    expect(odcsValidator(permissive), JSON.stringify(odcsValidator.errors)).toBe(true);
    const permissiveQty = (((permissive["schema"] as Record<string, unknown>[])[0] as Record<string, unknown>)["properties"] as Record<string, unknown>[]).find((p) => p["name"] === "qty");
    expect(permissiveQty).toMatchObject({ logicalType: "integer", physicalType: "string|number" });
  });

  it("allows explicit metadata options and refuses invalid ODCS identities", () => {
    const contract = exportOdcsContract(cliBundle, {
      id: "my-contract-id",
      name: "Order contract",
      version: "2.3.0",
      status: "active",
      description: "Orders exported for agents",
      customProperties: [{ property: "owner", value: "data-team" }],
    });
    expect(contract).toMatchObject({ id: "my-contract-id", name: "Order contract", version: "2.3.0", status: "active" });
    expect((contract["description"] as Record<string, unknown>)["purpose"]).toBe("Orders exported for agents");
    expect((contract["customProperties"] as { property: string; value: unknown }[]).some((p) => p.property === "owner" && p.value === "data-team")).toBe(true);
    expect(odcsValidator(contract), JSON.stringify(odcsValidator.errors)).toBe(true);
    for (const bad of ["has@at", "has space", "has/slash", "a.b", ""]) {
      expect(infoOf(() => exportOdcsContract(cliBundle, { id: bad }))?.reason, bad).toBe("invalid_document");
    }
    const hookBundle = cloneBundle(cliBundle);
    asDraft(hookBundle).models["Codec::Order@default"].mappings.json.rules[0]!.custom = { to: "hook" };
    expect(infoOf(() => exportOdcsContract(hookBundle))?.reason).toBe("unsupported_mapping");
  });
});
