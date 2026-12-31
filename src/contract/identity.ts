import { canonicalManifestJson, packageVersion, sha256Of } from "../artifacts/index.js";
import { LmlError } from "../contracts.js";
import type { Bundle, Checksum, ModelId } from "../contracts.js";
import { bundleChecksum, modelChecksum } from "../lml/index.js";

/** The two schema profiles a contract export can describe. */
export type ContractProfile = "strict" | "permissive";

export const CONTRACT_IDENTITY_FORMAT = "lutaml-contract-identity-v1" as const;
export const PORTABLE_WIRE_PROFILE = "portable-exact-json-v1" as const;

export interface ContractIdentityOptions {
  /** Wire profile named by the identity; defaults to portable-exact-json-v1. */
  readonly profile?: string;
  /** Schema strictness profile; defaults to strict. */
  readonly schemaProfile?: ContractProfile;
  /** Export one root model. */
  readonly root?: ModelId;
  /** Export an explicit root subset; defaults to the bundle roots. */
  readonly roots?: readonly ModelId[];
  /** Generator identity; defaults to `lutaml-ts/<package version>`. */
  readonly generatorVersion?: string;
}

export interface ContractIdentity {
  readonly format: typeof CONTRACT_IDENTITY_FORMAT;
  readonly bundle_checksum: Checksum;
  readonly profile: string;
  readonly schema_profile: ContractProfile;
  readonly generator_version: string;
  readonly roots: readonly { readonly model_id: ModelId; readonly model_checksum: Checksum }[];
  /** SHA-256 of the canonical JSON identity without this field. */
  readonly contract_digest: Checksum;
}

export function defaultGeneratorVersion(): string {
  return `lutaml-ts/${packageVersion()}`;
}

/** The selected roots: `root` wins over `roots`, which wins over the bundle's roots. */
export function selectRoots(bundle: Bundle, options: Pick<ContractIdentityOptions, "root" | "roots"> = {}): ModelId[] {
  const roots = options.root !== undefined ? [options.root] : [...(options.roots ?? bundle.roots)];
  for (const id of roots) {
    if (!Object.hasOwn(bundle.models, id)) {
      throw new LmlError({ reason: "dangling_reference", model_id: id, location: "/roots", detail: "root is not in the bundle" });
    }
  }
  return roots;
}

function freezeless<T extends object>(value: T): T {
  return Object.freeze(value);
}

/**
 * Versioned contract identity binding a consumer to an exact model graph:
 * canonical bundle checksum, per-root model checksums, wire profile, schema
 * profile and generator version. `contract_digest` pins the whole identity.
 */
export function contractIdentity(bundle: Bundle, options: ContractIdentityOptions = {}): ContractIdentity {
  const profile = options.profile ?? PORTABLE_WIRE_PROFILE;
  const schemaProfile = options.schemaProfile ?? "strict";
  const roots = selectRoots(bundle, options);
  const rootEntries = roots.map((id) =>
    freezeless({ model_id: id, model_checksum: modelChecksum(bundle, id) }),
  );
  const body = {
    format: CONTRACT_IDENTITY_FORMAT,
    bundle_checksum: bundleChecksum(bundle),
    profile,
    schema_profile: schemaProfile,
    generator_version: options.generatorVersion ?? defaultGeneratorVersion(),
    roots: rootEntries,
  };
  const contractDigest = sha256Of(canonicalManifestJson(body as never));
  return freezeless({ ...body, contract_digest: contractDigest });
}
