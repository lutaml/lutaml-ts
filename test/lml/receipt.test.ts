import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  LmlError,
  RECEIPT_FORMAT,
  bundleChecksum,
  canonicalManifestJson,
  createValidationReceipt,
  loadBundle,
  loadDocument,
  loadManifest,
  sha256Of,
  validationReceiptJson,
  verifyValidationReceipt,
} from "../../src/index.js";
import type { ValidationReceipt } from "../../src/index.js";

const bundleBytes = readFileSync(new URL("../cli/bundle.json", import.meta.url));
const yamlBundleBytes = readFileSync(new URL("../fixtures/lml_conformance/core/schema.yaml", import.meta.url));
const jsonBundleBytes = readFileSync(new URL("../fixtures/lml_conformance/core/schema.json", import.meta.url));
const manifestBytes = readFileSync(new URL("../fixtures/lml_conformance/core/manifest.json", import.meta.url));
const documentBytes = readFileSync(new URL("./fixtures/v2_node.json", import.meta.url));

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

describe("validation receipts", () => {
  it("records a valid bundle validation with identity, digests and tool version", () => {
    const receipt = createValidationReceipt({ input: bundleBytes, format: "json", kind: "bundle" });
    expect(receipt.format).toBe(RECEIPT_FORMAT);
    expect(receipt.tool.name).toBe("lutaml");
    expect(receipt.tool.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(receipt.kind).toBe("bundle");
    expect(receipt.input_format).toBe("json");
    expect(receipt.input_sha256).toBe(sha256Of(bundleBytes));
    expect(receipt.lml_checksum).toBe(bundleChecksum(loadBundle(bundleBytes, "json")));
    expect(receipt.result).toEqual({ valid: true });
    expect(receipt.receipt_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(JSON.parse(validationReceiptJson(receipt))).toEqual(receipt);
    expect(verifyValidationReceipt(receipt)).toEqual(receipt);
    expect(verifyValidationReceipt(JSON.stringify(receipt))).toEqual(receipt);
    expect(verifyValidationReceipt(new TextEncoder().encode(validationReceiptJson(receipt)))).toEqual(receipt);
    expect(verifyValidationReceipt(receipt, { input: bundleBytes })).toEqual(receipt);
    expect(verifyValidationReceipt(receipt, { expectedInputSha256: receipt.input_sha256 })).toEqual(receipt);
    expect(verifyValidationReceipt(receipt, { expectedLmlChecksum: receipt.lml_checksum as string })).toEqual(receipt);
  });

  it("reads equivalent JSON and YAML bundles to the same lml checksum", () => {
    const jsonReceipt = createValidationReceipt({ input: jsonBundleBytes, format: "json", kind: "bundle" });
    const yamlReceipt = createValidationReceipt({ input: yamlBundleBytes, format: "yaml", kind: "bundle" });
    expect(jsonReceipt.result).toEqual({ valid: true });
    expect(yamlReceipt.result).toEqual({ valid: true });
    expect(yamlReceipt.lml_checksum).toBe(jsonReceipt.lml_checksum);
    expect(verifyValidationReceipt(yamlReceipt, { input: yamlBundleBytes })).toEqual(yamlReceipt);
    expect(verifyValidationReceipt(yamlReceipt, { expectedLmlChecksum: jsonReceipt.lml_checksum as string })).toEqual(yamlReceipt);
    expect(infoOf(() => verifyValidationReceipt(yamlReceipt, { expectedLmlChecksum: `sha256:${"0".repeat(64)}` }))?.reason).toBe("checksum_mismatch");
  });

  it("records document and manifest validations against their canonical identities", () => {
    const doc = createValidationReceipt({ input: documentBytes, format: "json", kind: "document" });
    expect(doc.result).toEqual({ valid: true });
    expect(doc.lml_checksum).toBe(loadDocument(documentBytes, "json").checksum);
    expect(verifyValidationReceipt(doc, { input: documentBytes })).toEqual(doc);

    const man = createValidationReceipt({ input: manifestBytes, format: "json", kind: "manifest" });
    expect(man.result).toEqual({ valid: true });
    expect(man.lml_checksum).toBe(loadManifest(manifestBytes, "json").lml_checksum);
    expect(verifyValidationReceipt(man, { input: manifestBytes })).toEqual(man);
  });

  it("records refusals as invalid results with the LML error details and no identity", () => {
    const badBundle = createValidationReceipt({ input: new TextEncoder().encode('{"lml_bundle":1}'), format: "json", kind: "bundle" });
    expect(badBundle.result.valid).toBe(false);
    expect(badBundle.result.reason).toBe("invalid_document");
    expect(badBundle.lml_checksum).toBeNull();
    expect(verifyValidationReceipt(badBundle)).toEqual(badBundle);
    expect(verifyValidationReceipt(badBundle, { input: new TextEncoder().encode('{"lml_bundle":1}') })).toEqual(badBundle);

    const badDoc = createValidationReceipt({ input: new TextEncoder().encode('{"lml":2,"model":"X"}'), format: "json", kind: "document" });
    expect(badDoc.result.valid).toBe(false);
    expect(badDoc.result.reason).toBe("invalid_document");
    expect(badDoc.result.location).toBe("/register");
    expect(verifyValidationReceipt(badDoc)).toEqual(badDoc);

    const badManifest = createValidationReceipt({ input: new TextEncoder().encode("{}"), format: "json", kind: "manifest" });
    expect(badManifest.result.valid).toBe(false);
    expect(badManifest.result.reason).toBe("invalid_document");
    expect(verifyValidationReceipt(badManifest)).toEqual(badManifest);
  });

  it("detects tampered receipts, swapped inputs and forged results", () => {
    const receipt = createValidationReceipt({ input: bundleBytes, format: "json", kind: "bundle" });
    expect(infoOf(() => verifyValidationReceipt({ ...receipt, lml_checksum: `sha256:${"0".repeat(64)}` }))?.reason).toBe("checksum_mismatch");
    expect(infoOf(() => verifyValidationReceipt({ ...receipt, result: { valid: false, reason: "invalid_document" } }))?.reason).toBe("checksum_mismatch");
    expect(infoOf(() => verifyValidationReceipt({ ...receipt, extra: true } as ValidationReceipt))?.reason).toBe("invalid_document");
    expect(infoOf(() => verifyValidationReceipt("not json"))?.reason).toBe("invalid_document");
    expect(infoOf(() => verifyValidationReceipt({ ...receipt, input_format: "toml" } as unknown as ValidationReceipt))?.reason).toBe("unsupported_format");
    expect(infoOf(() => verifyValidationReceipt({ ...receipt, kind: "other" } as unknown as ValidationReceipt))?.reason).toBe("invalid_document");
    expect(infoOf(() => verifyValidationReceipt({ ...receipt, tool: { name: "lutaml" } } as unknown as ValidationReceipt))?.reason).toBe("invalid_document");
    expect(infoOf(() => verifyValidationReceipt(receipt, { input: yamlBundleBytes }))?.reason).toBe("checksum_mismatch");
    expect(infoOf(() => verifyValidationReceipt(receipt, { expectedInputSha256: `sha256:${"0".repeat(64)}` }))?.reason).toBe("checksum_mismatch");

    // A structurally valid forged receipt (digest recomputed) must fail when the input is revalidated.
    const badBytes = new TextEncoder().encode('{"lml_bundle":1}');
    const invalidReceipt = createValidationReceipt({ input: badBytes, format: "json", kind: "bundle" });
    const forgedBody = {
      format: invalidReceipt.format,
      tool: invalidReceipt.tool,
      kind: invalidReceipt.kind,
      input_format: invalidReceipt.input_format,
      input_sha256: invalidReceipt.input_sha256,
      lml_checksum: null,
      result: { valid: true },
    };
    const forged: ValidationReceipt = { ...forgedBody, receipt_digest: sha256Of(canonicalManifestJson(forgedBody as never)) };
    expect(forged.receipt_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(verifyValidationReceipt(forged)).toEqual(forged);
    expect(infoOf(() => verifyValidationReceipt(forged, { input: badBytes }))?.reason).toBe("checksum_mismatch");
  });

  it("refuses an invalid receipt result shape", () => {
    const receipt = createValidationReceipt({ input: bundleBytes, format: "json", kind: "bundle" });
    const withBody = (result: unknown): ValidationReceipt => {
      const body = {
        format: receipt.format,
        tool: receipt.tool,
        kind: receipt.kind,
        input_format: receipt.input_format,
        input_sha256: receipt.input_sha256,
        lml_checksum: receipt.lml_checksum,
        result,
      };
      return { ...body, receipt_digest: sha256Of(canonicalManifestJson(body as never)) } as ValidationReceipt;
    };
    expect(infoOf(() => verifyValidationReceipt(withBody({ valid: true, reason: "invalid_document" })))?.reason).toBe("invalid_document");
    expect(infoOf(() => verifyValidationReceipt(withBody({ valid: false, reason: "made_up_code" })))?.reason).toBe("invalid_document");
    expect(infoOf(() => verifyValidationReceipt(withBody({ valid: false, reason: "invalid_document", extra: 1 })))?.reason).toBe("invalid_document");
    expect(infoOf(() => verifyValidationReceipt(withBody({ valid: false })))?.reason).toBe("invalid_document");
    expect(infoOf(() => verifyValidationReceipt(withBody({ valid: "yes" })))?.reason).toBe("invalid_document");
  });
});
