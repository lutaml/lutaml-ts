import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { validateBundle, ValidationError, type ErrorReason, type ValidationOptions } from "../src/validate.js";

// Mutation tests deliberately start from untrusted parsed JSON.
function fixture(name = "valid"): any {
  return JSON.parse(readFileSync(new URL(`../../test/fixtures/${name}.json`, import.meta.url), "utf8"));
}
const childId = "BundleFixture::Child@default";
const recordId = "BundleFixture::Record@default";
const valueId = "BundleFixture::Code@default";
const recordAt = `/models/${recordId}`;
const childAt = `/models/${childId}`;
const pins = fixture("checksums") as { bundle: string; models: Record<string, string> };
const pinned: ValidationOptions = { expectedChecksum: pins.bundle, expectedModelChecksums: pins.models };

function rejected(input: unknown, reason: ErrorReason, location: string, options?: ValidationOptions): ValidationError {
  let result: ValidationError | undefined;
  assert.throws(() => validateBundle(input, options), error => {
    assert.ok(error instanceof ValidationError, `expected ValidationError, got ${String(error)}`);
    assert.equal(error.reason, reason);
    assert.equal(error.location, location);
    result = error;
    return true;
  });
  return result!;
}

test("validates a real Ruby export and matches every independently generated digest", () => {
  const result = validateBundle(fixture(), pinned);
  assert.equal(result.checksum, pins.bundle);
  assert.deepEqual(result.modelChecksums, pins.models);
  assert.deepEqual(JSON.parse(JSON.stringify(result.bundle)), fixture());
});

test("agrees with Ruby canonical bytes for numeric keys, Unicode and required escapes", () => {
  const canonical = fixture("canonical").bundle as string;
  assert.ok(canonical.includes('"10":false,"2":null'));
  assert.ok(canonical.indexOf('"\uE000"') < canonical.indexOf('"😀"'));
  assert.ok(canonical.includes("café/茶 😀"));
  assert.ok(canonical.includes("e\u0301"));
  const expected = `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
  assert.equal(validateBundle(fixture()).checksum, expected);
});

test("rejects the tampered fixture against the pinned semantic checksum", () => {
  rejected(fixture("tampered"), "checksum_mismatch", "", pinned);
});

test("rejects tampered full model content against its model checksum", () => {
  const error = rejected(fixture("tampered"), "checksum_mismatch", childAt, { expectedModelChecksums: pins.models });
  assert.equal(error.model_id, childId);
});

test("rejects the missing capability fixture with model context", () => {
  const error = rejected(fixture("missing-capability"), "capability_missing", `${recordAt}/mappings/xml`);
  assert.equal(error.model_id, recordId);
});

test("rejects a target lacking a required capability", () => {
  rejected(fixture(), "capability_missing", "/capabilities/1", { supportedCapabilities: ["json"] });
});

test("rejects unknown capabilities unless the caller explicitly supports them", () => {
  const input = fixture();
  input.capabilities.push("z.future");
  rejected(input, "capability_missing", "/capabilities/2");
  validateBundle(input, { supportedCapabilities: ["json", "xml", "z.future"] });
});

test("provenance and object insertion order do not change semantic identity", () => {
  const input = fixture();
  input.provenance = { source_revision: "different", nested: [null, false, ""] };
  function reverse(value: any): any {
    if (Array.isArray(value)) return value.map(reverse);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, reverse(child)]));
    }
    return value;
  }
  assert.equal(validateBundle(reverse(input), pinned).checksum, pins.bundle);
  delete input.provenance;
  assert.equal(validateBundle(input, pinned).checksum, pins.bundle);
});

test("declaration array order is part of the checksum", () => {
  const input = fixture();
  input.models[recordId].attributes.reverse();
  rejected(input, "checksum_mismatch", "", pinned);
});

test("returns an independent deeply frozen snapshot", () => {
  const input = fixture();
  const result = validateBundle(input, pinned);
  input.models[childId].attributes[0].default.value = "after validation";
  assert.equal(JSON.stringify(result.bundle), JSON.stringify(fixture()));
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.modelChecksums));
  function frozen(value: any): void {
    if (value !== null && typeof value === "object") {
      assert.ok(Object.isFrozen(value));
      Object.values(value).forEach(frozen);
    }
  }
  frozen(result.bundle);
  assert.equal(Object.isFrozen(input.models), false);
});

const mutations: [string, (input: any) => void, ErrorReason, string][] = [
  ["unknown bundle version", b => { b.lml_bundle = 2; }, "unsupported_version", "/lml_bundle"],
  ["string bundle version", b => { b.lml_bundle = "1"; }, "unsupported_version", "/lml_bundle"],
  ["missing bundle version", b => { delete b.lml_bundle; }, "invalid_document", "/lml_bundle"],
  ["legacy model in bundle", b => { b.models[childId].lml = 1; }, "unsupported_version", `${childAt}/lml`],
  ["unknown model version", b => { b.models[childId].lml = 3; }, "unsupported_version", `${childAt}/lml`],
  ["ID mismatch", b => { b.models[childId].model = "Other"; }, "invalid_document", childAt],
  ["invalid model name", b => { b.models[childId].model = "not portable"; }, "invalid_document", childAt],
  ["invalid register", b => { b.models[childId].register = "has space"; }, "invalid_document", childAt],
  ["register with trailing newline", b => {
    b.models["BundleFixture::Child@default\n"] = { ...b.models[childId], register: "default\n" };
  }, "invalid_document", "/models/BundleFixture::Child@default\n"],
  ["implicit register", b => { delete b.models[childId].register; }, "invalid_document", `${childAt}/register`],
  ["duplicate model name", b => {
    b.models["BundleFixture::Child@other"] = { ...b.models[childId], register: "other" };
  }, "duplicate_id", "/models/BundleFixture::Child@other"],
  ["duplicate roots", b => { b.roots.push(recordId); }, "duplicate_id", "/roots"],
  ["duplicate capabilities", b => { b.capabilities.push("xml"); }, "duplicate_id", "/capabilities"],
  ["unsorted roots", b => { b.roots = [recordId, childId]; }, "invalid_document", "/roots"],
  ["unsorted capabilities", b => { b.capabilities.reverse(); }, "invalid_document", "/capabilities"],
  ["dangling root", b => { b.roots = ["Gone@default"]; }, "dangling_reference", "/roots/0"],
  ["dangling model", b => { b.models[recordId].attributes[0].type.id = "Gone@default"; }, "dangling_reference", `${recordAt}/attributes/0/type/id`],
  ["dangling value", b => { delete b.value_types[valueId]; }, "dangling_reference", `${recordAt}/attributes/1/type/id`],
  ["wrong reference table", b => { b.models[recordId].attributes[0].type.id = valueId; }, "dangling_reference", `${recordAt}/attributes/0/type/id`],
  ["unknown type", b => { b.models[childId].attributes[0].type.kind = "future"; }, "unknown_type", `${childAt}/attributes/0/type/kind`],
  ["unknown builtin", b => { b.models[childId].attributes[0].type.name = "future"; }, "unknown_type", `${childAt}/attributes/0/type/name`],
  ["unsupported double", b => { b.value_types[valueId].base = "double"; }, "unsupported_type", `/value_types/${valueId}/base`],
  ["invalid value ID", b => { b.value_types.bad = b.value_types[valueId]; }, "invalid_document", "/value_types/bad"],
  ["model and value ID collision", b => { b.value_types[childId] = b.value_types[valueId]; }, "duplicate_id", `/value_types/${childId}`],
  ["duplicate attributes", b => { b.models[childId].attributes.push(b.models[childId].attributes[0]); }, "duplicate_id", `${childAt}/attributes/2/name`],
  ["unknown format", b => { b.models[childId].mappings.csv = {}; }, "unsupported_format", `${childAt}/mappings/csv`],
  ["unknown bundle field", b => { b["extra~/field"] = {}; }, "invalid_document", "/extra~0~1field"],
  ["unknown model field", b => { b.models[childId].future = {}; }, "invalid_document", `${childAt}/future`],
  ["non-object provenance", b => { b.provenance = null; }, "invalid_document", "/provenance"],
  ["non-object model", b => { b.models[childId] = null; }, "invalid_document", childAt],
  ["missing attributes", b => { delete b.models[childId].attributes; }, "invalid_document", `${childAt}/attributes`],
  ["missing capabilities", b => { delete b.capabilities; }, "invalid_document", "/capabilities"],
  ["missing values table", b => { delete b.value_types; }, "invalid_document", "/value_types"],
  ["bad ordered content", b => { b.models[childId].ordered_content = { member: "wrong", version: 1 }; }, "invalid_ordered_content", `${childAt}/ordered_content`],
  ["dangling rule attribute", b => { b.models[childId].mappings.json.rules[0].to = "missing"; }, "dangling_reference", `${childAt}/mappings/json/rules/0/to`],
];
for (const [name, mutate, reason, location] of mutations) {
  test(`rejects ${name}`, () => {
    const input = fixture();
    mutate(input);
    rejected(input, reason, location);
  });
}

test("allows a closed recursive model graph", () => {
  const input = fixture();
  input.models[recordId].attributes[0].type.id = recordId;
  validateBundle(input);
});

test("checks discriminator targets and attributes, including escaped wire keys", () => {
  const input = fixture();
  const disc = { attribute: "label", cases: { "a~/b": childId } };
  input.models[recordId].attributes[0].discriminator = disc;
  validateBundle(input);
  disc.attribute = "missing";
  rejected(input, "unknown_discriminator", `${recordAt}/attributes/0/discriminator/attribute`);
  disc.attribute = "label";
  disc.cases["a~/b"] = "Missing@default";
  rejected(input, "dangling_reference", `${recordAt}/attributes/0/discriminator/cases/a~0~1b`);
});

test("checks discriminator references inside nested mapping sequences", () => {
  const input = fixture();
  input.models[recordId].mappings.xml.sequence = [{ kind: "sequence", members: [
    { kind: "element", to: "child", discriminator: { attribute: "label", cases: { child: "Missing@default" } } },
  ] }];
  rejected(input, "dangling_reference", `${recordAt}/mappings/xml/sequence/0/members/0/discriminator/cases/child`);
});

test("checks choice versions, capabilities and attribute references", () => {
  const input = fixture();
  const spec = { version: 1, validation: "explicit", groups: [
    { min: 0, max: 1, format: null, members: [{ attribute: "child" }] },
  ] };
  input.models[recordId].choices = spec;
  rejected(input, "capability_missing", `${recordAt}/choices`);
  input.capabilities = ["json", "model.choices.v1", "xml"];
  validateBundle(input);
  spec.version = 2;
  rejected(input, "unsupported_version", `${recordAt}/choices/version`);
  spec.version = 1;
  spec.groups[0]!.members[0]!.attribute = "missing";
  rejected(input, "dangling_reference", `${recordAt}/choices/groups/0/members/0/attribute`);
});

for (const [label, value] of [
  ["undefined", undefined], ["NaN", NaN], ["infinity", Infinity], ["fractional number", 0.1],
  ["unsafe integer", 2 ** 53], ["bigint", 1n], ["function", () => 1], ["symbol", Symbol("x")],
  ["unpaired high surrogate", "\ud800"], ["unpaired low surrogate", "\udc00"],
  ["Date", new Date()], ["Map", new Map()], ["sparse array", new Array(1)],
] as const) {
  test(`rejects non-neutral ${label} without silent data loss`, () => {
    const input = fixture();
    input.provenance.bad = value;
    rejected(input, "invalid_document", "/provenance/bad");
  });
}

test("rejects cyclic input with a named error before overflowing the stack", () => {
  const input = fixture();
  input.provenance.loop = input.provenance;
  assert.throws(() => validateBundle(input), error => error instanceof ValidationError && error.reason === "invalid_document");
});

test("rejects array properties that only resemble indices", () => {
  const input = fixture();
  input.provenance.bad = Object.assign(new Array(1), { "0\n": "not an index" });
  rejected(input, "invalid_document", "/provenance/bad/0\n");
});

test("never executes getters or toJSON on untrusted input", () => {
  const input = fixture();
  let invoked = false;
  Object.defineProperty(input.provenance, "getter", { enumerable: true, get() { invoked = true; return 1; } });
  rejected(input, "invalid_document", "/provenance/getter");
  assert.equal(invoked, false);
  delete input.provenance;
  input.toJSON = () => { invoked = true; return {}; };
  rejected(input, "invalid_document", "/toJSON");
  assert.equal(invoked, false);
});

test("does not resolve references through Object.prototype", () => {
  const input = fixture();
  input.roots = ["constructor"];
  rejected(input, "dangling_reference", "/roots/0");
});

test("retains __proto__ data safely in the copied tree and checksum", () => {
  const input = fixture();
  input.provenance = JSON.parse('{"__proto__":{"polluted":true}}');
  const result = validateBundle(input, pinned);
  assert.equal(Object.getPrototypeOf(result.bundle.provenance), null);
  assert.equal(ownProperty(result.bundle.provenance, "__proto__"), true);
});
function ownProperty(value: unknown, key: string): boolean {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key);
}

test("refuses malformed or dangling checksum pins", () => {
  rejected(fixture(), "invalid_document", "", { expectedChecksum: "sha256:ABC" });
  rejected(fixture(), "invalid_document", "", { expectedChecksum: `${pins.bundle}\n` });
  rejected(fixture(), "dangling_reference", "/models/Missing@default", {
    expectedModelChecksums: { "Missing@default": pins.models[childId]! },
  });
});

test("an empty graph validates when all required tables are supplied", () => {
  validateBundle({ lml_bundle: 1, roots: [], models: {}, value_types: {}, capabilities: [] });
});
