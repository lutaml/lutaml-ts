/**
 * LML -> ODCS v3.2 data contract export.
 *
 * The output validates against the Open Data Contract Standard v3.2 JSON
 * Schema (Bitol `odcs-json-schema-v3.2.0`, vendored under test/contract for
 * validation). Each selected root model becomes one ODCS schema object whose
 * properties are the JSON wire keys, with LML metadata carried in
 * `customProperties`:
 *
 * - `lutamlContractIdentity` holds the versioned contract identity
 *   (bundle checksum, model checksums, profile, generator version, digest);
 * - every property records its LML attribute and declared type;
 * - nested models expand into `properties` / `items`, except recursive model
 *   references which are named (`lutamlModelRef`) because ODCS has no
 *   reference mechanism;
 * - polymorphic attributes are described by `lutamlPolymorphic` metadata
 *   because ODCS has no union type.
 *
 * Exact numeric types carry a semantic `logicalType` (integer/number) while
 * `physicalType` describes the wire spelling for the selected profile.
 */
import { fail } from "../generator/names.js";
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
import { effectiveDiscriminator } from "../generator/plan.js";
import { bundleChecksum, modelChecksum } from "../lml/index.js";
import { compareBytes } from "../lml/validator.js";
import { contractIdentity, selectRoots } from "./identity.js";
import type { ContractIdentity, ContractProfile } from "./identity.js";
import { exportJsonSchema } from "./json-schema.js";
import type { JsonSchemaOptions } from "./json-schema.js";

export interface OdcsCustomProperty {
  readonly property: string;
  readonly value: unknown;
  readonly description?: string;
}

export interface OdcsExportOptions {
  readonly root?: ModelId;
  readonly roots?: readonly ModelId[];
  readonly profile?: ContractProfile;
  readonly generatorVersion?: string;
  readonly typeSchemas?: JsonSchemaOptions["typeSchemas"];
  /** Contract version (semver text); defaults to "1.0.0". */
  readonly version?: string;
  /** Contract id; must match the ODCS StableId pattern. Defaults to `lutaml-<bundle hex>`. */
  readonly id?: string;
  readonly name?: string;
  readonly status?: string;
  readonly description?: string;
  readonly customProperties?: readonly OdcsCustomProperty[];
}

const STABLE_ID = /^[^\s.#/\\@!%&^]+$/;
const STRING_FAMILY = new Set([
  "string", "token", "uri", "email", "hostname", "ip", "symbol",
  "email_address", "ip_v4_address", "ip_v6_address", "uuid", "reference", "uri_reference",
  "date_with_timezone", "date_time_with_timezone", "day_time_duration", "year_month_duration",
]);
const INTEGER_FAMILY = new Set(["integer", "positive_integer", "non_negative_integer"]);
const EXACT_BUILTINS = new Set(["decimal", "rational"]);
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

type AttributeWithValues = AttributeSpec & { readonly values?: readonly NeutralValue[] | null };
type CustomPropertyRecord = { readonly [key: string]: unknown };
type OdcsObject = { readonly [key: string]: unknown };

function cp(property: string, value: unknown, description?: string): OdcsCustomProperty {
  return description === undefined ? { property, value } : { property, value, description };
}

function asLong(value: unknown): bigint | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  return undefined;
}

function safeNumber(value: bigint): number | undefined {
  return value <= MAX_SAFE && value >= MIN_SAFE ? Number(value) : undefined;
}

class OdcsBuilder {
  private readonly mappings = new Map<ModelId, KeyValueMapping | undefined>();
  private readonly referencedIds = new Set<ModelId>();

  constructor(
    private readonly bundle: Bundle,
    private readonly profile: ContractProfile,
  ) {
    for (const doc of Object.values(bundle.models)) {
      for (const attr of doc.attributes) {
        if (attr.type.kind === "model") this.referencedIds.add(attr.type.id);
        for (const target of Object.values(attr.discriminator?.cases ?? {})) this.referencedIds.add(target);
      }
      const mapping = (doc.mappings as { readonly json?: { readonly rules?: readonly KeyValueRule[] } } | undefined)?.json;
      for (const rule of mapping?.rules ?? []) {
        for (const target of Object.values(rule.discriminator?.cases ?? {})) this.referencedIds.add(target);
      }
    }
  }

  mappingFor(id: ModelId): KeyValueMapping {
    if (this.mappings.has(id)) {
      const cached = this.mappings.get(id);
      if (cached === undefined) return this.missingMapping(id);
      return cached;
    }
    const doc = this.bundle.models[id];
    let result: KeyValueMapping | undefined;
    if (doc !== undefined) {
      const mappings = (doc.mappings as { readonly [format: string]: unknown } | undefined) ?? {};
      const declared = mappings["json"];
      if (declared !== undefined && declared !== null && typeof declared === "object" && !Array.isArray(declared)) {
        result = declared as KeyValueMapping;
      } else if (declared === undefined && Object.keys(mappings).length === 0 && this.referencedIds.has(id)) {
        result = { rules: doc.attributes.map((a): KeyValueRule => ({ key: [a.name], to: a.name })) };
      }
    }
    this.mappings.set(id, result);
    if (result === undefined) return this.missingMapping(id);
    return result;
  }

  private missingMapping(id: ModelId): never {
    return fail({ reason: "unsupported_mapping", model_id: id, format: "json", detail: "model has no json mapping" });
  }

  private doc(id: ModelId): ModelDocument {
    const doc = this.bundle.models[id];
    if (doc === undefined) {
      return fail({ reason: "dangling_reference", model_id: id, format: "json", detail: `model ${id} is not in the bundle` });
    }
    return doc;
  }

  private typeLabel(type: AttributeSpec["type"]): string {
    if (type.kind === "builtin") return `builtin:${type.name}`;
    if (type.kind === "value") return `value:${type.id}`;
    return `model:${type.id}`;
  }

  private scalarDescriptor(name: string, valueId?: string): OdcsObject {
    const wireProfile = this.profile === "strict" ? "string" : "string|number";
    if (STRING_FAMILY.has(name)) return { logicalType: "string", physicalType: "string" };
    switch (name) {
      case "date":
      case "date_with_timezone":
        return { logicalType: "date", physicalType: "string" };
      case "date_time":
      case "date_time_with_timezone":
        return { logicalType: "timestamp", physicalType: "string" };
      case "time":
      case "time_without_date":
        return { logicalType: "time", physicalType: "string" };
      case "duration":
      case "day_time_duration":
      case "year_month_duration":
        return { logicalType: "string", physicalType: "string" };
      case "boolean":
        return { logicalType: "boolean", physicalType: "boolean" };
      case "integer":
      case "positive_integer":
      case "non_negative_integer":
        return { logicalType: "integer", physicalType: wireProfile };
      case "decimal":
      case "rational":
        return { logicalType: "number", physicalType: wireProfile };
      case "float":
        return { logicalType: "number", physicalType: wireProfile };
      case "base64_binary":
        return { logicalType: "string", physicalType: "base64 string" };
      case "hex_binary":
        return { logicalType: "string", physicalType: "hex string" };
      case "qname":
        return {
          logicalType: "object",
          physicalType: "object",
          properties: [
            { name: "namespace", logicalType: "string", required: false, description: "QName namespace or null" },
            { name: "local", logicalType: "string", required: true },
          ],
        };
      case "hash":
        return {
          logicalType: "map",
          physicalType: "object",
          map: {
            key: { name: "key", logicalType: "string" },
            value: { name: "value", logicalType: "string", description: "Any neutral JSON value (LML hash)" },
          },
        };
      default:
        return fail({ reason: valueId === undefined ? "unknown_type" : "unsupported_type", format: "json", detail: name });
    }
  }

  private facetOptions(spec: ValueTypeSpec, where: (detail: string) => never, custom: OdcsCustomProperty[]): OdcsObject {
    const options: { [key: string]: unknown } = {};
    const stringy = STRING_FAMILY.has(spec.base);
    const integer = INTEGER_FAMILY.has(spec.base);
    let minLength: number | undefined;
    let maxLength: number | undefined;
    let pattern: string | undefined;
    for (const facet of Object.keys(spec.facets).sort(compareBytes)) {
      const value = spec.facets[facet] as NeutralValue;
      if (facet === "enumeration") continue;
      if (stringy && facet === "pattern") {
        if (typeof value !== "string") where("pattern must be a string");
        pattern = `^(?:${value as string})$`;
        continue;
      }
      if (stringy && (facet === "min_length" || facet === "max_length" || facet === "length")) {
        if (typeof value !== "number" || !Number.isInteger(value) || value < 0) where(`${facet} must be a non-negative integer`);
        const n = value as number;
        if (facet === "length") {
          minLength = n;
          maxLength = n;
        } else if (facet === "min_length") minLength = minLength === undefined ? n : Math.max(minLength, n);
        else maxLength = maxLength === undefined ? n : Math.min(maxLength, n);
        continue;
      }
      if (integer && (facet === "min_inclusive" || facet === "max_inclusive" || facet === "min_exclusive" || facet === "max_exclusive")) {
        const n = asLong(value);
        if (n === undefined) where(`${facet} must be an integer`);
        const numberValue = safeNumber(n as bigint);
        const odcsKey =
          facet === "min_inclusive" ? "minimum" : facet === "max_inclusive" ? "maximum" : facet === "min_exclusive" ? "exclusiveMinimum" : "exclusiveMaximum";
        if (numberValue === undefined) {
          custom.push(cp(`lutaml${odcsKey.charAt(0).toUpperCase()}${odcsKey.slice(1)}`, (n as bigint).toString(10)));
        } else {
          options[odcsKey] = numberValue;
        }
        continue;
      }
      where(`facet ${facet} on ${spec.base} has no ODCS v3.2 form`);
    }
    if (minLength !== undefined) options["minLength"] = minLength;
    if (maxLength !== undefined) options["maxLength"] = maxLength;
    if (pattern !== undefined) options["pattern"] = pattern;
    return options;
  }

  private enumValues(baseName: string, values: readonly NeutralValue[], where: (detail: string) => never): unknown[] {
    const out: unknown[] = [];
    const add = (value: unknown): void => {
      const key = JSON.stringify(value);
      if (!out.some((existing) => JSON.stringify(existing) === key)) out.push(value);
    };
    for (const value of values) {
      if (STRING_FAMILY.has(baseName) || ["date", "date_time", "time", "time_without_date", "duration", "date_with_timezone", "date_time_with_timezone", "day_time_duration", "year_month_duration"].includes(baseName)) {
        if (typeof value !== "string") where("expected a string");
        add(value);
      } else if (INTEGER_FAMILY.has(baseName)) {
        if (typeof value === "boolean" || value === null || typeof value === "object") where("expected an integer");
        const raw = asLong(value);
        if (raw === undefined) where("expected an integer");
        const num = safeNumber(raw as bigint);
        add(num === undefined ? (raw as bigint).toString(10) : num);
      } else if (baseName === "boolean") {
        if (typeof value !== "boolean") where("expected a boolean");
        add(value);
      } else if (baseName === "float") {
        if (typeof value !== "string") where("expected a canonical float string");
        const n = Number(value);
        add(Object.is(n, -0) ? value : n);
      } else if (EXACT_BUILTINS.has(baseName)) {
        if (typeof value !== "string") where("expected a decimal string");
        add(value);
      } else if (baseName === "qname") {
        if (typeof value !== "object" || value === null || Array.isArray(value)) where("expected a QName object");
        const qname = value as { readonly namespace?: unknown; readonly local?: unknown };
        add({ namespace: qname.namespace ?? null, local: qname.local });
      } else if (baseName === "base64_binary" || baseName === "hex_binary") {
        if (typeof value !== "string") where("expected a lexical string");
        add(value);
      } else if (baseName === "hash") {
        if (typeof value !== "object" || value === null || Array.isArray(value)) where("expected an object");
        add(value);
      } else {
        where(`enum values on ${baseName} have no ODCS v3.2 form`);
      }
    }
    return out;
  }

  private attributeDescriptor(
    modelId: ModelId,
    attr: AttributeWithValues,
    disc: Discriminator | undefined,
    stack: readonly ModelId[],
  ): OdcsObject {
    const custom: OdcsCustomProperty[] = [cp("lutamlAttribute", attr.name), cp("lutamlType", this.typeLabel(attr.type))];
    const collection = attr.collection;
    if (collection === false) {
      const base = this.elementDescriptor(modelId, attr, disc, stack, custom);
      return this.finishDescriptor(this.applyAttributeEnum(base, attr, custom), attr, custom);
    }
    const elementCustom: OdcsCustomProperty[] = [];
    const base = this.elementDescriptor(modelId, attr, disc, stack, elementCustom);
    const options: { [key: string]: unknown } = { minItems: collection.min };
    if (collection.max !== null) options["maxItems"] = collection.max;
    const item: { [key: string]: unknown } = { name: "item", ...this.applyAttributeEnum(base, attr, elementCustom) };
    if (elementCustom.length > 0) item["customProperties"] = elementCustom;
    const array: { [key: string]: unknown } = { logicalType: "array", physicalType: "array", items: item };
    if (Object.keys(options).length > 0) array["logicalTypeOptions"] = options;
    return this.finishDescriptor(array, attr, custom);
  }

  private applyAttributeEnum(descriptor: OdcsObject, attr: AttributeWithValues, custom: OdcsCustomProperty[]): OdcsObject {
    const values = attr.values;
    if (values === undefined || values === null) return descriptor;
    const baseName = this.elementBaseName(attr.type);
    if (baseName === undefined) return descriptor;
    const converted = this.enumValues(baseName, values, (detail) =>
      fail({ reason: "invalid_document", attribute: attr.name, format: "json", location: "/values", detail }),
    );
    if (converted.every((v) => v === null || ["string", "number", "boolean"].includes(typeof v))) {
      return { ...descriptor, enum: converted.map((value) => ({ value })) };
    }
    custom.push(cp("lutamlEnumValues", converted));
    return descriptor;
  }

  private finishDescriptor(descriptor: OdcsObject, attr: AttributeWithValues, custom: OdcsCustomProperty[]): OdcsObject {
    const out: { [key: string]: unknown } = { ...descriptor };
    if (attr.required) out["required"] = true;
    if (custom.length > 0) out["customProperties"] = custom;
    return out;
  }

  private elementBaseName(type: AttributeSpec["type"]): string | undefined {
    if (type.kind === "builtin") return type.name;
    if (type.kind === "value") return this.bundle.value_types[type.id]?.base;
    return undefined;
  }

  private elementDescriptor(
    modelId: ModelId,
    attr: AttributeWithValues,
    disc: Discriminator | undefined,
    stack: readonly ModelId[],
    custom: OdcsCustomProperty[],
  ): OdcsObject {
    const { type } = attr;
    if (type.kind === "builtin") return this.scalarDescriptor(type.name);
    if (type.kind === "value") {
      const spec = this.bundle.value_types[type.id];
      if (spec === undefined) {
        return fail({ reason: "dangling_reference", model_id: modelId, attribute: attr.name, format: "json", detail: `value type ${type.id}` });
      }
      custom.push(cp("lutamlValueType", type.id));
      const where = (detail: string): never =>
        fail({ reason: "invalid_document", model_id: modelId, attribute: attr.name, format: "json", detail: `value type ${type.id}: ${detail}` });
      const descriptor: { [key: string]: unknown } = { ...this.scalarDescriptor(spec.base, type.id) };
      const options = this.facetOptions(spec, where, custom);
      if (Object.keys(options).length > 0) descriptor["logicalTypeOptions"] = options;
      const enumeration = spec.facets["enumeration"];
      if (Array.isArray(enumeration)) {
        const primitive = this.enumValues(spec.base, enumeration as readonly NeutralValue[], where);
        if (primitive.every((v) => v === null || ["string", "number", "boolean"].includes(typeof v))) {
          descriptor["enum"] = primitive.map((value) => ({ value }));
        } else {
          custom.push(cp("lutamlEnumValues", primitive));
        }
      } else if (enumeration !== undefined) {
        where("enumeration must be an array");
      }
      return descriptor;
    }
    if (type.kind !== "model") {
      return fail({ reason: "invalid_document", model_id: modelId, attribute: attr.name, format: "json", detail: "unknown type kind" });
    }
    if (disc !== undefined) {
      custom.push(
        cp("lutamlPolymorphic", {
          attribute: disc.attribute,
          cases: Object.fromEntries(Object.entries(disc.cases).sort(([a], [b]) => compareBytes(a, b))),
          base: type.id,
        }),
      );
      return {
        logicalType: "object",
        physicalType: "object",
        description: `polymorphic LML model (base ${type.id}); see lutamlPolymorphic`,
      };
    }
    if (stack.includes(type.id)) {
      custom.push(cp("lutamlModelRef", type.id));
      return {
        logicalType: "object",
        physicalType: "object",
        description: `recursive reference to LML model ${type.id}`,
      };
    }
    const target = this.doc(type.id);
    this.mappingFor(type.id);
    return {
      logicalType: "object",
      physicalType: "object",
      description: `LML model ${target.model} (register ${target.register})`,
      properties: this.modelProperties(type.id, [...stack, type.id]),
    };
  }

  modelProperties(modelId: ModelId, stack: readonly ModelId[]): OdcsObject[] {
    const doc = this.doc(modelId);
    const mapping = this.mappingFor(modelId);
    const attributes = new Map(doc.attributes.map((a) => [a.name, a as AttributeWithValues]));
    const properties: OdcsObject[] = [];
    for (const rule of mapping.rules as readonly KeyValueRule[]) {
      if (rule.to === undefined || rule.custom !== undefined) {
        fail({ reason: "unsupported_mapping", model_id: modelId, format: "json", detail: "rule has no declarative attribute" });
      }
      const attr = attributes.get(rule.to);
      if (attr === undefined) {
        fail({ reason: "dangling_reference", model_id: modelId, attribute: rule.to, format: "json", detail: `rule maps unknown attribute ${rule.to}` });
      }
      const keys = rule.key as readonly string[];
      const disc = effectiveDiscriminator(doc, attr, modelId);
      const descriptor = this.attributeDescriptor(modelId, attr, disc, stack);
      const property: { [key: string]: unknown } = { name: keys[0], ...descriptor };
      if (attr.name !== keys[0]) property["businessName"] = attr.name;
      if (keys.length > 1) {
        property["synonyms"] = keys.slice(1).map((synonym) => ({ synonym }));
      }
      properties.push(property);
    }
    return properties;
  }
}

/** ODCS property names follow the JSON mapping rules; discriminators must agree across formats as in the generator. */

function validateStableId(id: string, field: string): string {
  if (typeof id !== "string" || id === "" || !STABLE_ID.test(id)) {
    return fail({ reason: "invalid_document", location: `/${field}`, detail: `${field} must match the ODCS StableId pattern` });
  }
  return id;
}

/**
 * Exports an ODCS v3.2 DataContract for the selected root models. Refusals
 * match `exportJsonSchema` (hooks, unsupported mappings/types/facets refuse
 * by name) so a contract is never emitted for a model whose JSON wire form
 * cannot be described.
 */
export function exportOdcsContract(bundle: Bundle, options: OdcsExportOptions = {}): OdcsObject {
  const profile = options.profile ?? "strict";
  const roots = selectRoots(bundle, options);
  if (roots.length === 0) {
    fail({ reason: "invalid_document", detail: "bundle has no roots to export" });
  }
  // The JSON Schema export enforces the shared mapping/type/facet refusals.
  exportJsonSchema(bundle, {
    roots,
    profile,
    ...(options.generatorVersion === undefined ? {} : { generatorVersion: options.generatorVersion }),
    ...(options.typeSchemas === undefined ? {} : { typeSchemas: options.typeSchemas }),
  });
  const identity: ContractIdentity = contractIdentity(bundle, {
    schemaProfile: profile,
    roots,
    ...(options.generatorVersion === undefined ? {} : { generatorVersion: options.generatorVersion }),
  });
  const checksum = bundleChecksum(bundle);
  const defaultId = `lutaml-${checksum.replace(/^sha256:/, "")}`;
  const id = validateStableId(options.id ?? defaultId, "id");
  const rootDoc = bundle.models[roots[0] as ModelId] as ModelDocument;
  const name = options.name ?? (roots.length === 1 ? rootDoc.model : "lutaml-contract");
  const builder = new OdcsBuilder(bundle, profile);
  const schema = roots.map((root) => {
    const doc = bundle.models[root] as ModelDocument;
    return {
      name: doc.model,
      logicalType: "object",
      physicalType: "object",
      description: `LML root model ${doc.model} (register ${doc.register})`,
      properties: builder.modelProperties(root, [root]),
      customProperties: [
        cp("lutamlModelId", root),
        cp("lutamlModelChecksum", modelChecksum(bundle, root)),
      ],
    };
  });
  const customProperties: OdcsCustomProperty[] = [
    cp("lutamlContractIdentity", identity as unknown as CustomPropertyRecord),
    cp("lutamlWireProfile", identity.profile),
    cp("lutamlSchemaProfile", identity.schema_profile),
    cp("lutamlCapabilities", [...bundle.capabilities]),
    ...(options.customProperties ?? []),
  ];
  return {
    version: options.version ?? "1.0.0",
    kind: "DataContract",
    apiVersion: "v3.2.0",
    id,
    name,
    status: options.status ?? "draft",
    description: {
      purpose: options.description ?? `LutaML model contract for ${name}`,
      limitations:
        "Generated from LML declarations. Exact integer range facets on portable string values are recorded in customProperties; polymorphic attributes and recursive model references are named metadata, not expanded ODCS types.",
    },
    schema,
    customProperties,
  };
}
