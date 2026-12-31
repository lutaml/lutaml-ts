import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  LmlError,
  SIGNATURE_FORMAT,
  bundleChecksum,
  bundleSignaturePayload,
  loadBundle,
  loadManifest,
  manifestChecksum,
  manifestSignaturePayload,
  parseSignatureEnvelope,
  sha256Of,
  signBundle,
  signManifest,
  signPayload,
  signatureEnvelopeJson,
  verifyBundleSignature,
  verifyManifestSignature,
  verifyPayload,
} from "../../src/index.js";
import type { Bundle, SignatureEnvelope } from "../../src/index.js";

type KeyLike = { readonly publicKey: KeyObject; readonly privateKey: KeyObject };

function ed25519(): KeyLike {
  return generateKeyPairSync("ed25519");
}
function p256(): KeyLike {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" });
}
function rsa(): KeyLike {
  return generateKeyPairSync("rsa", { modulusLength: 2048 });
}

const bundle = loadBundle(readFileSync(new URL("../cli/bundle.json", import.meta.url)), "json");
const oracleBundle = loadBundle(
  readFileSync(new URL("../fixtures/lml_conformance/core/schema.json", import.meta.url)),
  "json",
);
const manifest = loadManifest(readFileSync(new URL("../fixtures/lml_conformance/core/manifest.json", import.meta.url)), "json");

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

function flipSignatureBit(envelope: SignatureEnvelope): SignatureEnvelope {
  const bytes = Buffer.from(envelope.signature, "base64url");
  bytes[0] = (bytes[0] as number) ^ 0x01;
  return { ...envelope, signature: bytes.toString("base64url") };
}

describe("detached canonical signatures", () => {
  const keys = { ed25519: ed25519(), ES256: p256(), RS256: rsa() } as const;

  it.each(["ed25519", "ES256", "RS256"] as const)("signs and verifies bundles with %s", (algorithm) => {
    const { publicKey, privateKey } = keys[algorithm];
    const envelope = signBundle(bundle, privateKey, { keyId: "release-key-1" });
    expect(envelope.format).toBe(SIGNATURE_FORMAT);
    expect(envelope.algorithm).toBe(algorithm);
    expect(envelope.key_id).toBe("release-key-1");
    expect(envelope.payload_sha256).toBe(bundleChecksum(bundle));
    expect(envelope.signature).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(envelope.signature).not.toContain("=");
    expect(Object.keys(envelope).sort()).toEqual(["algorithm", "format", "key_id", "payload_sha256", "signature"]);
    // No private material appears in the envelope.
    const serialized = signatureEnvelopeJson(envelope);
    expect(serialized).not.toContain("PRIVATE KEY");
    expect(verifyBundleSignature(bundle, envelope, publicKey)).toBe(bundleChecksum(bundle));
    expect(verifyPayload(bundleSignaturePayload(bundle), serialized, publicKey)).toBe(bundleChecksum(bundle));
    expect(verifyBundleSignature(bundle, new TextEncoder().encode(serialized), publicKey)).toBe(bundleChecksum(bundle));
    expect(parseSignatureEnvelope(serialized)).toEqual(envelope);
    expect(signatureEnvelopeJson(envelope)).toBe(signatureEnvelopeJson(JSON.parse(serialized)));
    // A private key supplied to verify derives its public half.
    expect(verifyBundleSignature(bundle, envelope, privateKey)).toBe(bundleChecksum(bundle));
  });

  it("accepts PEM strings and Uint8Array keys as well as KeyObjects", () => {
    const { publicKey, privateKey } = ed25519();
    const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const envelope = signBundle(bundle, privatePem);
    expect(verifyBundleSignature(bundle, envelope, publicPem)).toBe(bundleChecksum(bundle));
    expect(verifyBundleSignature(bundle, envelope, new TextEncoder().encode(publicPem))).toBe(bundleChecksum(bundle));
  });

  it("rejects a tampered bundle, tampered signature, wrong key and wrong envelope fields", () => {
    const { publicKey, privateKey } = ed25519();
    const envelope = signBundle(bundle, privateKey);
    const other = ed25519();

    const tampered = structuredClone(bundle) as unknown as { roots: string[] };
    tampered.roots = [...tampered.roots, "Other@default"];
    expect(infoOf(() => verifyBundleSignature(tampered as unknown as Bundle, envelope, publicKey))?.reason).toBe("checksum_mismatch");

    const badSignature = flipSignatureBit(envelope);
    expect(infoOf(() => verifyBundleSignature(bundle, badSignature, publicKey))?.reason).toBe("checksum_mismatch");
    expect(infoOf(() => verifyBundleSignature(bundle, badSignature, publicKey))?.detail).toMatch(/does not verify/);

    expect(infoOf(() => verifyBundleSignature(bundle, envelope, other.publicKey))?.reason).toBe("checksum_mismatch");

    const wrongDigest: SignatureEnvelope = { ...envelope, payload_sha256: `sha256:${"0".repeat(64)}` };
    expect(infoOf(() => verifyBundleSignature(bundle, wrongDigest, publicKey))?.reason).toBe("checksum_mismatch");
    expect(infoOf(() => verifyBundleSignature(bundle, wrongDigest, publicKey))?.location).toBe("/payload_sha256");

    expect(infoOf(() => verifyBundleSignature(bundle, envelope, keys.ES256.publicKey))?.reason).toBe("invalid_document");
  });

  it("refuses malformed envelopes by name", () => {
    const { privateKey } = ed25519();
    const envelope = signBundle(bundle, privateKey);
    const cases: [string, unknown, string][] = [
      ["not JSON", "not json", "invalid_document"],
      ["array", "[]", "invalid_document"],
      ["unknown field", { ...envelope, extra: true }, "invalid_document"],
      ["wrong format", { ...envelope, format: "other-v1" }, "invalid_document"],
      ["unknown algorithm", { ...envelope, algorithm: "HS256" }, "unsupported_format"],
      ["bad digest shape", { ...envelope, payload_sha256: "sha256:xyz" }, "invalid_document"],
      ["padded signature", { ...envelope, signature: `${envelope.signature}==` }, "invalid_document"],
      ["bad base64url", { ...envelope, signature: "!!!!" }, "invalid_document"],
      ["short signature", { ...envelope, signature: "AAAA" }, "invalid_document"],
      ["non-canonical base64url", { ...envelope, signature: `${envelope.signature.slice(0, -1)}B` }, "invalid_document"],
      ["empty key id", { ...envelope, key_id: "" }, "invalid_document"],
    ];
    for (const [name, candidate, reason] of cases) {
      const info = infoOf(() => parseSignatureEnvelope(candidate as SignatureEnvelope));
      expect(info?.reason, name).toBe(reason);
    }
  });

  it("refuses unsupported key types, weak RSA keys, wrong roles and mismatched algorithm options", () => {
    const { publicKey, privateKey } = ed25519();
    const x25519 = generateKeyPairSync("x25519");
    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const weakRsa = generateKeyPairSync("rsa", { modulusLength: 1024 });
    expect(infoOf(() => signBundle(bundle, x25519.privateKey))?.reason).toBe("invalid_document");
    expect(infoOf(() => signBundle(bundle, p384.privateKey))?.reason).toBe("invalid_document");
    expect(infoOf(() => signBundle(bundle, weakRsa.privateKey))?.reason).toBe("invalid_document");
    expect(infoOf(() => signBundle(bundle, publicKey))?.reason).toBe("invalid_document");
    expect(infoOf(() => signBundle(bundle, privateKey, { algorithm: "ES256" }))?.reason).toBe("invalid_document");
    expect(infoOf(() => signBundle(bundle, privateKey, { keyId: "" }))?.reason).toBe("invalid_document");
    expect(signBundle(bundle, privateKey, { algorithm: "ed25519" }).algorithm).toBe("ed25519");
    const envelope = signBundle(bundle, privateKey);
    expect(infoOf(() => verifyBundleSignature(bundle, envelope, p384.publicKey))?.reason).toBe("invalid_document");
    expect(infoOf(() => verifyPayload(new Uint8Array(), envelope, publicKey))?.reason).toBe("checksum_mismatch");
  });

  it("signs arbitrary bytes and empty payloads", () => {
    const { publicKey, privateKey } = p256();
    const payload = new TextEncoder().encode("canonical-payload");
    const envelope = signPayload(payload, privateKey);
    expect(envelope.payload_sha256).toBe(sha256Of(payload));
    expect(verifyPayload(payload, envelope, publicKey)).toBe(sha256Of(payload));
    const empty = signPayload(new Uint8Array(), privateKey);
    expect(verifyPayload(new Uint8Array(), empty, publicKey)).toBe(sha256Of(new Uint8Array()));
  });

  it("excludes bundle provenance from the signed identity", () => {
    const { publicKey, privateKey } = ed25519();
    const withProvenance = structuredClone(oracleBundle) as Bundle & { provenance?: { source_revision: string } };
    withProvenance.provenance = { source_revision: "a".repeat(40) };
    expect(bundleSignaturePayload(withProvenance)).toEqual(bundleSignaturePayload(oracleBundle));
    const envelope = signBundle(withProvenance, privateKey);
    expect(verifyBundleSignature(oracleBundle, envelope, publicKey)).toBe(bundleChecksum(oracleBundle));
  });

  it("signs and verifies generation manifests", () => {
    const { publicKey, privateKey } = rsa();
    const envelope = signManifest(manifest, privateKey);
    expect(envelope.payload_sha256).toBe(manifestChecksum(manifest));
    expect(verifyManifestSignature(manifest, envelope, publicKey)).toBe(manifestChecksum(manifest));
    expect(verifyPayload(manifestSignaturePayload(manifest), envelope, publicKey)).toBe(sha256Of(manifestSignaturePayload(manifest)));
    const tampered = structuredClone(manifest) as { generator_version: string };
    tampered.generator_version = "tampered";
    expect(infoOf(() => verifyManifestSignature(tampered as unknown as typeof manifest, envelope, publicKey))?.reason).toBe("checksum_mismatch");
  });
});
