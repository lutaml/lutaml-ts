/**
 * Validation receipts for LML documents, bundles and manifests.
 *
 * A receipt records what was validated (input digest, kind and format), the
 * canonical identity of the accepted artifact (`lml_checksum`), the result or
 * first error, and the tool version. `receipt_digest` is the SHA-256 of the
 * canonical JSON receipt without that field, so any edit is detected; sign
 * `validationReceiptJson(receipt)` bytes with the detached signature helpers
 * when an external authenticity anchor is needed.
 */
import { canonicalManifestJson, packageVersion, sha256Of } from "../artifacts/index.js";
import { ERROR_CODES, LmlError } from "../contracts.js";
import { PACKAGE_NAME } from "../version.js";
import type { Checksum, ErrorCode, SchemaFormat } from "../contracts.js";
import { bundleChecksum, loadBundle, loadDocument, loadManifest } from "./index.js";

export const RECEIPT_FORMAT = "lutaml-validation-receipt-v1" as const;

export type ValidationKind = "document" | "bundle" | "manifest";

export interface ValidationReceiptResult {
  readonly valid: boolean;
  readonly reason?: ErrorCode;
  readonly location?: string;
  readonly detail?: string;
}

export interface ValidationReceipt {
  readonly format: typeof RECEIPT_FORMAT;
  readonly tool: { readonly name: string; readonly version: string };
  readonly kind: ValidationKind;
  readonly input_format: SchemaFormat;
  readonly input_sha256: Checksum;
  /** Canonical identity of the accepted artifact; null when validation failed. */
  readonly lml_checksum: Checksum | null;
  readonly result: ValidationReceiptResult;
  readonly receipt_digest: Checksum;
}

export interface CreateValidationReceiptOptions {
  readonly input: Uint8Array;
  readonly format: SchemaFormat;
  readonly kind: ValidationKind;
}

export interface VerifyValidationReceiptOptions {
  /** When supplied, the receipt is checked against a fresh validation of these bytes. */
  readonly input?: Uint8Array;
  readonly expectedInputSha256?: string;
  readonly expectedLmlChecksum?: string;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const KINDS: readonly ValidationKind[] = ["document", "bundle", "manifest"];
const FORMATS: readonly SchemaFormat[] = ["json", "yaml"];
const RECEIPT_KEYS = new Set(["format", "tool", "kind", "input_format", "input_sha256", "lml_checksum", "result", "receipt_digest"]);
const RESULT_KEYS = new Set(["valid", "reason", "location", "detail"]);

function fail(info: ConstructorParameters<typeof LmlError>[0]): never {
  throw new LmlError(info);
}

function digestOfReceipt(receipt: Omit<ValidationReceipt, "receipt_digest">): Checksum {
  return sha256Of(canonicalManifestJson(receipt as never));
}

function validate(input: Uint8Array, format: SchemaFormat, kind: ValidationKind): { lml_checksum: Checksum | null; result: ValidationReceiptResult } {
  try {
    if (kind === "document") {
      return { lml_checksum: loadDocument(input, format).checksum, result: Object.freeze({ valid: true }) };
    }
    if (kind === "bundle") {
      return { lml_checksum: bundleChecksum(loadBundle(input, format)), result: Object.freeze({ valid: true }) };
    }
    return { lml_checksum: loadManifest(input, format).lml_checksum, result: Object.freeze({ valid: true }) };
  } catch (error) {
    if (!(error instanceof LmlError)) throw error;
    const info = error.info;
    const result: { [key: string]: unknown } = { valid: false, reason: info.reason };
    if (info.location !== undefined) result["location"] = info.location;
    if (info.detail !== undefined) result["detail"] = info.detail;
    return { lml_checksum: null, result: Object.freeze(result) as unknown as ValidationReceiptResult };
  }
}

/** Creates a validation receipt by running the LML loader for `kind`. Invalid input yields `result.valid: false`, not an exception. */
export function createValidationReceipt(options: CreateValidationReceiptOptions): ValidationReceipt {
  if (!KINDS.includes(options.kind)) fail({ reason: "invalid_document", location: "/kind", detail: `unknown validation kind ${String(options.kind)}` });
  if (!FORMATS.includes(options.format)) fail({ reason: "unsupported_format", location: "/input_format", detail: `unknown input format ${String(options.format)}` });
  const outcome = validate(options.input, options.format, options.kind);
  const body: Omit<ValidationReceipt, "receipt_digest"> = {
    format: RECEIPT_FORMAT,
    tool: Object.freeze({ name: PACKAGE_NAME, version: packageVersion() }),
    kind: options.kind,
    input_format: options.format,
    input_sha256: sha256Of(options.input),
    lml_checksum: outcome.lml_checksum,
    result: outcome.result,
  };
  return Object.freeze({ ...body, receipt_digest: digestOfReceipt(body) });
}

function parseReceipt(input: ValidationReceipt | string | Uint8Array): ValidationReceipt {
  let value: unknown = input;
  if (input instanceof Uint8Array || typeof input === "string") {
    try {
      const text = input instanceof Uint8Array ? new TextDecoder("utf-8", { fatal: true }).decode(input) : input;
      value = JSON.parse(text) as unknown;
    } catch (error) {
      return fail({ reason: "invalid_document", detail: `validation receipt is not JSON: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail({ reason: "invalid_document", detail: "validation receipt must be a JSON object" });
  }
  const record = value as { readonly [key: string]: unknown };
  for (const key of Object.keys(record)) {
    if (!RECEIPT_KEYS.has(key)) fail({ reason: "invalid_document", location: `/${key}`, detail: `unknown validation receipt field ${key}` });
  }
  if (record["format"] !== RECEIPT_FORMAT) {
    fail({ reason: "invalid_document", location: "/format", detail: `receipt format must be ${RECEIPT_FORMAT}` });
  }
  const tool = record["tool"];
  if (typeof tool !== "object" || tool === null || Array.isArray(tool)) {
    fail({ reason: "invalid_document", location: "/tool", detail: "tool must be an object" });
  }
  const toolRecord = tool as { readonly [key: string]: unknown };
  if (Object.keys(toolRecord).some((key) => key !== "name" && key !== "version")) {
    fail({ reason: "invalid_document", location: "/tool", detail: "tool carries only name and version" });
  }
  if (typeof toolRecord["name"] !== "string" || toolRecord["name"] === "" || typeof toolRecord["version"] !== "string" || toolRecord["version"] === "") {
    fail({ reason: "invalid_document", location: "/tool", detail: "tool needs non-empty name and version strings" });
  }
  const kind = record["kind"];
  if (typeof kind !== "string" || !KINDS.includes(kind as ValidationKind)) {
    fail({ reason: "invalid_document", location: "/kind", detail: `kind must be one of ${KINDS.join(", ")}` });
  }
  const inputFormat = record["input_format"];
  if (typeof inputFormat !== "string" || !FORMATS.includes(inputFormat as SchemaFormat)) {
    fail({ reason: "unsupported_format", location: "/input_format", detail: `input_format must be one of ${FORMATS.join(", ")}` });
  }
  const inputSha = record["input_sha256"];
  if (typeof inputSha !== "string" || !DIGEST.test(inputSha)) {
    fail({ reason: "invalid_document", location: "/input_sha256", detail: "input_sha256 must be sha256:<64 lowercase hex>" });
  }
  const lml = record["lml_checksum"];
  if (lml !== null && (typeof lml !== "string" || !DIGEST.test(lml))) {
    fail({ reason: "invalid_document", location: "/lml_checksum", detail: "lml_checksum must be null or sha256:<64 lowercase hex>" });
  }
  const resultValue = record["result"];
  if (typeof resultValue !== "object" || resultValue === null || Array.isArray(resultValue)) {
    fail({ reason: "invalid_document", location: "/result", detail: "result must be an object" });
  }
  const resultRecord = resultValue as { readonly [key: string]: unknown };
  for (const key of Object.keys(resultRecord)) {
    if (!RESULT_KEYS.has(key)) fail({ reason: "invalid_document", location: `/result/${key}`, detail: `unknown result field ${key}` });
  }
  if (typeof resultRecord["valid"] !== "boolean") {
    fail({ reason: "invalid_document", location: "/result/valid", detail: "result.valid must be a boolean" });
  }
  if (resultRecord["valid"] === true) {
    if (resultRecord["reason"] !== undefined || resultRecord["location"] !== undefined || resultRecord["detail"] !== undefined) {
      fail({ reason: "invalid_document", location: "/result", detail: "a valid result carries no error fields" });
    }
  } else {
    const reason = resultRecord["reason"];
    if (typeof reason !== "string" || !(ERROR_CODES as readonly string[]).includes(reason)) {
      fail({ reason: "invalid_document", location: "/result/reason", detail: `result.reason must be a known error code` });
    }
    if (resultRecord["location"] !== undefined && typeof resultRecord["location"] !== "string") {
      fail({ reason: "invalid_document", location: "/result/location", detail: "result.location must be a string" });
    }
    if (resultRecord["detail"] !== undefined && typeof resultRecord["detail"] !== "string") {
      fail({ reason: "invalid_document", location: "/result/detail", detail: "result.detail must be a string" });
    }
  }
  const digest = record["receipt_digest"];
  if (typeof digest !== "string" || !DIGEST.test(digest)) {
    fail({ reason: "invalid_document", location: "/receipt_digest", detail: "receipt_digest must be sha256:<64 lowercase hex>" });
  }
  const parsed: ValidationReceipt = {
    format: RECEIPT_FORMAT,
    tool: { name: toolRecord["name"] as string, version: toolRecord["version"] as string },
    kind: kind as ValidationKind,
    input_format: inputFormat as SchemaFormat,
    input_sha256: inputSha as Checksum,
    lml_checksum: lml as Checksum | null,
    result: resultRecord as unknown as ValidationReceiptResult,
    receipt_digest: digest as Checksum,
  };
  const body: Omit<ValidationReceipt, "receipt_digest"> = {
    format: parsed.format,
    tool: parsed.tool,
    kind: parsed.kind,
    input_format: parsed.input_format,
    input_sha256: parsed.input_sha256,
    lml_checksum: parsed.lml_checksum,
    result: parsed.result,
  };
  if (digestOfReceipt(body) !== digest) {
    fail({ reason: "checksum_mismatch", location: "/receipt_digest", detail: "receipt digest does not equal the canonical receipt body" });
  }
  return Object.freeze(parsed);
}

/** Canonical JSON text of a receipt, suitable as signature payload bytes. */
export function validationReceiptJson(receipt: ValidationReceipt | string | Uint8Array): string {
  return canonicalManifestJson(parseReceipt(receipt) as never);
}

/**
 * Verifies receipt structure and digest, optional digest pins, and — when
 * `input` is supplied — re-runs validation and checks that the recorded
 * result, lml checksum and digests match the supplied bytes.
 */
export function verifyValidationReceipt(
  receipt: ValidationReceipt | string | Uint8Array,
  options: VerifyValidationReceiptOptions = {},
): ValidationReceipt {
  const parsed = parseReceipt(receipt);
  if (options.expectedInputSha256 !== undefined) {
    if (!DIGEST.test(options.expectedInputSha256) || parsed.input_sha256 !== options.expectedInputSha256) {
      fail({ reason: "checksum_mismatch", location: "/input_sha256", detail: "receipt input_sha256 does not equal the pinned digest" });
    }
  }
  if (options.expectedLmlChecksum !== undefined) {
    if (!DIGEST.test(options.expectedLmlChecksum) || parsed.lml_checksum !== options.expectedLmlChecksum) {
      fail({ reason: "checksum_mismatch", location: "/lml_checksum", detail: "receipt lml_checksum does not equal the pinned digest" });
    }
  }
  if (options.input !== undefined) {
    const actualDigest = sha256Of(options.input);
    if (actualDigest !== parsed.input_sha256) {
      fail({ reason: "checksum_mismatch", location: "/input_sha256", detail: `supplied input digest ${actualDigest} does not equal receipt input_sha256 ${parsed.input_sha256}` });
    }
    const recomputed = createValidationReceipt({ input: options.input, format: parsed.input_format, kind: parsed.kind });
    const mismatch =
      recomputed.lml_checksum !== parsed.lml_checksum ||
      canonicalManifestJson(recomputed.result as never) !== canonicalManifestJson(parsed.result as never);
    if (mismatch) {
      fail({ reason: "checksum_mismatch", detail: "receipt result or lml_checksum does not match validation of the supplied input" });
    }
  }
  return parsed;
}
