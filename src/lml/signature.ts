/**
 * Detached canonical signatures for LML bundles, manifests and arbitrary
 * canonical JSON payloads.
 *
 * Envelope format `lutaml-detached-signature-v1` (canonical JSON object):
 *
 *   {
 *     "format": "lutaml-detached-signature-v1",
 *     "algorithm": "ed25519" | "ES256" | "RS256",
 *     "key_id": "optional hint",
 *     "payload_sha256": "sha256:<hex of the exact signed bytes>",
 *     "signature": "<base64url, unpadded>"
 *   }
 *
 * The signed bytes are the UTF-8 bytes of the LML canonical form:
 * `bundleCanonicalJson(bundle, {includeProvenance: false})` for a bundle (the
 * same bytes as `bundleChecksum`) and `canonicalManifestJson(manifest)` for a
 * manifest. Cryptographic operations use Node's `crypto` module with real
 * asymmetric keys: Ed25519, ECDSA P-256 with SHA-256 (IEEE P1363 r||s) or
 * RSASSA-PKCS1-v1_5 with SHA-256 (RSA >= 2048 bits). Keys are supplied by the
 * caller as PEM/DER or KeyObject; nothing is embedded or fabricated, and a
 * verification failure raises `checksum_mismatch`.
 *
 * The helpers are Node-only. Browser applications verify generated codecs
 * without Node; use WebCrypto in the application if a browser verifier is
 * needed.
 */
import {
  KeyObject,
  constants,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { canonicalManifestJson, sha256Of } from "../artifacts/index.js";
import { LmlError } from "../contracts.js";
import type { Bundle, Checksum, Manifest } from "../contracts.js";
import { bundleCanonicalJson } from "./canonical.js";

export const SIGNATURE_FORMAT = "lutaml-detached-signature-v1" as const;

export type SignatureAlgorithm = "ed25519" | "ES256" | "RS256";
export type SignatureKey = string | Uint8Array | KeyObject;

export interface SignatureEnvelope {
  readonly format: typeof SIGNATURE_FORMAT;
  readonly algorithm: SignatureAlgorithm;
  readonly key_id?: string;
  readonly payload_sha256: Checksum;
  readonly signature: string;
}

export interface SignOptions {
  /** Expected algorithm; defaults to the key's algorithm. */
  readonly algorithm?: SignatureAlgorithm;
  readonly keyId?: string;
}

const ALGORITHMS: readonly SignatureAlgorithm[] = ["ed25519", "ES256", "RS256"];
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const ENVELOPE_KEYS = new Set(["format", "algorithm", "key_id", "payload_sha256", "signature"]);

function fail(info: ConstructorParameters<typeof LmlError>[0]): never {
  throw new LmlError(info);
}

function toKeyObject(key: SignatureKey, kind: "private" | "public"): KeyObject {
  try {
    if (key instanceof KeyObject) return key;
    const input: string | Buffer = typeof key === "string" ? key : Buffer.from(key);
    return kind === "private" ? createPrivateKey(input) : createPublicKey(input);
  } catch (error) {
    return fail({
      reason: "invalid_document",
      detail: `cannot read ${kind} signature key: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

function algorithmOf(key: KeyObject): SignatureAlgorithm | undefined {
  switch (key.asymmetricKeyType) {
    case "ed25519":
      return "ed25519";
    case "ec": {
      const curve = key.asymmetricKeyDetails?.namedCurve;
      return curve === "prime256v1" || curve === "P-256" ? "ES256" : undefined;
    }
    case "rsa": {
      const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
      return bits >= 2048 ? "RS256" : undefined;
    }
    default:
      return undefined;
  }
}

function resolveAlgorithm(key: KeyObject, requested: SignatureAlgorithm | undefined): SignatureAlgorithm {
  const detected = algorithmOf(key);
  if (detected === undefined) {
    return fail({
      reason: "invalid_document",
      detail: `unsupported signature key type ${String(key.asymmetricKeyType)} (need Ed25519, ECDSA P-256 or RSA >= 2048)`,
    });
  }
  if (requested !== undefined && requested !== detected) {
    return fail({
      reason: "invalid_document",
      detail: `signature key is a ${detected} key, not ${requested}`,
    });
  }
  return detected;
}

function privateKeyOf(key: SignatureKey, requested: SignatureAlgorithm | undefined): { key: KeyObject; algorithm: SignatureAlgorithm } {
  const object = toKeyObject(key, "private");
  if (object.type !== "private") {
    fail({ reason: "invalid_document", detail: "signing needs a private key" });
  }
  return { key: object, algorithm: resolveAlgorithm(object, requested) };
}

function publicKeyOf(key: SignatureKey, requested: SignatureAlgorithm): { key: KeyObject; algorithm: SignatureAlgorithm } {
  let object = toKeyObject(key, "public");
  if (object.type === "private") object = createPublicKey(object);
  if (object.type !== "public") {
    fail({ reason: "invalid_document", detail: "verification needs a public key" });
  }
  const algorithm = resolveAlgorithm(object, requested);
  return { key: object, algorithm };
}

function payloadDigest(payload: Uint8Array): Checksum {
  return sha256Of(payload);
}

/** Signs exact bytes. The envelope records the digest of those bytes. */
export function signPayload(payload: Uint8Array, privateKey: SignatureKey, options: SignOptions = {}): SignatureEnvelope {
  const { key, algorithm } = privateKeyOf(privateKey, options.algorithm);
  let signature: Buffer;
  try {
    if (algorithm === "ed25519") signature = cryptoSign(null, payload, key);
    else if (algorithm === "ES256") signature = cryptoSign("sha256", payload, { key, dsaEncoding: "ieee-p1363" });
    else signature = cryptoSign("sha256", payload, { key, padding: constants.RSA_PKCS1_PADDING });
  } catch (error) {
    return fail({ reason: "invalid_document", detail: `signing failed: ${error instanceof Error ? error.message : String(error)}` });
  }
  if (options.keyId !== undefined && (typeof options.keyId !== "string" || options.keyId === "")) {
    fail({ reason: "invalid_document", detail: "keyId must be a non-empty string when present" });
  }
  return Object.freeze({
    format: SIGNATURE_FORMAT,
    algorithm,
    ...(options.keyId === undefined ? {} : { key_id: options.keyId }),
    payload_sha256: payloadDigest(payload),
    signature: signature.toString("base64url"),
  });
}

function decodeSignature(text: string, algorithm: SignatureAlgorithm): Buffer {
  if (typeof text !== "string" || !BASE64URL.test(text)) {
    return fail({ reason: "invalid_document", location: "/signature", detail: "signature must be unpadded base64url" });
  }
  const bytes = Buffer.from(text, "base64url");
  if (bytes.toString("base64url") !== text) {
    return fail({ reason: "invalid_document", location: "/signature", detail: "signature base64url is not canonical" });
  }
  if ((algorithm === "ed25519" || algorithm === "ES256") && bytes.length !== 64) {
    fail({ reason: "invalid_document", location: "/signature", detail: `${algorithm} signature must be 64 bytes` });
  }
  if (algorithm === "RS256" && bytes.length === 0) {
    fail({ reason: "invalid_document", location: "/signature", detail: "RS256 signature is empty" });
  }
  return bytes;
}

/**
 * Verifies a detached signature over exact bytes. Returns the verified payload
 * digest; tampering with either the payload or the signature raises
 * `checksum_mismatch`, a malformed envelope or key raises `invalid_document`.
 */
export function verifyPayload(
  payload: Uint8Array,
  envelope: SignatureEnvelope | string | Uint8Array,
  publicKey: SignatureKey,
): Checksum {
  const parsed = parseSignatureEnvelope(envelope);
  const { key, algorithm } = publicKeyOf(publicKey, parsed.algorithm);
  if (algorithm !== parsed.algorithm) {
    fail({ reason: "invalid_document", detail: `signature key is a ${algorithm} key, not ${parsed.algorithm}` });
  }
  const digest = payloadDigest(payload);
  if (parsed.payload_sha256 !== digest) {
    fail({
      reason: "checksum_mismatch",
      location: "/payload_sha256",
      detail: `signed payload digest ${digest} does not equal envelope payload_sha256 ${parsed.payload_sha256}`,
    });
  }
  const signature = decodeSignature(parsed.signature, parsed.algorithm);
  let valid: boolean;
  try {
    if (parsed.algorithm === "ed25519") valid = cryptoVerify(null, payload, key, signature);
    else if (parsed.algorithm === "ES256") valid = cryptoVerify("sha256", payload, { key, dsaEncoding: "ieee-p1363" }, signature);
    else valid = cryptoVerify("sha256", payload, { key, padding: constants.RSA_PKCS1_PADDING }, signature);
  } catch (error) {
    return fail({
      reason: "invalid_document",
      location: "/signature",
      detail: `signature verification failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
  if (!valid) {
    fail({ reason: "checksum_mismatch", location: "/signature", detail: "detached signature does not verify" });
  }
  return digest;
}

/** Parses and strictly validates a detached signature envelope. */
export function parseSignatureEnvelope(input: SignatureEnvelope | string | Uint8Array): SignatureEnvelope {
  let value: unknown = input;
  if (input instanceof Uint8Array) {
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input)) as unknown;
    } catch (error) {
      return fail({ reason: "invalid_document", detail: `signature envelope is not UTF-8 JSON: ${error instanceof Error ? error.message : String(error)}` });
    }
  } else if (typeof input === "string") {
    try {
      value = JSON.parse(input) as unknown;
    } catch (error) {
      return fail({ reason: "invalid_document", detail: `signature envelope is not JSON: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail({ reason: "invalid_document", detail: "signature envelope must be a JSON object" });
  }
  const record = value as { readonly [key: string]: unknown };
  for (const key of Object.keys(record)) {
    if (!ENVELOPE_KEYS.has(key)) {
      fail({ reason: "invalid_document", location: `/${key}`, detail: `unknown signature envelope field ${key}` });
    }
  }
  if (record["format"] !== SIGNATURE_FORMAT) {
    fail({ reason: "invalid_document", location: "/format", detail: `signature format must be ${SIGNATURE_FORMAT}` });
  }
  const algorithm = record["algorithm"];
  if (typeof algorithm !== "string" || !ALGORITHMS.includes(algorithm as SignatureAlgorithm)) {
    fail({ reason: "unsupported_format", location: "/algorithm", detail: `unsupported signature algorithm ${String(algorithm)}` });
  }
  const payload = record["payload_sha256"];
  if (typeof payload !== "string" || !DIGEST.test(payload)) {
    fail({ reason: "invalid_document", location: "/payload_sha256", detail: "payload_sha256 must be sha256:<64 lowercase hex>" });
  }
  const signature = record["signature"];
  if (typeof signature !== "string") {
    fail({ reason: "invalid_document", location: "/signature", detail: "signature must be a string" });
  }
  decodeSignature(signature, algorithm as SignatureAlgorithm);
  const keyId = record["key_id"];
  if (keyId !== undefined && (typeof keyId !== "string" || keyId === "")) {
    fail({ reason: "invalid_document", location: "/key_id", detail: "key_id must be a non-empty string when present" });
  }
  return Object.freeze({
    format: SIGNATURE_FORMAT,
    algorithm: algorithm as SignatureAlgorithm,
    ...(keyId === undefined ? {} : { key_id: keyId as string }),
    payload_sha256: payload as Checksum,
    signature,
  });
}

/** Canonical JSON text of an envelope (keys sorted by UTF-8 bytes). */
export function signatureEnvelopeJson(envelope: SignatureEnvelope | string | Uint8Array): string {
  return canonicalManifestJson(parseSignatureEnvelope(envelope) as never);
}

/** The exact canonical bytes signed for a bundle: canonical JSON without provenance. */
export function bundleSignaturePayload(bundle: Bundle): Uint8Array {
  return new TextEncoder().encode(bundleCanonicalJson(bundle, { includeProvenance: false }));
}

/** The exact canonical bytes signed for a generation manifest. */
export function manifestSignaturePayload(manifest: Manifest): Uint8Array {
  return new TextEncoder().encode(canonicalManifestJson(manifest as never));
}

export function signBundle(bundle: Bundle, privateKey: SignatureKey, options: SignOptions = {}): SignatureEnvelope {
  return signPayload(bundleSignaturePayload(bundle), privateKey, options);
}

/** Verifies a bundle signature against its canonical identity; returns the bundle checksum. */
export function verifyBundleSignature(
  bundle: Bundle,
  envelope: SignatureEnvelope | string | Uint8Array,
  publicKey: SignatureKey,
): Checksum {
  return verifyPayload(bundleSignaturePayload(bundle), envelope, publicKey);
}

export function signManifest(manifest: Manifest, privateKey: SignatureKey, options: SignOptions = {}): SignatureEnvelope {
  return signPayload(manifestSignaturePayload(manifest), privateKey, options);
}

/** Verifies a manifest signature against its canonical manifest bytes; returns the manifest digest. */
export function verifyManifestSignature(
  manifest: Manifest,
  envelope: SignatureEnvelope | string | Uint8Array,
  publicKey: SignatureKey,
): Checksum {
  return verifyPayload(manifestSignaturePayload(manifest), envelope, publicKey);
}
