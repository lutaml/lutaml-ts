import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { emitModels, modelNames, validateBundle, ValidationError } from "../src/index.js";

// As in validate.test.ts, mutations begin with untrusted JSON.
function fixture(): any {
  return JSON.parse(readFileSync(new URL("../../test/fixtures/valid.json", import.meta.url), "utf8"));
}
const childId = "BundleFixture::Child@default";
const recordId = "BundleFixture::Record@default";
const require = createRequire(import.meta.url);

function attribute(name: string, type = "string", extra: object = {}): any {
  return { name, type: { kind: "builtin", name: type }, ...extra };
}
function addModel(bundle: any, name: string, attributes: any[] = []): void {
  bundle.models[`${name}@default`] = { lml: 2, model: name, register: "default", attributes };
}

async function compiled(bundle: any, consumer: string, run: (models: any) => void): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "lutaml-ts-emitter-"));
  try {
    const sources = emitModels(validateBundle(bundle));
    assert.deepEqual(Object.keys(sources), ["models.ts"]);
    writeFileSync(join(directory, "models.ts"), sources["models.ts"]);
    writeFileSync(join(directory, "consumer.ts"), consumer);
    writeFileSync(join(directory, "package.json"), '{"type":"module"}');
    writeFileSync(join(directory, "tsconfig.json"), JSON.stringify({
      compilerOptions: {
        strict: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true,
        target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", types: [],
        noEmitOnError: true, declaration: true,
      },
      files: ["models.ts", "consumer.ts"],
    }));
    try {
      execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", directory], { encoding: "utf8" });
    } catch (error) {
      assert.fail(String((error as { stdout?: string }).stdout ?? error));
    }
    run(await import(pathToFileURL(join(directory, "models.js")).href));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function invalid(fn: () => void, location: string, modelId = recordId): void {
  assert.throws(fn, (error: any) => {
    assert.equal(error.name, "ValidationError");
    assert.equal(error.reason, "invalid_document");
    assert.equal(error.model_id, modelId);
    assert.equal(error.location, location);
    return true;
  });
}

test("emits the Ruby fixture as standalone TypeScript and round-trips a fixture instance", async () => {
  await compiled(fixture(), `
    import { BundleFixture_Record, BundleFixture_Child } from "./models.js";
    const record: BundleFixture_Record = { child: BundleFixture_Child.applyDefaults(), code: "茶", enabled: false };
    BundleFixture_Record.validate(record);
    // @ts-expect-error nested models retain their member types
    const bad: BundleFixture_Record = { child: { label: false } };
    // @ts-expect-error named string values are not untyped JSON
    const badCode: BundleFixture_Record = { code: 2 };
  `, models => {
    const child = models.BundleFixture_Child;
    const record = models.BundleFixture_Record;
    const input = { child: child.applyDefaults(), code: "茶", enabled: false };
    record.validate(input);
    const text = JSON.stringify(input);
    const decoded = JSON.parse(text);
    record.validate(decoded);
    assert.deepEqual(decoded, input);
    assert.equal(decoded.child.label, "café/茶 😀");
    assert.deepEqual(decoded.child.meta, fixture().models[childId].attributes[1].default.value);
    assert.deepEqual(record.applyDefaults(), { enabled: false });
    assert.deepEqual(record.applyDefaults({ enabled: null }), { enabled: null });
    assert.deepEqual(child.applyDefaults({ label: "", meta: null }), { label: "", meta: null });
    assert.deepEqual(JSON.parse(JSON.stringify({ child: null })), { child: null });
    record.validate({ child: null });
    record.validate({});
    const first = child.applyDefaults();
    first.meta["2"] = "changed";
    assert.equal(child.applyDefaults().meta["2"], null);
    const original = {};
    child.applyDefaults(original);
    assert.deepEqual(original, {});
    invalid(() => record.validate({ enabled: "false" }), "/enabled");
    invalid(() => record.validate({ child: { label: 3 } }), "/child/label", childId);
    invalid(() => record.validate({ enabled: undefined }), "/enabled");
    invalid(() => record.validate({ unexpected: true }), "");
    invalid(() => record.validate([]), "");
    let called = false;
    const getter = Object.defineProperty({}, "enabled", { enumerable: true, get() { called = true; return false; } });
    invalid(() => record.validate(getter), "");
    assert.equal(called, false);
  });
});

test("compiles recursive models, literal enums, exact numbers, collections and unusual member names", async () => {
  const bundle = fixture();
  addModel(bundle, "Node", [
    attribute("required", "boolean", { required: true }),
    attribute("next", "string", { type: { kind: "model", id: "Node@default" } }),
    attribute("items", "integer", { collection: { min: 1, max: 2 } }),
    attribute("amount", "decimal"), attribute("ratio", "rational"),
    attribute("mode", "string", { values: ["a", "b"], default: { present: true, value: "a" } }),
    attribute("empty", "string", { collection: { min: 0, max: null }, initialize_empty: true }),
    attribute("dash-name"), attribute("dash_name"), attribute("a~/b"), attribute("\"; throw new Error(); //"),
    attribute("__proto__", "hash", { default: { present: true, value: JSON.parse('{"__proto__":{"safe":true}}') } }),
  ]);
  // Rust naming permits these; emitted helpers must not shadow JS globals.
  for (const name of ["Object", "Array", "JSON", "Number", "WeakSet", "Record", "Error", "Reflect", "Boolean"]) addModel(bundle, name);
  await compiled(bundle, `
    import { Node } from "./models.js";
    const n: Node = { required: true, next: { required: false }, items: ["9007199254740993"], mode: "a" };
    Node.validate(n);
    // @ts-expect-error exact integers use lexical strings
    const bad: Node = { items: [9007199254740993] };
    // @ts-expect-error enum literals retain their types
    const badEnum: Node = { mode: "c" };
  `, models => {
    const node = models.Node;
    const validate = (value: unknown): void => node.validate(value);
    const id = "Node@default";
    const data = { required: false, next: { required: true }, items: ["9007199254740993"], amount: "-0.1234567890123456789", ratio: "0.125" };
    validate(data);
    assert.deepEqual(JSON.parse(JSON.stringify(data)), data);
    invalid(() => validate({}), "/required", id);
    invalid(() => validate({ required: null }), "/required", id);
    invalid(() => validate({ required: true, next: {} }), "/next/required", id);
    for (const items of [[], ["1", "2", "3"], [1], [null], new Array(1), ["1\n"]]) {
      assert.throws(() => validate({ required: true, items }));
    }
    for (const amount of [1, "1e3", "1.", "1/2", "NaN", "1\n"]) {
      invalid(() => validate({ required: true, amount }), "/amount", id);
    }
    invalid(() => validate({ required: true, mode: "c" }), "/mode", id);
    invalid(() => validate({ required: true, "a~/b": 5 }), "/a~0~1b", id);
    const cycle: any = { required: true }; cycle.next = cycle;
    invalid(() => validate(cycle), "/next", id);
    const defaults = node.applyDefaults({ required: true });
    assert.equal(defaults.mode, "a");
    assert.deepEqual(defaults.empty, []);
    assert.equal(Object.hasOwn(defaults, "__proto__"), true);
    assert.deepEqual(defaults.__proto__, JSON.parse('{"__proto__":{"safe":true}}'));
    validate(defaults);
    defaults.empty.push("changed");
    assert.deepEqual(node.applyDefaults().empty, []);
    assert.equal(Object.getPrototypeOf(defaults), Object.prototype);
  });
});

test("uses Rust stable names, rejects collisions, and emits deterministic output", () => {
  const bundle = fixture();
  addModel(bundle, "Self");
  addModel(bundle, "A___B");
  const validated = validateBundle(bundle);
  assert.deepEqual({ ...modelNames(validated) }, {
    "A___B@default": "A_B", [childId]: "BundleFixture_Child", [recordId]: "BundleFixture_Record", "Self@default": "Self_",
  });
  bundle.models = Object.fromEntries(Object.entries(bundle.models).reverse());
  assert.equal(emitModels(validateBundle(bundle))["models.ts"], emitModels(validated)["models.ts"]);
  addModel(bundle, "A::B");
  assert.throws(() => emitModels(validateBundle(bundle)), ValidationError);
  const reserved = fixture(); addModel(reserved, "Presence");
  assert.throws(() => modelNames(validateBundle(reserved)), ValidationError);
});

const badDeclarations: [string, (b: any, a: any) => void, string][] = [
  ["wrong required flag", (_b, a) => { a.required = "yes"; }, "invalid_document"],
  ["wrong default", (_b, a) => { a.default.value = false; }, "invalid_document"],
  ["missing default payload", (_b, a) => { delete a.default.value; }, "invalid_document"],
  ["negative bounds", (_b, a) => { a.collection = { min: -1, max: 2 }; }, "invalid_document"],
  ["reversed bounds", (_b, a) => { a.collection = { min: 3, max: 2 }; }, "invalid_document"],
  ["scalar initialize_empty", (_b, a) => { a.initialize_empty = true; }, "invalid_document"],
  ["empty enum", (_b, a) => { a.values = []; }, "invalid_document"],
  ["duplicate enum", (_b, a) => { a.values = ["a", "a"]; }, "invalid_document"],
  ["out-of-enum default", (_b, a) => { a.values = ["a"]; }, "invalid_document"],
  ["unsupported builtin", (_b, a) => { a.type.name = "date"; }, "unsupported_type"],
  ["custom collection", (_b, a) => { a.collection = { min: 0, max: null, class: "Custom" }; }, "unsupported_type"],
  ["unhandled facets", b => { b.value_types["BundleFixture::Code@default"].facets = { pattern: "abc" }; }, "unsupported_type"],
  ["ordered content", b => { b.models[childId].ordered_content = { member: "__lml_content", version: 1 }; }, "unsupported_type"],
  ["discriminator", (b, _a) => { b.models[recordId].attributes[0].discriminator = { attribute: "label", cases: { child: childId } }; }, "unsupported_type"],
];
for (const [name, mutate, reason] of badDeclarations) {
  test(`refuses ${name} during generation`, () => {
    const bundle = fixture();
    mutate(bundle, bundle.models[childId].attributes[0]);
    assert.throws(() => emitModels(validateBundle(bundle)), (error: any) => {
      assert.ok(error instanceof ValidationError);
      assert.equal(error.reason, reason);
      assert.ok(error.location.startsWith("/models/"));
      assert.ok(error.model_id);
      return true;
    });
  });
}
