import { ValidationError, type Json, type JsonObject, type ValidatedBundle } from "./validate.js";

const quote = JSON.stringify;
const pointer = (key: string): string => key.replace(/~/g, "~0").replace(/\//g, "~1");
const object = (value: Json | undefined): JsonObject => value as JsonObject;
const own = (value: object, key: string): boolean => Object.hasOwn(value, key);

function fail(id: string, at: string, detail: string, reason: "invalid_document" | "unsupported_type" = "invalid_document"): never {
  throw new ValidationError(reason, `/models/${pointer(id)}${at}`, detail, id);
}

// Port of lutaml-rs generator::member_identifier / model_names. Registers are
// part of identity, not the type name; normalization collisions must fail.
const rustKeywords = new Set(("Self self super crate type mod fn pub struct enum match ref move use impl trait where loop in as const static let mut async await dyn default return break continue if else while for true false extern unsafe union abstract become box do final macro override priv typeof unsized virtual yield try").split(" "));
const reserved = ("Presence ValidationError ContentToken TextSource QName ExactInteger ExactDecimal Serialize Deserialize String Vec Box Result Option Default bool str char i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64").split(" ");

/** Stable model-ID/type-name map, using the Rust emitter's normalization. */
export function modelNames(validated: ValidatedBundle): Readonly<Record<string, string>> {
  const used = new Set(reserved);
  const models = object(validated.bundle.models);
  const names: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const id of Object.keys(models).sort()) {
    const model = object(models[id]).model as string;
    let name = model.replace(/[^A-Za-z0-9]+/g, "_");
    if (name === "_") name += "Lml";
    if (!name || /^[0-9]/.test(name)) name = `_${name}`;
    if (rustKeywords.has(name)) name += "_";
    if (used.has(name)) fail(id, "", "model type name collision");
    used.add(name);
    names[id] = name;
  }
  return Object.freeze(names);
}

interface Scalar {
  type: string;
  check: string; // expression over v, path and active in the generated validator
  literal: (value: Json) => boolean;
}

const integer = /^-?[0-9]+(?![\s\S])/;
const decimal = /^-?[0-9]+(?:\.[0-9]+)?(?![\s\S])/;

function builtin(name: string, id: string, at: string): Scalar {
  switch (name) {
    case "string": case "token": case "symbol":
      return { type: "string", check: 'typeof v === "string"', literal: v => typeof v === "string" };
    case "boolean":
      return { type: "boolean", check: 'typeof v === "boolean"', literal: v => typeof v === "boolean" };
    case "integer": case "decimal": case "rational": {
      const pattern = name === "integer" ? integer : decimal;
      return { type: "string", check: `typeof v === "string" && ${pattern}.test(v)`,
        literal: v => typeof v === "string" && pattern.test(v) };
    }
    case "hash":
      return { type: "{ [key: string]: $Json }", check: "$object(v) && $json(v)",
        literal: v => v !== null && typeof v === "object" && !Array.isArray(v) };
    default: return fail(id, at, `builtin ${name} requires a lexical codec`, "unsupported_type");
  }
}

function scalar(attr: JsonObject, bundle: JsonObject, names: Readonly<Record<string, string>>, id: string, at: string): Scalar {
  const type = object(attr.type);
  if (type.kind === "model") {
    const name = names[type.id as string]!;
    return { type: name, check: `($validate_${name}(v, path, active), true)`, literal: () => false };
  }
  if (type.kind === "value") {
    const value = object(object(bundle.value_types)[type.id as string]);
    if (Object.keys(object(value.facets)).length) {
      fail(id, `${at}/type`, "named value facets require a trusted codec", "unsupported_type");
    }
    return builtin(value.base as string, id, `${at}/type`);
  }
  return builtin(type.name as string, id, `${at}/type`);
}

interface Field {
  name: string;
  required: boolean;
  scalar: Scalar;
  bounds: { min: number; max: number | null } | null;
  initial: Json | undefined;
}

function field(attr: JsonObject, bundle: JsonObject, names: Readonly<Record<string, string>>, id: string, index: number): Field {
  const at = `/attributes/${index}`;
  for (const flag of ["required", "initialize_empty"]) {
    if (own(attr, flag) && typeof attr[flag] !== "boolean") fail(id, `${at}/${flag}`, "expected a boolean");
  }
  if (own(attr, "discriminator")) fail(id, `${at}/discriminator`, "discriminator needs a codec", "unsupported_type");
  if (attr.name === "__lml_content") fail(id, `${at}/name`, "reserved ordered-content member");
  const item = scalar(attr, bundle, names, id, at);
  if (own(attr, "values")) {
    const values = attr.values;
    if (!Array.isArray(values) || !values.length || values.some(v => !item.literal(v) || v !== null && typeof v === "object") ||
        new Set(values.map(v => quote(v))).size !== values.length) {
      fail(id, `${at}/values`, "expected distinct scalar enum literals matching the type");
    }
    const allowed = values as readonly Json[];
    const literal = item.literal;
    item.literal = v => literal(v) && allowed.includes(v);
    item.type = allowed.map(v => quote(v)).join(" | ");
    item.check = `(${item.check}) && (${allowed.map(v => `v === ${quote(v)}`).join(" || ")})`;
  }
  let bounds: Field["bounds"] = null;
  if (attr.collection !== undefined && attr.collection !== false) {
    const c = attr.collection;
    if (c === null || typeof c !== "object" || Array.isArray(c)) fail(id, `${at}/collection`, "expected collection bounds");
    const spec = c as JsonObject;
    if (Object.keys(spec).some(k => !["min", "max"].includes(k))) {
      fail(id, `${at}/collection`, "custom collections require a binding", "unsupported_type");
    }
    if (typeof spec.min !== "number" || !Number.isSafeInteger(spec.min) || spec.min < 0 ||
        !(spec.max === null || typeof spec.max === "number" && Number.isSafeInteger(spec.max) && spec.max >= spec.min)) {
      fail(id, `${at}/collection`, "invalid inclusive collection bounds");
    }
    bounds = { min: spec.min, max: spec.max as number | null };
  }
  if (attr.initialize_empty && !bounds) fail(id, `${at}/initialize_empty`, "initialize_empty requires a collection");
  let initial: Json | undefined;
  if (own(attr, "default")) {
    const def = attr.default;
    if (def === null || typeof def !== "object" || Array.isArray(def) || typeof object(def).present !== "boolean") {
      fail(id, `${at}/default`, "expected tagged default");
    }
    const d = object(def);
    if (Object.keys(d).some(k => !["present", "value"].includes(k)) || own(d, "value") !== d.present) {
      fail(id, `${at}/default`, "default value must occur exactly when present");
    }
    if (d.present) {
      initial = d.value!;
      const valid = initial === null ? !attr.required : bounds
        ? Array.isArray(initial) && initial.length >= bounds.min && (bounds.max === null || initial.length <= bounds.max) && initial.every(v => item.literal(v))
        : item.literal(initial);
      if (!valid) fail(id, `${at}/default/value`, "default does not match the declared type, enum or bounds");
    }
  }
  if (initial === undefined && attr.initialize_empty) initial = [];
  return { name: attr.name as string, required: attr.required === true, scalar: item, bounds, initial };
}

// Only model mechanics are emitted. No bundle interpreter, mappings or
// application methods are embedded in models.ts.
const runtime = `// Generated by lutaml-model-ts. Keep application behavior in separate files.
type $Json = null | boolean | number | string | $Json[] | { [key: string]: $Json };
class $ValidationError extends globalThis.Error {
  readonly reason = "invalid_document";
  constructor(readonly model_id: string, readonly location: string, readonly detail: string) {
    super(\`invalid_document at \${location || "/"}: \${detail}\`);
    this.name = "ValidationError";
  }
}
function $invalid(id: string, path: string, detail: string): never { throw new $ValidationError(id, path, detail); }
function $object(value: unknown): value is { [key: string]: unknown } {
  return value !== null && typeof value === "object" && !globalThis.Array.isArray(value) &&
    (globalThis.Object.getPrototypeOf(value) === globalThis.Object.prototype || globalThis.Object.getPrototypeOf(value) === null);
}
function $json(value: unknown, active = new globalThis.WeakSet<object>()): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return globalThis.Number.isSafeInteger(value);
  if (!globalThis.Array.isArray(value) && !$object(value)) return false;
  if (active.has(value)) return false;
  active.add(value);
  const keys = globalThis.Reflect.ownKeys(value);
  const valid = keys.every(key => {
    if (globalThis.Array.isArray(value) && key === "length") return true;
    const d = globalThis.Object.getOwnPropertyDescriptor(value, key)!;
    return typeof key === "string" && d.enumerable && globalThis.Object.hasOwn(d, "value") && $json(d.value, active);
  }) && (!globalThis.Array.isArray(value) || keys.length === value.length + 1 &&
    globalThis.Array.from({ length: value.length }, (_, i) => globalThis.Object.hasOwn(value, i)).every(globalThis.Boolean));
  active.delete(value);
  return valid;
}
function $enter(value: unknown, keys: readonly string[], id: string, path: string, active: globalThis.WeakSet<object>): asserts value is { [key: string]: unknown } {
  if (!$object(value)) $invalid(id, path, "expected a model object");
  if (active.has(value)) $invalid(id, path, "cyclic model instance");
  for (const key of globalThis.Reflect.ownKeys(value)) {
    const d = globalThis.Object.getOwnPropertyDescriptor(value, key)!;
    if (typeof key !== "string" || !keys.includes(key) || !d.enumerable || !globalThis.Object.hasOwn(d, "value")) {
      $invalid(id, path, "unknown member or non-JSON property");
    }
  }
  active.add(value);
}
`;

/** Emit standalone models.ts from a validateBundle snapshot. JSON uses model
 * member names; format mappings and application behavior belong in other files.
 * Optional properties represent absence; null remains distinct. Defaults and
 * validation are explicit via each interface's companion object.
 */
export function emitModels(validated: ValidatedBundle): Readonly<Record<"models.ts", string>> {
  const names = modelNames(validated);
  const bundle = validated.bundle;
  let source = runtime;
  for (const [id, name] of Object.entries(names)) {
    const model = object(object(bundle.models)[id]);
    for (const feature of ["ordered_content", "choices"]) {
      if (own(model, feature)) fail(id, `/${feature}`, `${feature} is not supported by this emitter`, "unsupported_type");
    }
    const fields = (model.attributes as readonly Json[]).map((a, i) => field(object(a), bundle, names, id, i));
    source += `\nexport interface ${name} {\n`;
    for (const f of fields) source += `  ${quote(f.name)}?: ${f.bounds ? `(${f.scalar.type})[]` : f.scalar.type} | null;\n`;
    source += `}\nexport const ${name} = {\n`;
    source += `  applyDefaults(value: ${name} = {}): ${name} {\n    const result = { ...value };\n`;
    for (const f of fields) {
      if (f.initial !== undefined) {
        // Parsing a literal gives each call fresh nested defaults and preserves
        // __proto__ as an own key instead of object-literal prototype syntax.
        source += `    if (!globalThis.Object.hasOwn(result, ${quote(f.name)})) globalThis.Object.defineProperty(result, ${quote(f.name)}, { value: globalThis.JSON.parse(${quote(quote(f.initial))}), enumerable: true, writable: true, configurable: true });\n`;
      }
    }
    source += `    return result;\n  },\n  validate(value: unknown): void { $validate_${name}(value, "", new globalThis.WeakSet()); },\n};\n`;
    source += `function $validate_${name}(value: unknown, path: string, active: globalThis.WeakSet<object>): void {\n`;
    source += `  $enter(value, ${quote(fields.map(f => f.name))}, ${quote(id)}, path, active);\n  const parent = path;\n`;
    for (const f of fields) {
      const key = quote(f.name);
      source += `  {\n    const path = parent + ${quote(`/${pointer(f.name)}`)};\n`;
      if (f.required) source += `    if (!globalThis.Object.hasOwn(value, ${key}) || value[${key}] === null) $invalid(${quote(id)}, path, "required member");\n`;
      source += `    if (globalThis.Object.hasOwn(value, ${key}) && value[${key}] !== null) {\n      const v = value[${key}];\n`;
      if (f.bounds) {
        source += `      if (!globalThis.Array.isArray(v) || v.length < ${f.bounds.min}${f.bounds.max === null ? "" : ` || v.length > ${f.bounds.max}`} || !$json(v)) $invalid(${quote(id)}, path, "invalid collection");\n`;
        source += `      v.forEach((v: unknown, index: number) => { const path = parent + ${quote(`/${pointer(f.name)}/`)} + index; if (!(${f.scalar.check})) $invalid(${quote(id)}, path, "invalid collection item"); });\n`;
      } else {
        source += `      if (!(${f.scalar.check})) $invalid(${quote(id)}, path, "invalid member type or value");\n`;
      }
      source += `    }\n  }\n`;
    }
    source += `  active.delete(value);\n}\n`;
  }
  return Object.freeze({ "models.ts": source });
}
