/**
 * LML -> JSON Schema 2020-12 contract export.
 *
 * The schema describes the wire form of the generated key-value JSON codecs,
 * derived solely from the bundle declarations (no hand-maintained copies):
 *
 * - `strict` (default) is `portable-exact-json-v1`: integers, decimals,
 *   rationals and floats travel as exact strings, booleans and strings keep
 *   their native JSON types, and collections accept an array or a lone value
 *   (the reader wraps a lone value, as Ruby does).
 * - `permissive` widens those scalar positions to JSON numbers too, for
 *   consumers that exchange Ruby-native JSON. The generated TypeScript codecs
 *   still consume `strict` only.
 *
 * Losses are explicit: JSON Schema cannot compare exact integer strings
 * against numeric facets (they are recorded under `x-lutaml-integer-facets`
 * and enforced by the runtime validator), cannot express float canonicality
 * (`x-lutaml-validator: "canonical-float-v1"`) or model choices (deferred to
 * explicit validation), and cannot describe serialized hooks. Models whose
 * mappings use hooks, root/child mappings or polymorphic maps are refused
 * with `unsupported_mapping`; unsupported types and unbound value-type facets
 * keep the generator's refusal codes (`unsupported_type`, `unknown_type`,
 * `missing_type_binding`).
 */
import { compileChoices } from "../generator/emit.js";
import { fail } from "../generator/names.js";
import { effectiveDiscriminator } from "../generator/plan.js";
import { vetPattern } from "../generator/regex.js";
import type {
  AttributeSpec,
  Bundle,
  Discriminator,
  KeyValueMapping,
  KeyValueRule,
  ModelDocument,
  ModelId,
  NeutralValue,
  ValueTypeSpec,
} from "../contracts.js";
import { canonicalFloat } from "../lml/float.js";
import { compareBytes } from "../lml/validator.js";
import { contractIdentity, selectRoots } from "./identity.js";
import type { ContractIdentity, ContractProfile } from "./identity.js";

export type JsonSchemaObject = { readonly [key: string]: unknown };

export interface JsonSchemaOptions {
  /** Export this single root model; otherwise `roots` or the bundle roots. */
  readonly root?: ModelId;
  readonly roots?: readonly ModelId[];
  readonly profile?: ContractProfile;
  readonly generatorVersion?: string;
  /** Emit `$id` on the exported schema. */
  readonly schemaId?: string;
  readonly title?: string;
  readonly description?: string;
  /**
   * Replacement schemas for scalar positions, keyed by `builtin:<name>` or a
   * value type ID. Use this to describe a custom exact binding's lexical form.
   */
  readonly typeSchemas?: Readonly<Record<string, JsonSchemaObject>>;
}

const STRING_FAMILY = new Set([
  "string", "token", "uri", "email", "hostname", "ip", "symbol",
  "email_address", "ip_v4_address", "ip_v6_address", "uuid", "reference", "uri_reference",
  "date_with_timezone", "date_time_with_timezone", "day_time_duration", "year_month_duration",
]);
const LEXICAL_STRINGS = new Set(["date", "date_time", "time", "time_without_date", "duration"]);
const INTEGER_FAMILY = new Set(["integer", "positive_integer", "non_negative_integer"]);
const EXACT_BUILTINS = new Set(["decimal", "rational"]);
const KNOWN_BUILTINS = new Set([
  ...STRING_FAMILY, ...LEXICAL_STRINGS, ...EXACT_BUILTINS,
  "boolean", ...INTEGER_FAMILY, "float", "qname", "base64_binary", "hex_binary", "hash",
]);
const UNSUPPORTED_BUILTINS = new Set(["double"]);
const KNOWN_RULE_KEYS = new Set(["key", "to", "render", "discriminator", "custom"]);
const NIL_POLICIES = new Set(["omit", "as_nil", "as_empty"]);

const INTEGER_PATTERN = "^[+-]?[0-9]+$";
const DECIMAL_PATTERN = "^[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)$";
const FLOAT_PATTERN = "^-?[0-9]+\\.[0-9]+(?:e-?[0-9]+)?$";
const B64_PATTERN = "^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$";
const HEX_PATTERN = "^(?:[0-9a-fA-F]{2})*$";
const TZ = "(?:Z|[+-](?:0\\d|1[0-3]):[0-5]\\d|[+-]14:00)?";
const TIME_PART = "(?:(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d+)?|24:00:00(?:\\.0+)?)";
const DATE_PATTERN = "^-?(?:[1-9]\\d{3,}|0\\d{3})-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])" + TZ + "$";
const TIME_PATTERN = "^" + TIME_PART + TZ + "$";
const DATE_TIME_PATTERN = "^-?(?:[1-9]\\d{3,}|0\\d{3})-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])T" + TIME_PART + TZ + "$";
const DURATION_PATTERN = "^-?P(?=\\d|T\\d)(?:\\d+Y)?(?:\\d+M)?(?:\\d+D)?(?:T(?=\\d)(?:\\d+H)?(?:\\d+M)?(?:\\d+(?:\\.\\d+)?S)?)?$";

type AttributeWithValues = AttributeSpec & { readonly values?: readonly NeutralValue[] | null };
type MappingsObject = { readonly [format: string]: unknown };

function pointerEscape(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

function own<T>(table: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return table !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;
}

function mappingsOf(doc: ModelDocument): MappingsObject {
  return ((doc as unknown as { readonly mappings?: MappingsObject }).mappings ?? {}) as MappingsObject;
}

function anchored(source: string): string {
  return `^(?:${source})$`;
}

function isObject(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Exact integer facets are recorded as canonical decimal strings (no JSON-number precision loss). */
function integerFacetText(value: unknown, where: () => never): string {
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (typeof value === "bigint") return value.toString(10);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value).toString(10);
  return where();
}

type BaseKind = "string" | "integer" | "boolean" | "float" | "exact" | "qname" | "base64" | "hex" | "hash";

function baseKindOf(name: string): BaseKind | undefined {
  if (STRING_FAMILY.has(name) || LEXICAL_STRINGS.has(name)) return "string";
  if (INTEGER_FAMILY.has(name)) return "integer";
  if (name === "boolean") return "boolean";
  if (name === "float") return "float";
  if (EXACT_BUILTINS.has(name)) return "exact";
  if (name === "qname") return "qname";
  if (name === "base64_binary") return "base64";
  if (name === "hex_binary") return "hex";
  if (name === "hash") return "hash";
  return undefined;
}

class SchemaBuilder {
  private readonly defs = new Map<ModelId, JsonSchemaObject>();
  private readonly building = new Set<ModelId>();
  private readonly mappings = new Map<ModelId, KeyValueMapping | undefined>();
  private readonly referencedIds = new Set<ModelId>();
  private neutralDefName: string | undefined;

  constructor(
    private readonly bundle: Bundle,
    private readonly profile: ContractProfile,
    private readonly typeSchemas: Readonly<Record<string, JsonSchemaObject>>,
  ) {
    for (const [id, doc] of Object.entries(bundle.models)) this.noteReferenced(id, doc);
  }

  private noteReferenced(_id: ModelId, doc: ModelDocument): void {
    for (const attr of doc.attributes) {
      if (attr.type.kind === "model") this.referencedIds.add(attr.type.id);
      for (const target of Object.values(attr.discriminator?.cases ?? {})) this.referencedIds.add(target);
    }
    const mapping = mappingsOf(doc)["json"] as { readonly rules?: readonly KeyValueRule[] } | undefined;
    for (const rule of mapping?.rules ?? []) {
      for (const target of Object.values(rule.discriminator?.cases ?? {})) this.referencedIds.add(target);
    }
  }

  private mappingFor(id: ModelId): KeyValueMapping | undefined {
    if (this.mappings.has(id)) return this.mappings.get(id);
    const doc = own(this.bundle.models, id);
    let result: KeyValueMapping | undefined;
    if (doc !== undefined) {
      const mappings = mappingsOf(doc) as { readonly json?: unknown };
      const declared = mappings.json;
      if (declared !== undefined && declared !== null && typeof declared === "object" && !Array.isArray(declared)) {
        result = declared as KeyValueMapping;
      } else if (declared === undefined && Object.keys(mappingsOf(doc)).length === 0 && this.referencedIds.has(id)) {
        // Same rule as the key-value emitter: an empty mappings object on a
        // referenced model maps every attribute under its own name.
        result = { rules: doc.attributes.map((a): KeyValueRule => ({ key: [a.name], to: a.name })) };
      }
    }
    this.mappings.set(id, result);
    return result;
  }

  private requireMapping(id: ModelId, detail?: string): KeyValueMapping {
    const mapping = this.mappingFor(id);
    if (mapping === undefined) {
      return fail({
        reason: "unsupported_mapping",
        model_id: id,
        format: "json",
        detail: detail ?? "model has no json mapping",
      });
    }
    return mapping;
  }

  private validateMapping(mapping: KeyValueMapping, doc: ModelDocument, id: ModelId): void {
    const extra = mapping as unknown as { readonly [name: string]: unknown };
    for (const name of Object.keys(extra)) {
      if (name === "rules") continue;
      if (name === "namespace") {
        const ns = extra[name] as { readonly mode?: unknown } | undefined;
        if (ns !== undefined && ns.mode !== "inherit") {
          fail({ reason: "unsupported_mapping", model_id: id, format: "json", detail: "namespace on a key-value mapping" });
        }
        continue;
      }
      fail({ reason: "unsupported_mapping", model_id: id, format: "json", detail: `mapping-level ${name} is not supported` });
    }
    if (!Array.isArray(mapping.rules)) {
      fail({ reason: "unsupported_mapping", model_id: id, format: "json", detail: "mapping rules must be an array" });
    }
    const attributes = new Map(doc.attributes.map((a) => [a.name, a]));
    const seenAttr = new Set<string>();
    const seenKey = new Set<string>();
    mapping.rules.forEach((rule, index) => {
      const label = rule.to ?? (Array.isArray(rule.key) ? rule.key[0] : undefined);
      const at = `/models/${id}/mappings/json/rules/${index}`;
      for (const name of Object.keys(rule)) {
        if (!KNOWN_RULE_KEYS.has(name)) {
          fail({ reason: "unsupported_mapping", model_id: id, format: "json", attribute: label, location: at + "/" + name, detail: `rule-level ${name} is not supported` });
        }
      }
      if (rule.custom !== undefined) {
        fail({
          reason: "unsupported_mapping",
          model_id: id,
          format: "json",
          attribute: label,
          location: at + "/custom",
          detail: "serialized hooks have no declarative JSON Schema; supply the application wire contract in code",
        });
      }
      if (rule.to === undefined) {
        fail({ reason: "unsupported_mapping", model_id: id, format: "json", location: at, detail: "a rule without a declared attribute needs serialized hooks" });
      }
      if (!attributes.has(rule.to)) {
        fail({ reason: "dangling_reference", model_id: id, format: "json", attribute: rule.to, location: at + "/to", detail: `rule maps unknown attribute ${rule.to}` });
      }
      if (seenAttr.has(rule.to)) {
        fail({ reason: "unsupported_mapping", model_id: id, format: "json", attribute: rule.to, location: at, detail: "several rules on one attribute" });
      }
      seenAttr.add(rule.to);
      const rawKeys: unknown = rule.key;
      if (!Array.isArray(rawKeys) || rawKeys.length === 0 || rawKeys.some((k: unknown) => typeof k !== "string" || k === "")) {
        fail({ reason: "invalid_document", model_id: id, format: "json", attribute: rule.to, location: at + "/key", detail: "rule needs non-empty wire key strings" });
      }
      for (const key of rawKeys as readonly string[]) {
        if (seenKey.has(key)) {
          fail({ reason: "unsupported_mapping", model_id: id, format: "json", attribute: rule.to, location: at + "/key", detail: `duplicate wire key ${JSON.stringify(key)}` });
        }
        seenKey.add(key);
      }
      const render = rule.render ?? {};
      for (const name of Object.keys(render)) {
        if (name !== "nil" && name !== "empty" && name !== "default") {
          fail({ reason: "unsupported_mapping", model_id: id, format: "json", attribute: rule.to, location: at + "/render", detail: `render ${name} is not a key-value render policy` });
        }
      }
      if (render["default"] !== undefined && typeof render["default"] !== "boolean") {
        fail({ reason: "unsupported_mapping", model_id: id, format: "json", attribute: rule.to, location: at + "/render/default", detail: "render default must be boolean" });
      }
      for (const policy of ["nil", "empty"] as const) {
        const value = render[policy];
        if (value !== undefined && (typeof value !== "string" || !NIL_POLICIES.has(value))) {
          fail({ reason: "unsupported_mapping", model_id: id, format: "json", attribute: rule.to, location: at + `/render/${policy}`, detail: `render ${policy} policy ${JSON.stringify(value)}` });
        }
      }
    });
  }

  private ref(id: ModelId): JsonSchemaObject {
    return { $ref: `#/$defs/${pointerEscape(id)}` };
  }

  private neutralName(): string {
    if (this.neutralDefName === undefined) {
      let name = "__lutaml_neutral_value__";
      while (own(this.bundle.models, name) !== undefined) name += "_";
      this.neutralDefName = name;
    }
    return this.neutralDefName;
  }

  private ensureNeutralDef(): void {
    const name = this.neutralName();
    if (this.defs.has(name)) return;
    this.defs.set(name, {
      description: "Neutral JSON value accepted by an LML hash (array/object nesting is bounded to 200 by the runtime)",
      anyOf: [
        { type: "null" },
        { type: "boolean" },
        { type: "string" },
        { type: "number" },
        { type: "array", items: { $ref: `#/$defs/${pointerEscape(name)}` } },
        { type: "object", additionalProperties: { $ref: `#/$defs/${pointerEscape(name)}` } },
      ],
    });
  }

  modelSchema(id: ModelId): JsonSchemaObject {
    const cached = this.defs.get(id);
    if (cached !== undefined) return cached;
    if (this.building.has(id)) return this.ref(id);
    const doc = own(this.bundle.models, id);
    if (doc === undefined) {
      fail({ reason: "dangling_reference", model_id: id, format: "json", detail: `model ${id} is not in the bundle` });
    }
    const mapping = this.requireMapping(id);
    this.building.add(id);
    try {
      this.validateMapping(mapping, doc, id);
      const choiceNames = compileChoices(doc, id).names;
      const properties: { [key: string]: JsonSchemaObject } = {};
      const required: string[] = [];
      const allOf: JsonSchemaObject[] = [];
      const attributes = new Map(doc.attributes.map((a) => [a.name, a as AttributeWithValues]));
      const mappedAttrs = new Set<string>();
      for (const rule of mapping.rules) {
        const attr = attributes.get(rule.to as string) as AttributeWithValues;
        mappedAttrs.add(attr.name);
        const disc = effectiveDiscriminator(doc, attr, id);
        let schema = this.elementSchema(id, attr, disc);
        const values = attr.values;
        if (values !== undefined && values !== null) {
          const enumValues = this.attributeEnumValues(attr, values, id);
          schema = { allOf: [schema, { enum: enumValues }] };
        }
        const collection = attr.collection;
        if (collection !== false) {
          schema = this.collectionSchema(schema, collection, choiceNames.has(attr.name));
        }
        if (!attr.required) schema = { anyOf: [schema, { type: "null" }] };
        const keys = rule.key as readonly string[];
        for (const key of keys) {
          properties[key] =
            key === keys[0]
              ? schema
              : { ...schema, description: `${attr.name} alias for wire key ${JSON.stringify(keys[0])}` };
        }
        const filled = attr.default.present || (attr.initialize_empty && collection !== false);
        if (attr.required && !filled) {
          if (keys.length === 1) required.push(keys[0] as string);
          else allOf.push({ anyOf: keys.map((k) => ({ required: [k] })) });
        }
      }
      for (const attr of doc.attributes as readonly AttributeWithValues[]) {
        if (mappedAttrs.has(attr.name)) continue;
        const collection = attr.collection;
        const filled = attr.default.present || (attr.initialize_empty && collection !== false);
        if (attr.required && !filled) {
          fail({
            reason: "unsupported_mapping",
            model_id: id,
            attribute: attr.name,
            format: "json",
            detail: `required attribute ${attr.name} has no json mapping rule; no input can satisfy it`,
          });
        }
      }
      const schema: { [key: string]: unknown } = {
        type: "object",
        description: `LML model ${doc.model} (register ${doc.register})`,
        properties,
      };
      if (required.length > 0) schema["required"] = required;
      if (allOf.length > 0) schema["allOf"] = allOf;
      // The key-value reader ignores unknown keys, so the schema allows them.
      schema["additionalProperties"] = true;
      this.defs.set(id, schema);
      return schema;
    } finally {
      this.building.delete(id);
    }
  }

  private collectionSchema(item: JsonSchemaObject, collection: { readonly min: number; readonly max: number | null }, choice: boolean): JsonSchemaObject {
    const arraySchema: { [key: string]: unknown } = { type: "array", items: item };
    if (!choice) {
      if (collection.min > 0) arraySchema["minItems"] = collection.min;
      if (collection.max !== null) arraySchema["maxItems"] = collection.max;
    }
    // The key-value reader wraps a lone value into a one-item collection; a
    // lone value satisfies the declared bounds only when 1 is in range.
    const loneAllowed = collection.min <= 1 && (collection.max === null || collection.max >= 1);
    return loneAllowed ? { anyOf: [arraySchema, item] } : arraySchema;
  }

  private elementSchema(modelId: ModelId, attr: AttributeWithValues, disc: Discriminator | undefined): JsonSchemaObject {
    const { type } = attr;
    if (type.kind === "builtin") return this.builtinSchema(type.name, modelId, attr.name);
    if (type.kind === "value") return this.valueSchema(type.id, modelId, attr.name);
    if (type.kind !== "model") {
      fail({ reason: "invalid_document", model_id: modelId, attribute: attr.name, format: "json", detail: `unknown type kind ${JSON.stringify((type as { kind?: unknown }).kind)}` });
    }
    if (own(this.bundle.models, type.id) === undefined) {
      fail({ reason: "dangling_reference", model_id: modelId, attribute: attr.name, format: "json", detail: `model ${type.id} is not in the bundle` });
    }
    if (disc !== undefined) return this.polymorphicSchema(modelId, attr, type.id, disc);
    this.requireMapping(type.id, `referenced model ${type.id} has no json mapping`);
    this.modelSchema(type.id);
    return this.ref(type.id);
  }

  private polymorphicSchema(modelId: ModelId, attr: AttributeWithValues, baseId: ModelId, disc: Discriminator): JsonSchemaObject {
    const baseMapping = this.mappingFor(baseId);
    const baseRule = baseMapping?.rules.find((rule) => rule.to === disc.attribute);
    if (baseMapping === undefined || baseRule === undefined) {
      return fail({
        reason: "unsupported_mapping",
        model_id: modelId,
        attribute: attr.name,
        format: "json",
        detail: `discriminator attribute ${disc.attribute} has no json rule on ${baseId}`,
      });
    }
    this.modelSchema(baseId);
    const aliases = baseRule.key as readonly string[];
    const cases = Object.keys(disc.cases).sort(compareBytes);
    if (cases.length === 0) {
      fail({ reason: "unknown_discriminator", model_id: modelId, attribute: attr.name, format: "json", detail: "no cases" });
    }
    const branches: JsonSchemaObject[] = [];
    for (const wire of cases) {
      const target = disc.cases[wire] as ModelId;
      if (own(this.bundle.models, target) === undefined) {
        fail({ reason: "dangling_reference", model_id: modelId, attribute: attr.name, format: "json", detail: `discriminator case ${target} is not in the bundle` });
      }
      this.requireMapping(target, `discriminator case ${target} has no json mapping`);
      this.modelSchema(target);
      for (const key of aliases) {
        branches.push({
          allOf: [
            this.ref(target),
            { properties: { [key]: { const: wire } }, required: [key] },
          ],
        });
      }
    }
    // A missing discriminator falls back to the declared base model; an
    // unknown non-missing value is refused by the reader and matches nothing.
    branches.push({
      allOf: [
        this.ref(baseId),
        { not: { anyOf: aliases.map((key) => ({ required: [key] })) } },
      ],
    });
    return {
      anyOf: branches,
      "x-lutaml-discriminator": { attribute: disc.attribute, wire_key: aliases[0] },
    };
  }

  private builtinSchema(name: string, modelId: ModelId, attribute: string): JsonSchemaObject {
    const override = own(this.typeSchemas, `builtin:${name}`);
    if (override !== undefined) return override;
    if (UNSUPPORTED_BUILTINS.has(name)) {
      fail({ reason: "unsupported_type", model_id: modelId, attribute, format: "json", detail: name });
    }
    if (!KNOWN_BUILTINS.has(name)) {
      fail({ reason: "unknown_type", model_id: modelId, attribute, format: "json", detail: name });
    }
    if (STRING_FAMILY.has(name)) {
      if (name === "token") {
        return { type: "string", description: "normalized token (the runtime enforces whitespace normalization)" };
      }
      return { type: "string" };
    }
    switch (name) {
      case "date":
        return { type: "string", pattern: DATE_PATTERN, description: "xs:date lexical form (calendar day validity is enforced by the runtime)" };
      case "date_time":
        return { type: "string", pattern: DATE_TIME_PATTERN, description: "xs:dateTime lexical form (calendar day validity is enforced by the runtime)" };
      case "time_without_date":
        return { type: "string", pattern: TIME_PATTERN, description: "xs:time lexical form" };
      case "time":
        return { anyOf: [{ type: "string", pattern: DATE_TIME_PATTERN }, { type: "string", pattern: TIME_PATTERN }], description: "xs:dateTime or xs:time lexical form" };
      case "duration":
        return { type: "string", pattern: DURATION_PATTERN, description: "xs:duration lexical form" };
      case "boolean":
        return { type: "boolean" };
      case "integer":
      case "positive_integer":
      case "non_negative_integer":
        return this.exactSchema(name, INTEGER_PATTERN, "integer", { type: "integer" });
      case "decimal":
      case "rational":
        return this.exactSchema(name, DECIMAL_PATTERN, "decimal", { type: "number" });
      case "float":
        return this.exactSchema(
          name,
          FLOAT_PATTERN,
          "float",
          { type: "number" },
          { "x-lutaml-validator": "canonical-float-v1" },
        );
      case "qname":
        return {
          type: "object",
          properties: { namespace: { anyOf: [{ type: "string" }, { type: "null" }] }, local: { type: "string" } },
          required: ["local", "namespace"],
          additionalProperties: true,
          description: "QName {namespace: string|null, local: string}",
        };
      case "base64_binary":
        return { type: "string", pattern: B64_PATTERN, description: "base64 lexical string" };
      case "hex_binary":
        return { type: "string", pattern: HEX_PATTERN, description: "hex lexical string" };
      default: {
        this.ensureNeutralDef();
        return { $ref: `#/$defs/${pointerEscape(this.neutralName())}`, description: "LML hash: any neutral JSON value" };
      }
    }
  }

  private exactSchema(
    name: string,
    pattern: string,
    semantic: string,
    numberSchema: JsonSchemaObject,
    annotations: { readonly [key: string]: unknown } = {},
  ): JsonSchemaObject {
    const stringSchema: { [key: string]: unknown } = {
      type: "string",
      pattern,
      description: `exact ${semantic} as a portable-exact-json-v1 string (${name})`,
      ...annotations,
    };
    if (this.profile === "strict") return stringSchema;
    return {
      anyOf: [stringSchema, numberSchema],
      description: `exact ${semantic}: portable string or JSON number (permissive profile; precision is not guaranteed for numbers)`,
      ...annotations,
    };
  }

  private valueSchema(valueId: string, modelId: ModelId, attribute: string): JsonSchemaObject {
    const override = own(this.typeSchemas, valueId);
    if (override !== undefined) return override;
    const spec = own(this.bundle.value_types, valueId);
    if (spec === undefined) {
      fail({ reason: "dangling_reference", model_id: modelId, attribute, format: "json", detail: `value type ${valueId}` });
    }
    return this.facetedSchema(valueId, spec, modelId, attribute);
  }

  private facetedSchema(valueId: string, spec: ValueTypeSpec, modelId: ModelId, attribute: string): JsonSchemaObject {
    if (UNSUPPORTED_BUILTINS.has(spec.base)) {
      fail({ reason: "unsupported_type", model_id: modelId, attribute, format: "json", detail: spec.base });
    }
    if (!KNOWN_BUILTINS.has(spec.base)) {
      fail({ reason: "unknown_type", model_id: modelId, attribute, format: "json", detail: spec.base });
    }
    const base = own(this.typeSchemas, `builtin:${spec.base}`) ?? this.builtinSchema(spec.base, modelId, attribute);
    const stringy = STRING_FAMILY.has(spec.base);
    const integer = INTEGER_FAMILY.has(spec.base);
    const facetNames = Object.keys(spec.facets).sort(compareBytes);
    let minLength: number | undefined;
    let maxLength: number | undefined;
    let pattern: string | undefined;
    const annotations: { [key: string]: unknown } = {};
    let enumeration: readonly NeutralValue[] | undefined;
    const badFacet = (facet: string, why: string): never =>
      fail({ reason: "invalid_document", model_id: modelId, attribute, format: "json", detail: `value type ${valueId}: facet ${facet} ${why}` });
    for (const facet of facetNames) {
      const value = spec.facets[facet] as NeutralValue;
      if (facet === "enumeration" && (stringy || integer || spec.base === "boolean")) {
        if (!Array.isArray(value) || value.length === 0) badFacet(facet, "must be a non-empty array");
        enumeration = value as readonly NeutralValue[];
        continue;
      }
      if (stringy && (facet === "min_length" || facet === "max_length" || facet === "length" || facet === "pattern")) {
        if (facet === "pattern") {
          if (typeof value !== "string") return badFacet(facet, "must be a string");
          const patternText: string = value;
          let compiled = false;
          for (const source of [anchored(patternText), patternText]) {
            try {
              new RegExp(source, "u");
              compiled = true;
            } catch {
              compiled = false;
              break;
            }
          }
          if (!compiled) return badFacet(facet, "is not a portable regular expression");
          const verdict = vetPattern(patternText);
          if (!verdict.ok) return badFacet(facet, `is refused: ${verdict.why ?? "unsafe regular expression"}`);
          pattern = anchored(patternText);
          continue;
        }
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
          return badFacet(facet, "must be a non-negative integer");
        }
        const n: number = value;
        if (facet === "length") {
          minLength = n;
          maxLength = n;
        } else if (facet === "min_length") {
          minLength = minLength === undefined ? n : Math.max(minLength, n);
        } else if (facet === "max_length") {
          maxLength = maxLength === undefined ? n : Math.min(maxLength, n);
        }
        continue;
      }
      if (integer && (facet === "min_inclusive" || facet === "max_inclusive" || facet === "min_exclusive" || facet === "max_exclusive")) {
        const bounds = (annotations["x-lutaml-integer-facets"] ?? {}) as { [key: string]: string };
        bounds[facet] = integerFacetText(value, () => badFacet(facet, "must be an integer"));
        annotations["x-lutaml-integer-facets"] = bounds;
        continue;
      }
      fail({
        reason: "missing_type_binding",
        model_id: modelId,
        attribute,
        format: "json",
        detail: `value type ${valueId}: facet ${facet} on ${spec.base} needs a typeSchemas["${valueId}"] entry`,
      });
    }
    const stringConstraints: { [key: string]: unknown } = {};
    if (minLength !== undefined) stringConstraints["minLength"] = minLength;
    if (maxLength !== undefined) stringConstraints["maxLength"] = maxLength;
    if (pattern !== undefined) stringConstraints["pattern"] = pattern;
    let schema: JsonSchemaObject = base;
    if (Object.keys(stringConstraints).length > 0) {
      schema = { allOf: [base, { type: "string", ...stringConstraints }] };
    }
    if (Object.keys(annotations).length > 0) {
      schema = { allOf: [schema], ...annotations };
    }
    if (enumeration !== undefined) {
      const kind = baseKindOf(spec.base);
      if (kind === undefined) {
        fail({ reason: "missing_type_binding", model_id: modelId, attribute, format: "json", detail: `value type ${valueId}: enumeration on ${spec.base} has no JSON Schema form` });
      }
      const values = this.enumWireValues(kind, enumeration, (detail) => badFacet("enumeration", detail));
      schema = { allOf: [schema, { enum: values }] };
    }
    return schema;
  }

  private attributeEnumValues(attr: AttributeWithValues, values: readonly NeutralValue[], modelId: ModelId): unknown[] {
    if (attr.type.kind === "model") {
      fail({ reason: "invalid_document", model_id: modelId, attribute: attr.name, location: "/values", format: "json", detail: "enum values on a model type" });
    }
    if (attr.type.kind === "value") {
      const spec = own(this.bundle.value_types, attr.type.id);
      if (spec === undefined) {
        fail({ reason: "dangling_reference", model_id: modelId, attribute: attr.name, format: "json", detail: `value type ${attr.type.id}` });
      }
      const kind = baseKindOf(spec.base);
      if (kind === undefined) {
        fail({ reason: "unsupported_mapping", model_id: modelId, attribute: attr.name, format: "json", detail: `enum values on value type ${attr.type.id} (${spec.base}) have no JSON Schema form` });
      }
      return this.enumWireValues(kind, values, (detail) =>
        fail({ reason: "invalid_document", model_id: modelId, attribute: attr.name, location: "/values", format: "json", detail }),
      );
    }
    const kind = baseKindOf(attr.type.name);
    if (kind === undefined) {
      fail({ reason: "unsupported_mapping", model_id: modelId, attribute: attr.name, format: "json", detail: `enum values on ${attr.type.name} have no JSON Schema form` });
    }
    return this.enumWireValues(kind, values, (detail) =>
      fail({ reason: "invalid_document", model_id: modelId, attribute: attr.name, location: "/values", format: "json", detail }),
    );
  }

  private enumWireValues(kind: BaseKind, values: readonly unknown[], reject: (detail: string) => never): unknown[] {
    if (!Array.isArray(values) || values.length === 0) reject("expected a non-empty array");
    const wire: unknown[] = [];
    const add = (value: unknown): void => {
      const text = JSON.stringify(value);
      if (!wire.some((existing) => JSON.stringify(existing) === text)) wire.push(value);
    };
    for (const value of values) {
      switch (kind) {
        case "string":
          if (typeof value !== "string") reject("expected a string");
          add(value);
          break;
        case "boolean":
          if (typeof value !== "boolean") reject("expected a boolean");
          add(value);
          break;
        case "integer": {
          if (!(typeof value === "number" && Number.isSafeInteger(value)) && !(typeof value === "string" && /^-?\d+$/.test(value)) && typeof value !== "bigint") {
            reject("expected an integer");
          }
          const n = BigInt(value as number | string | bigint);
          add(n.toString(10));
          if (this.profile === "permissive" && (n <= BigInt(Number.MAX_SAFE_INTEGER) && n >= BigInt(Number.MIN_SAFE_INTEGER))) add(Number(n));
          break;
        }
        case "float": {
          if (typeof value !== "string" || !canonicalFloat(value)) reject("expected a canonical float string");
          add(value);
          if (this.profile === "permissive") add(Number(value));
          break;
        }
        case "exact": {
          if (typeof value !== "string" || !new RegExp(DECIMAL_PATTERN).test(value)) reject("expected a decimal string");
          add(value);
          if (this.profile === "permissive" && Number.isFinite(Number(value))) add(Number(value));
          break;
        }
        case "qname":
          if (!isObject(value) || typeof value["local"] !== "string" || (value["namespace"] !== null && typeof value["namespace"] !== "string")) {
            reject("expected a QName object");
          }
          add({ namespace: value["namespace"], local: value["local"] });
          break;
        case "base64":
        case "hex": {
          if (typeof value !== "string") reject("expected a lexical string");
          const text = value as string;
          const valid = kind === "hex" ? new RegExp(HEX_PATTERN).test(text) : new RegExp(B64_PATTERN).test(text);
          if (!valid) reject(`not valid ${kind}`);
          add(kind === "hex" ? text.toLowerCase() : Buffer.from(text, "base64").toString("base64"));
          break;
        }
        case "hash":
          if (!isObject(value)) reject("expected an object");
          add(value);
          break;
      }
    }
    return wire;
  }

  /** Builds `$defs` and the root schemas for the selected roots. */
  defsAndRoots(roots: readonly ModelId[]): { readonly defs: { [key: string]: JsonSchemaObject }; readonly rootSchema: (root: ModelId) => JsonSchemaObject } {
    const rootSchemas = new Map<ModelId, JsonSchemaObject>();
    for (const root of roots) rootSchemas.set(root, this.modelSchema(root));
    const defs: { [key: string]: JsonSchemaObject } = {};
    for (const key of [...this.defs.keys()].sort(compareBytes)) defs[key] = this.defs.get(key) as JsonSchemaObject;
    return { defs, rootSchema: (root) => rootSchemas.get(root) as JsonSchemaObject };
  }
}

function describeRoot(bundle: Bundle, roots: readonly ModelId[]): string {
  if (roots.length === 1) {
    const id = roots[0] as ModelId;
    const doc = own(bundle.models, id);
    return doc !== undefined ? `JSON Schema for LML model ${doc.model} (register ${doc.register})` : `JSON Schema for ${id}`;
  }
  return `JSON Schema for LML roots ${roots.join(", ")}`;
}

/**
 * Exports a JSON Schema 2020-12 document for the selected root models and
 * every model reachable through their JSON mappings.
 */
export function exportJsonSchema(bundle: Bundle, options: JsonSchemaOptions = {}): JsonSchemaObject {
  const profile = options.profile ?? "strict";
  const roots = selectRoots(bundle, options);
  if (roots.length === 0) {
    fail({ reason: "invalid_document", detail: "bundle has no roots to export" });
  }
  const builder = new SchemaBuilder(bundle, profile, options.typeSchemas ?? {});
  const { defs, rootSchema } = builder.defsAndRoots(roots);
  const identity: ContractIdentity = contractIdentity(bundle, {
    schemaProfile: profile,
    ...(options.root === undefined ? { roots } : { root: options.root }),
    ...(options.generatorVersion === undefined ? {} : { generatorVersion: options.generatorVersion }),
  });
  const schema: { [key: string]: unknown } = { $schema: "https://json-schema.org/draft/2020-12/schema" };
  if (options.schemaId !== undefined) schema["$id"] = options.schemaId;
  schema["title"] = options.title ?? (roots.length === 1 ? (roots[0] as string) : "lutaml bundle");
  schema["description"] = options.description ?? describeRoot(bundle, roots);
  if (roots.length === 1) {
    const root = rootSchema(roots[0] as ModelId);
    Object.assign(schema, root);
    // A root that references itself (or another model) resolves through $defs.
    schema["$defs"] = defs;
    schema["description"] = options.description ?? describeRoot(bundle, roots);
  } else {
    schema["anyOf"] = roots.map((id) => ({ $ref: `#/$defs/${pointerEscape(id)}` }));
    schema["$defs"] = defs;
  }
  schema["x-lutaml-contract"] = identity;
  return schema;
}
