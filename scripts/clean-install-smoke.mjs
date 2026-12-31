#!/usr/bin/env node
// Clean-install smoke: packs the package (running prepack/build), installs the
// tarball into an empty consumer directory, imports the public entry points,
// runs generated output and exercises the CLI. Exit 0 only when every check
// passes. Supports --tarball <path> to test an existing tarball and --keep to
// retain the temporary directories.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
let suppliedTarball;
let keep = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--tarball") {
    suppliedTarball = args[i + 1];
    if (suppliedTarball === undefined) {
      console.error("clean-install-smoke: --tarball needs a path");
      process.exit(2);
    }
    i += 1;
  } else if (args[i] === "--keep") {
    keep = true;
  } else {
    console.error(`clean-install-smoke: unknown argument ${args[i]}`);
    process.exit(2);
  }
}

function run(command, commandArgs, options = {}) {
  return execFileSync(command, commandArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
}

const temps = [];
let tarballPath = suppliedTarball;
if (tarballPath === undefined) {
  const packDir = mkdtempSync(join(tmpdir(), "lutaml-pack-"));
  temps.push(packDir);
  const out = run("npm", ["pack", "--silent", "--pack-destination", packDir], { cwd: repo });
  const lines = out.trim().split(/\r?\n/);
  const filename = lines[lines.length - 1].trim();
  tarballPath = resolve(packDir, filename);
}
if (!existsSync(tarballPath)) {
  console.error(`clean-install-smoke: tarball not found: ${tarballPath}`);
  process.exit(1);
}

const expectedVersion = JSON.parse(readFileSync(join(repo, "package.json"), "utf8")).version;
const consumer = mkdtempSync(join(tmpdir(), "lutaml-clean-install-"));
temps.push(consumer);
try {
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "lutaml-clean-install-smoke", private: true, type: "module" }, null, 2) + "\n");
  run("npm", ["install", tarballPath, "--no-audit", "--no-fund", "--loglevel=error"], { cwd: consumer });

  const smoke = [
    'import { createRequire } from "node:module";',
    'import { writeFileSync } from "node:fs";',
    'import { bundleChecksum, contractIdentity, exportJsonSchema, generateModels, loadBundle, parseInteger, sha256Of, signPayload, verifyPayload } from "lutaml";',
    'import { formatDecimal, isDecimal, parseDecimal } from "lutaml/exact";',
    'import { generateKeyPairSync } from "node:crypto";',
    "const bundle = {",
    '  lml_bundle: 1,',
    '  roots: ["Smoke::Rec@default"],',
    "  models: {",
    '    "Smoke::Rec@default": {',
    '      lml: 2, model: "Smoke::Rec", register: "default",',
    '      attributes: [{ name: "label", type: { kind: "builtin", name: "string" }, required: true, collection: false, default: { present: false }, initialize_empty: false }],',
    '      mappings: { json: { rules: [{ key: ["label"], to: "label", render: { nil: "omit", empty: "omit", default: false } }] } },',
    "    },",
    "  },",
    "  value_types: {}, capabilities: [\"json\"],",
    "};",
    'const bytes = new TextEncoder().encode(JSON.stringify(bundle));',
    'writeFileSync("smoke-bundle.json", bytes);',
    'const loaded = loadBundle(bytes, "json");',
    "const checksum = bundleChecksum(loaded);",
    'if (!/^sha256:[0-9a-f]{64}$/.test(checksum)) throw new Error("bad bundle checksum");',
    "const schema = exportJsonSchema(loaded);",
    'if (schema.$schema !== "https://json-schema.org/draft/2020-12/schema") throw new Error("bad schema dialect");',
    'if (contractIdentity(loaded).bundle_checksum !== checksum) throw new Error("identity mismatch");',
    'const models = generateModels(loaded, { types: {} });',
    'if (!models.has("models.ts") || !models.has("runtime.ts")) throw new Error("missing generated models");',
    'const d = parseDecimal("1.50");',
    'if (!isDecimal(d) || formatDecimal(d) !== "1.50") throw new Error("exact decimal failed");',
    'if (parseInteger("9007199254740993") !== 9007199254740993n) throw new Error("exact integer failed");',
    'if (sha256Of("abc") !== "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") throw new Error("sha256 failed");',
    'const { publicKey, privateKey } = generateKeyPairSync("ed25519");',
    "const envelope = signPayload(bytes, privateKey);",
    "if (verifyPayload(bytes, envelope, publicKey) !== sha256Of(bytes)) throw new Error(\"signature failed\");",
    'const require = createRequire(import.meta.url);',
    'const version = require("lutaml/package.json").version;',
    'console.log(JSON.stringify({ smoke: "clean-install", version, checksum, generated: [...models.keys()].sort() }));',
  ].join("\n");
  writeFileSync(join(consumer, "smoke.mjs"), smoke);

  const out = run(process.execPath, ["smoke.mjs"], { cwd: consumer });
  const result = JSON.parse(out.trim().split(/\r?\n/).pop());
  if (result.version !== expectedVersion) {
    throw new Error(`installed package version ${result.version} does not match package.json ${expectedVersion}`);
  }
  if (result.smoke !== "clean-install") throw new Error("unexpected smoke output");

  const cli = join(consumer, "node_modules/.bin/lutaml");
  const version = run(cli, ["version"], { cwd: consumer });
  if (!version.includes("lml bundle: 1")) throw new Error(`unexpected CLI version output: ${version}`);
  const digest = run(cli, ["generate", "smoke-bundle.json", "--out", "generated"], { cwd: consumer });
  if (!/^sha256:[0-9a-f]{64}\n$/.test(digest)) throw new Error(`unexpected CLI generate output: ${digest}`);
  if (!existsSync(join(consumer, "generated/manifest.sha256"))) throw new Error("CLI generate did not write manifest.sha256");
  run(cli, ["check-version", "smoke-bundle.json"], { cwd: consumer });

  console.log(JSON.stringify({
    smoke: "clean-install",
    version: result.version,
    checksum: result.checksum,
    tarball: basename(tarballPath),
    cliDigest: digest.trim(),
    generated: result.generated.length,
  }));
} finally {
  if (!keep) {
    for (const dir of temps) rmSync(dir, { recursive: true, force: true });
  } else {
    console.error(`kept: ${temps.join(", ")}`);
  }
}
