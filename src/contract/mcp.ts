/**
 * LML -> MCP tool contract export.
 *
 * One MCP tool definition per selected root model. Each tool carries JSON
 * Schema 2020-12 `inputSchema` and `outputSchema` for the portable wire form
 * of the model and binds the exact contract in `_meta["lutaml/contract"]`
 * (bundle checksum, per-root model checksum, profile, generator version and
 * contract digest). This module exports schema definitions only; it starts no
 * MCP server and executes no handler.
 */
import { createHash } from "node:crypto";
import { fail } from "../generator/names.js";
import type { Bundle } from "../contracts.js";
import { compareBytes } from "../lml/validator.js";
import { exportJsonSchema } from "./json-schema.js";
import type { JsonSchemaObject, JsonSchemaOptions } from "./json-schema.js";
import { selectRoots } from "./identity.js";
import type { ContractIdentity } from "./identity.js";

export interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
  readonly outputSchema: JsonSchemaObject;
  readonly _meta: { readonly "lutaml/contract": ContractIdentity };
}

/** MCP tool name for a model ID: `lml_<slug>`, unique, at most 128 characters. */
export function mcpToolName(modelId: string): string {
  const slug = modelId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_");
  let name = `lml_${slug === "" ? "model" : slug}`;
  if (name.length > 128) {
    const digest = createHash("sha256").update(modelId, "utf8").digest("hex").slice(0, 8);
    name = `${name.slice(0, 119)}_${digest}`;
  }
  return name;
}

function schemaBody(schema: JsonSchemaObject): JsonSchemaObject {
  const out: { [key: string]: unknown } = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "x-lutaml-contract" || key === "$comment" || key === "$id") continue;
    out[key] = value;
  }
  // MCP requires an object schema for tool input and output.
  out["type"] = "object";
  return out;
}

/**
 * Exports one MCP tool schema per selected root model. Refusals match
 * `exportJsonSchema` (unsupported mappings, types and unbound facets refuse by
 * name); an empty root set returns no tools.
 */
export function exportMcpTools(bundle: Bundle, options: JsonSchemaOptions = {}): McpTool[] {
  const roots = selectRoots(bundle, options);
  const tools: McpTool[] = [];
  const names = new Map<string, string>();
  for (const root of roots) {
    const schema = exportJsonSchema(bundle, { ...options, root });
    const identity = schema["x-lutaml-contract"] as ContractIdentity;
    const name = mcpToolName(root);
    const clash = names.get(name);
    if (clash !== undefined) {
      fail({ reason: "duplicate_id", model_id: root, detail: `MCP tool name ${name} collides with ${clash}` });
    }
    names.set(name, root);
    const doc = bundle.models[root];
    const record = doc === undefined ? undefined : `LML model ${doc.model} (register ${doc.register})`;
    const profile = identity.profile;
    const modelChecksum = identity.roots.find((entry) => entry.model_id === root)?.model_checksum ?? identity.bundle_checksum;
    tools.push({
      name,
      description: `${record ?? `LML model ${root}`}: ${profile} record contract ${modelChecksum} (bundle ${identity.bundle_checksum}, ${identity.schema_profile} schema).`,
      inputSchema: schemaBody(schema),
      outputSchema: schemaBody(schema),
      _meta: { "lutaml/contract": identity },
    });
  }
  return tools.sort((a, b) => compareBytes(a.name, b.name));
}
