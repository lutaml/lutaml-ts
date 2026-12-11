import { createHash } from "node:crypto";

export type Json = null | boolean | number | string | JsonObject | readonly Json[];
export interface JsonObject { readonly [key: string]: Json }
type ObjectValue = Record<string, Json>;

export type ErrorReason =
  | "unsupported_version" | "invalid_document" | "duplicate_id"
  | "dangling_reference" | "unknown_type" | "unsupported_type"
  | "unsupported_format" | "unknown_discriminator" | "invalid_ordered_content"
  | "checksum_mismatch" | "capability_missing";

export class ValidationError extends Error {
  readonly reason: ErrorReason;
  readonly location: string;
  readonly model_id: string | null;
  readonly detail: string;

  constructor(reason: ErrorReason, location: string, detail: string, modelId: string | null = null) {
    super(`${reason} at ${location || "/"}: ${detail}`);
    this.name = "ValidationError";
    this.reason = reason;
    this.location = location;
    this.model_id = modelId;
    this.detail = detail;
  }
}

export interface ValidationOptions {
  /** External semantic digest: provenance is excluded. */
  readonly expectedChecksum?: string;
  /** External digests of complete model documents, keyed by stable ID. */
  readonly expectedModelChecksums?: Readonly<Record<string, string>>;
  /** Capabilities available to the consuming target. */
  readonly supportedCapabilities?: readonly string[];
}

export interface ValidatedBundle {
  readonly bundle: JsonObject;
  readonly checksum: string;
  readonly modelChecksums: Readonly<Record<string, string>>;
}

const FORMATS = ["json", "xml", "yaml", "toml"];
const CAPABILITIES = [...FORMATS, "model.choices.v1"];
const BUILTINS = new Set([
  "string", "token", "uri", "email", "hostname", "ip", "boolean", "integer", "decimal",
  "float", "rational", "date", "time", "date_time", "time_without_date", "duration", "qname",
  "base64_binary", "hex_binary", "symbol", "hash", "email_address", "ip_v4_address",
  "ip_v6_address", "uuid", "reference", "uri_reference", "date_with_timezone",
  "date_time_with_timezone", "day_time_duration", "year_month_duration", "positive_integer",
  "non_negative_integer", "g_year", "g_year_month", "g_month", "g_month_day", "g_day", "idrefs", "nmtokens",
]);
const MODEL_NAME = /^[A-Z]\w*(?:::[A-Z]\w*)*(?![\s\S])/;
const REGISTER = /^[A-Za-z0-9_.:-]+(?![\s\S])/;
const ID = /^[A-Z]\w*(?:::[A-Z]\w*)*@[A-Za-z0-9_.:-]+(?![\s\S])/;
const own = (value: object, key: string): boolean => Object.hasOwn(value, key);
const pointer = (at: string, key: string | number): string =>
  `${at}/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}`;

function fail(reason: ErrorReason, at: string, detail: string): never {
  const id = at.startsWith("/models/") ? at.split("/")[2]!.replace(/~1/g, "/").replace(/~0/g, "~") : null;
  throw new ValidationError(reason, at, detail, id);
}

function object(value: Json | undefined, at: string): ObjectValue {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail("invalid_document", at, "expected an object");
  }
  return value as ObjectValue;
}

function array(value: Json | undefined, at: string): readonly Json[] {
  if (!Array.isArray(value)) fail("invalid_document", at, "expected an array");
  return value as readonly Json[];
}

function string(value: Json | undefined, at: string): string {
  if (typeof value !== "string" || value.length === 0) fail("invalid_document", at, "expected a non-empty string");
  return value;
}

function keys(value: ObjectValue, allowed: string[], at: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail("invalid_document", pointer(at, key), "unknown declaration");
  }
}

function version(value: ObjectValue, field: string, supported: number, at: string): void {
  if (!own(value, field)) fail("invalid_document", pointer(at, field), "missing version");
  if (value[field] !== supported) fail("unsupported_version", pointer(at, field), `expected version ${supported}`);
}

// Compare UTF-8 bytes, matching Ruby, including supplementary Unicode keys.
function compare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function sortedStrings(value: Json | undefined, at: string): string[] {
  const list = array(value, at).map((item, i) => string(item, pointer(at, i)));
  if (new Set(list).size !== list.length) fail("duplicate_id", at, "duplicate entry");
  if (list.some((item, i) => i > 0 && compare(list[i - 1]!, item) > 0)) {
    fail("invalid_document", at, "entries must be sorted");
  }
  return list;
}

// Copy without invoking getters or toJSON; reject values JSON.stringify would lose.
function snapshot(value: unknown, at = "", depth = 0): Json {
  if (typeof value === "string") {
    for (let i = 0; i < value.length; i++) {
      const unit = value.charCodeAt(i);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = value.charCodeAt(++i);
        if (!(next >= 0xdc00 && next <= 0xdfff)) fail("invalid_document", at, "invalid Unicode");
      } else if (unit >= 0xdc00 && unit <= 0xdfff) fail("invalid_document", at, "invalid Unicode");
    }
    return value;
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value !== "object" || value === null) fail("invalid_document", at, "expected neutral JSON data with safe integers");
  if (depth >= 100) fail("invalid_document", at, "nesting exceeds 100 levels");
  const isArray = Array.isArray(value);
  const proto: unknown = Object.getPrototypeOf(value);
  if (!isArray && proto !== Object.prototype && proto !== null) fail("invalid_document", at, "expected a plain object");
  const out: ObjectValue = Object.create(null) as ObjectValue;
  const items: Json[] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (isArray && key === "length") continue;
    if (typeof key !== "string") fail("invalid_document", at, "symbol keys are not JSON");
    snapshot(key, at, depth + 1);
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    const loc = pointer(at, key);
    if (!descriptor.enumerable || !own(descriptor, "value")) fail("invalid_document", loc, "expected a JSON data property");
    if (isArray && (!/^(0|[1-9][0-9]*)(?![\s\S])/.test(key) || Number(key) !== items.length)) {
      fail("invalid_document", loc, "expected a dense array without extra properties");
    }
    const child = snapshot(descriptor.value, loc, depth + 1);
    if (isArray) items.push(child);
    else out[key] = child;
  }
  if (isArray && items.length !== value.length) fail("invalid_document", at, "sparse array");
  return Object.freeze(isArray ? items : out);
}

// Build bytes directly: JSON.stringify reorders integer-like object keys.
function canonical(value: Json): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const obj = value as JsonObject;
  return `{${Object.keys(obj).sort(compare).map(key => `${JSON.stringify(key)}:${canonical(obj[key]!)}`).join(",")}}`;
}

function digest(value: Json): string {
  return `sha256:${createHash("sha256").update(canonical(value), "utf8").digest("hex")}`;
}

function checkDigest(expected: string, actual: string, at: string): void {
  if (typeof expected !== "string" || !/^sha256:[0-9a-f]{64}(?![\s\S])/.test(expected)) {
    fail("invalid_document", at, "expected sha256:<64 lowercase hex>");
  }
  if (expected !== actual) fail("checksum_mismatch", at, "checksum differs from expected digest");
}

function builtin(value: Json | undefined, at: string): void {
  const name = string(value, at);
  if (name === "double") fail("unsupported_type", at, "no lossless double contract");
  if (!BUILTINS.has(name)) fail("unknown_type", at, `unknown builtin ${name}`);
}

function reference(value: Json | undefined, table: ObjectValue, at: string): string {
  const id = string(value, at);
  if (!own(table, id)) fail("dangling_reference", at, `missing target ${id}`);
  return id;
}

function discriminator(value: Json, models: ObjectValue, at: string): void {
  const disc = object(value, at);
  keys(disc, ["attribute", "cases"], at);
  const name = string(disc.attribute, `${at}/attribute`);
  const cases = object(disc.cases, `${at}/cases`);
  if (Object.keys(cases).length === 0) fail("unknown_discriminator", `${at}/cases`, "no discriminator cases");
  for (const [wire, target] of Object.entries(cases)) {
    const id = reference(target, models, pointer(`${at}/cases`, wire));
    const doc = object(models[id], pointer("/models", id));
    const attrs = array(doc.attributes, `${pointer("/models", id)}/attributes`);
    if (!attrs.some(attr => object(attr, at).name === name)) {
      fail("unknown_discriminator", `${at}/attribute`, `target ${id} has no attribute ${name}`);
    }
  }
}

function rules(value: Json, models: ObjectValue, names: Set<string>, at: string): void {
  array(value, at).forEach((value, i) => {
    const loc = pointer(at, i);
    const rule = object(value, loc);
    if (own(rule, "to") && rule.to !== null && !names.has(string(rule.to, `${loc}/to`))) {
      fail("dangling_reference", `${loc}/to`, "unknown attribute");
    }
    if (own(rule, "discriminator")) discriminator(rule.discriminator!, models, `${loc}/discriminator`);
    if (own(rule, "members")) rules(rule.members!, models, names, `${loc}/members`);
  });
}

function choices(value: Json, names: Set<string>, at: string): void {
  const spec = object(value, at);
  keys(spec, ["version", "validation", "groups"], at);
  version(spec, "version", 1, at);
  if (spec.validation !== "explicit") fail("invalid_document", `${at}/validation`, "expected explicit validation");
  function group(value: Json, loc: string): void {
    const item = object(value, loc);
    keys(item, ["min", "max", "format", "members"], loc);
    if (typeof item.min !== "number" || item.min < 0 ||
        !(item.max === null || typeof item.max === "number" && item.max >= 0)) {
      fail("invalid_document", loc, "invalid choice bounds");
    }
    if (item.format !== null && item.format !== "xml") fail("unsupported_format", `${loc}/format`, "expected XML or null");
    array(item.members, `${loc}/members`).forEach((value, i) => {
      const memberAt = `${loc}/members/${i}`;
      const member = object(value, memberAt);
      if (Object.keys(member).length !== 1) fail("invalid_document", memberAt, "expected one choice or attribute");
      if (own(member, "choice")) group(member.choice!, `${memberAt}/choice`);
      else if (!names.has(string(member.attribute, `${memberAt}/attribute`))) {
        fail("dangling_reference", `${memberAt}/attribute`, "unknown choice attribute");
      }
    });
  }
  array(spec.groups, `${at}/groups`).forEach((value, i) => group(value, `${at}/groups/${i}`));
}

/** Validate bundle identity, graph closure, capabilities and optional checksum pins.
 * Accepts a parsed JSON tree; does not materialize classes or execute mappings.
 */
export function validateBundle(input: unknown, options: ValidationOptions = {}): ValidatedBundle {
  const bundle = object(snapshot(input), "");
  version(bundle, "lml_bundle", 1, "");
  keys(bundle, ["lml_bundle", "roots", "models", "value_types", "capabilities", "provenance"], "");
  const models = object(bundle.models, "/models");
  const values = object(bundle.value_types, "/value_types");
  const roots = sortedStrings(bundle.roots, "/roots");
  const caps = sortedStrings(bundle.capabilities, "/capabilities");
  if (own(bundle, "provenance")) object(bundle.provenance, "/provenance");
  const supported = options.supportedCapabilities ?? CAPABILITIES;
  caps.forEach((cap, i) => {
    if (!supported.includes(cap)) fail("capability_missing", `/capabilities/${i}`, `target lacks ${cap}`);
  });
  for (const [id, value] of Object.entries(values)) {
    const at = pointer("/value_types", id);
    if (!ID.test(id)) fail("invalid_document", at, "invalid stable ID");
    if (own(models, id)) fail("duplicate_id", at, "ID is also a model");
    const def = object(value, at);
    keys(def, ["base", "facets"], at);
    builtin(def.base, `${at}/base`);
    object(def.facets, `${at}/facets`);
  }
  const names = new Set<string>();
  for (const [id, value] of Object.entries(models)) {
    const at = pointer("/models", id);
    const doc = object(value, at);
    version(doc, "lml", 2, at);
    keys(doc, ["lml", "model", "register", "attributes", "mappings", "ordered_content", "choices"], at);
    const name = string(doc.model, `${at}/model`);
    const register = string(doc.register, `${at}/register`);
    if (!MODEL_NAME.test(name) || !REGISTER.test(register) || id !== `${name}@${register}`) {
      fail("invalid_document", at, "key must match portable Model@register identity");
    }
    if (names.has(name)) fail("duplicate_id", at, "model name declared more than once");
    names.add(name);
    const attributes = array(doc.attributes, `${at}/attributes`);
    const attrNames = new Set<string>();
    attributes.forEach((value, i) => {
      const loc = `${at}/attributes/${i}`;
      const attr = object(value, loc);
      keys(attr, ["name", "type", "required", "collection", "default", "initialize_empty", "values", "discriminator"], loc);
      const attrName = string(attr.name, `${loc}/name`);
      if (attrNames.has(attrName)) fail("duplicate_id", `${loc}/name`, "duplicate attribute");
      attrNames.add(attrName);
      const type = object(attr.type, `${loc}/type`);
      switch (type.kind) {
        case "builtin":
          keys(type, ["kind", "name"], `${loc}/type`);
          builtin(type.name, `${loc}/type/name`);
          break;
        case "model": case "value":
          keys(type, ["kind", "id"], `${loc}/type`);
          reference(type.id, type.kind === "model" ? models : values, `${loc}/type/id`);
          break;
        default: fail("unknown_type", `${loc}/type/kind`, "unknown tagged type");
      }
      if (own(attr, "discriminator")) discriminator(attr.discriminator!, models, `${loc}/discriminator`);
    });
    if (own(doc, "ordered_content")) {
      const content = object(doc.ordered_content, `${at}/ordered_content`);
      if (Object.keys(content).length !== 2 || content.member !== "__lml_content" || content.version !== 1) {
        fail("invalid_ordered_content", `${at}/ordered_content`, "expected __lml_content version 1");
      }
    }
    if (own(doc, "choices")) {
      choices(doc.choices!, attrNames, `${at}/choices`);
      if (!caps.includes("model.choices.v1")) fail("capability_missing", `${at}/choices`, "missing model.choices.v1");
    }
    if (own(doc, "mappings")) {
      const mappings = object(doc.mappings, `${at}/mappings`);
      for (const [format, value] of Object.entries(mappings)) {
        const loc = pointer(`${at}/mappings`, format);
        if (!FORMATS.includes(format)) fail("unsupported_format", loc, `unknown format ${format}`);
        if (!caps.includes(format)) fail("capability_missing", loc, `missing ${format}`);
        const mapping = object(value, loc);
        if (own(mapping, "rules")) rules(mapping.rules!, models, attrNames, `${loc}/rules`);
        if (own(mapping, "sequence")) rules(mapping.sequence!, models, attrNames, `${loc}/sequence`);
      }
    }
  }
  roots.forEach((root, i) => reference(root, models, `/roots/${i}`));
  const semantic = Object.fromEntries(Object.entries(bundle).filter(([key]) => key !== "provenance"));
  const checksum = digest(semantic);
  const modelChecksums = Object.fromEntries(Object.entries(models).map(([id, doc]) => [id, digest(doc)]));
  if (options.expectedChecksum !== undefined) checkDigest(options.expectedChecksum, checksum, "");
  for (const [id, expected] of Object.entries(options.expectedModelChecksums ?? {})) {
    reference(id, models, pointer("/models", id));
    checkDigest(expected, modelChecksums[id]!, pointer("/models", id));
  }
  return Object.freeze({ bundle, checksum, modelChecksums: Object.freeze(modelChecksums) });
}
