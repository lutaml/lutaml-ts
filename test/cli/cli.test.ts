import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { run } from "../../src/cli.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../..");
const BUNDLE = join(HERE, "bundle.json");
const BINDINGS = join(HERE, "bindings.json");
const SCRATCH = mkdtempSync(join(REPO, "test/cli/.out-"));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

function cli(args: string[]): { status: number; stdout: string; stderr: string } {
  let stdout = "";
  let stderr = "";
  const out = vi.spyOn(process.stdout, "write").mockImplementation((c) => ((stdout += String(c)), true));
  const err = vi.spyOn(process.stderr, "write").mockImplementation((c) => ((stderr += String(c)), true));
  try {
    return { status: run(args), stdout, stderr };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p)] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

describe("generate", () => {
  const a = join(SCRATCH, "a");
  const b = join(SCRATCH, "b");

  it("writes models, codecs and a manifest, byte-identically on a second run", () => {
    const one = cli(["generate", BUNDLE, "--bindings", BINDINGS, "--format", "json", "--format", "yaml", "--out", a]);
    const two = cli(["generate", BUNDLE, "--bindings", BINDINGS, "--format", "json", "--format", "yaml", "--out", b]);
    expect([one.status, two.status]).toEqual([0, 0]);
    expect(one.stdout).toMatch(/^sha256:[0-9a-f]{64}\n$/);
    expect(one.stdout).toBe(two.stdout);
    expect(tree(a)).toEqual(tree(b));
    expect(Object.keys(tree(a))).toEqual(
      expect.arrayContaining(["models.ts", "runtime.ts", "index.ts", "json/codecs.ts", "yaml/codecs.ts", "manifest.json", "manifest.sha256"]),
    );
    expect(readFileSync(join(a, "manifest.sha256"), "utf8")).toBe(one.stdout);
  });

  it("--check passes on fresh output and flags a stale or missing file", () => {
    expect(cli(["generate", BUNDLE, "--bindings", BINDINGS, "--format", "json", "--format", "yaml", "--out", a, "--check"]).status).toBe(0);
    writeFileSync(join(a, "models.ts"), "// edited\n");
    rmSync(join(a, "json/codecs.ts"));
    const stale = cli(["generate", BUNDLE, "--bindings", BINDINGS, "--format", "json", "--format", "yaml", "--out", a, "--check"]);
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("stale: models.ts");
    expect(stale.stderr).toContain("missing: json/codecs.ts");
    expect(existsSync(join(a, "json/codecs.ts"))).toBe(false);
  });

  it("generated output compiles under strict tsc against the package sources", () => {
    const out = join(SCRATCH, "compile");
    expect(cli(["generate", BUNDLE, "--bindings", BINDINGS, "--format", "json", "--format", "yaml", "--out", out]).status).toBe(0);
    mkdirSync(out, { recursive: true });
    const up = relative(out, REPO);
    writeFileSync(
      join(out, "tsconfig.json"),
      JSON.stringify({
        extends: `${up}/tsconfig.json`,
        compilerOptions: {
          rootDir: up,
          paths: { "lutaml": [`${up}/src/index.ts`], "lutaml/exact": [`${up}/src/codecs/exact.ts`] },
        },
        include: ["./**/*.ts"],
      }),
    );
    const tsc = join(REPO, "node_modules/typescript/bin/tsc");
    const r = spawnSync(process.execPath, [tsc, "-p", join(out, "tsconfig.json")], { encoding: "utf8" });
    expect(r.stdout + r.stderr).toBe("");
    expect(r.status).toBe(0);
  }, 60_000);

  it("rejects bad usage with exit 2 and a bad bundle with exit 1", () => {
    expect(cli(["generate", BUNDLE]).status).toBe(2);
    expect(cli(["generate", BUNDLE, "--out", join(SCRATCH, "x"), "--format", "xml"]).status).toBe(2);
    const bad = join(SCRATCH, "bad.json");
    writeFileSync(bad, '{"lml_bundle": 99}');
    const r = cli(["generate", bad, "--out", join(SCRATCH, "y")]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unsupported_version");
    expect(existsSync(join(SCRATCH, "y"))).toBe(false);
  });

  it("keeps check-version and version working", () => {
    expect(cli(["version"]).stdout).toContain("manifest: 1");
    expect(cli(["check-version", BUNDLE]).stdout).toBe("ok: bundle\n");
  });
});

void execFileSync;

describe("L5: --out is resolved through the real filesystem", () => {
  const base = ["generate", BUNDLE, "--bindings", BINDINGS, "--format", "json"];

  it("refuses a symlinked directory that leaves --out, writing nothing outside", () => {
    const out = join(SCRATCH, "esc-dir/out");
    const outside = join(SCRATCH, "esc-dir/outside");
    mkdirSync(out, { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(out, "json"));
    const result = cli([...base, "--out", out]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("refusing to write outside");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses a symlinked file that leaves --out, leaving its target untouched", () => {
    const out = join(SCRATCH, "esc-file/out");
    mkdirSync(out, { recursive: true });
    const victim = join(SCRATCH, "esc-file/victim.txt");
    writeFileSync(victim, "keep\n");
    symlinkSync(victim, join(out, "models.ts"));
    const result = cli([...base, "--out", out]);
    expect(result.status).toBe(1);
    expect(readFileSync(victim, "utf8")).toBe("keep\n");
    expect(existsSync(join(out, "manifest.json"))).toBe(false);
  });

  it("refuses a dangling symlink", () => {
    const out = join(SCRATCH, "esc-dangling/out");
    mkdirSync(out, { recursive: true });
    symlinkSync(join(SCRATCH, "esc-dangling/nowhere"), join(out, "models.ts"));
    expect(cli([...base, "--out", out]).status).toBe(1);
  });

  it("control: a symlink that stays inside --out, and a symlinked --out itself, are fine", () => {
    const real = join(SCRATCH, "ok/real");
    mkdirSync(real, { recursive: true });
    mkdirSync(join(real, "inner"));
    symlinkSync(join(real, "inner"), join(real, "json"));
    const link = join(SCRATCH, "ok/link");
    symlinkSync(real, link);
    const result = cli([...base, "--out", link]);
    expect(result.status).toBe(0);
    expect(existsSync(join(real, "inner/codecs.ts"))).toBe(true);
    expect(existsSync(join(real, "manifest.json"))).toBe(true);
  });
});

describe("contract export CLI", () => {
  it("exports JSON Schema, MCP tools and ODCS to stdout or --out", () => {
    const schema = cli(["export", "json-schema", BUNDLE]);
    expect(schema.status).toBe(0);
    const schemaDoc = JSON.parse(schema.stdout) as Record<string, unknown>;
    expect(schemaDoc["$schema"]).toBe("https://json-schema.org/draft/2020-12/schema");
    expect((schemaDoc["x-lutaml-contract"] as Record<string, unknown>)["profile"]).toBe("portable-exact-json-v1");

    const mcp = cli(["export", "mcp", BUNDLE]);
    expect(mcp.status).toBe(0);
    const mcpDoc = JSON.parse(mcp.stdout) as { tools: { name: string; _meta: Record<string, unknown> }[] };
    expect(mcpDoc.tools).toHaveLength(1);
    expect(mcpDoc.tools[0]?.name).toBe("lml_codec_order_default");
    expect(mcpDoc.tools[0]?._meta["lutaml/contract"]).toBeDefined();

    const odcsFile = join(SCRATCH, "contract.odcs.json");
    const odcs = cli(["export", "odcs", BUNDLE, "--profile", "permissive", "--out", odcsFile]);
    expect(odcs.status).toBe(0);
    expect(odcs.stdout).toMatch(/^sha256:[0-9a-f]{64}\n$/);
    const odcsDoc = JSON.parse(readFileSync(odcsFile, "utf8")) as Record<string, unknown>;
    expect(odcsDoc["apiVersion"]).toBe("v3.2.0");
    expect(odcsDoc["kind"]).toBe("DataContract");
    const props = odcsDoc["customProperties"] as { property: string; value: unknown }[];
    expect(props.find((p) => p.property === "lutamlSchemaProfile")?.value).toBe("permissive");

    const rooted = cli(["export", "json-schema", BUNDLE, "--root", "Codec::Order@default", "--profile", "permissive"]);
    expect(rooted.status).toBe(0);
    expect((JSON.parse(rooted.stdout) as Record<string, unknown>)["x-lutaml-contract"]).toMatchObject({ schema_profile: "permissive" });
  });

  it("rejects bad export usage and dangling roots", () => {
    expect(cli(["export", "yaml", BUNDLE]).status).toBe(2);
    expect(cli(["export", "json-schema"]).status).toBe(2);
    expect(cli(["export", "json-schema", BUNDLE, "--profile", "loose"]).status).toBe(2);
    expect(cli(["export", "json-schema", BUNDLE, "--nope"]).status).toBe(2);
    const missing = cli(["export", "json-schema", BUNDLE, "--root", "Missing@default"]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("dangling_reference");
  });
});

describe("signature and receipt CLI", () => {
  it("signs a bundle, verifies the signature and refuses a tampered bundle", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const privateFile = join(SCRATCH, "sign-key.pem");
    const publicFile = join(SCRATCH, "verify-key.pem");
    const signatureFile = join(SCRATCH, "bundle.sig.json");
    writeFileSync(privateFile, privateKey.export({ type: "pkcs8", format: "pem" }).toString());
    writeFileSync(publicFile, publicKey.export({ type: "spki", format: "pem" }).toString());
    const signed = cli(["sign", "bundle", BUNDLE, "--key", privateFile, "--key-id", "ci", "--out", signatureFile]);
    expect(signed.status).toBe(0);
    expect(signed.stdout).toMatch(/^sha256:[0-9a-f]{64}\n$/);
    const envelope = JSON.parse(readFileSync(signatureFile, "utf8")) as Record<string, unknown>;
    expect(envelope).toMatchObject({ format: "lutaml-detached-signature-v1", algorithm: "ed25519", key_id: "ci" });
    const verified = cli(["verify", "signature", "bundle", BUNDLE, "--signature", signatureFile, "--public-key", publicFile]);
    expect(verified.status).toBe(0);
    expect(verified.stdout).toBe(`ok: ${signed.stdout}`);
    const tampered = join(SCRATCH, "tampered-bundle.json");
    const bundleDoc = JSON.parse(readFileSync(BUNDLE, "utf8")) as { roots: string[] };
    bundleDoc.roots = ["Codec::Line@default", ...bundleDoc.roots];
    writeFileSync(tampered, JSON.stringify(bundleDoc));
    const refused = cli(["verify", "signature", "bundle", tampered, "--signature", signatureFile, "--public-key", publicFile]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("checksum_mismatch");
    expect(cli(["sign", "bundle", BUNDLE]).status).toBe(2);
    expect(cli(["verify", "signature", "bundle", BUNDLE]).status).toBe(2);
  });

  it("writes validation receipts, pins them and flags mismatched input", () => {
    const receiptFile = join(SCRATCH, "bundle.receipt.json");
    const made = cli(["receipt", "bundle", BUNDLE, "--format", "json", "--out", receiptFile]);
    expect(made.status).toBe(0);
    expect(made.stdout).toMatch(/^sha256:[0-9a-f]{64}\n$/);
    const receipt = JSON.parse(readFileSync(receiptFile, "utf8")) as Record<string, unknown>;
    expect(receipt).toMatchObject({ format: "lutaml-validation-receipt-v1", kind: "bundle", result: { valid: true } });
    const verified = cli(["verify", "receipt", receiptFile, "--input", BUNDLE, "--expected-lml-checksum", receipt["lml_checksum"] as string]);
    expect(verified.status).toBe(0);
    expect(verified.stdout).toBe(`ok: ${made.stdout}`);
    const wrongPin = cli(["verify", "receipt", receiptFile, "--expected-lml-checksum", `sha256:${"0".repeat(64)}`]);
    expect(wrongPin.status).toBe(1);
    expect(wrongPin.stderr).toContain("checksum_mismatch");
    const wrongInput = cli(["verify", "receipt", receiptFile, "--input", join(HERE, "bindings.json")]);
    expect(wrongInput.status).toBe(1);
    expect(wrongInput.stderr).toContain("checksum_mismatch");
    const invalidInput = join(SCRATCH, "invalid.json");
    writeFileSync(invalidInput, '{"lml":2}');
    const invalidReceipt = cli(["receipt", "document", invalidInput]);
    expect(invalidReceipt.status).toBe(0);
    expect(JSON.parse(invalidReceipt.stdout)).toMatchObject({ result: { valid: false, reason: "invalid_document" }, lml_checksum: null });
    expect(cli(["receipt", "widget", BUNDLE]).status).toBe(2);
    expect(cli(["verify", "receipt"]).status).toBe(2);
  });
});
