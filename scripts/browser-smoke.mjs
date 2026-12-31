#!/usr/bin/env node
// Browser bundle smoke: generates TypeScript models and JSON codecs for the
// Ruby JSON oracle bundle, bundles them for a browser with rolldown (no Node built-ins),
// executes the bundle in a vm context that has no process/Buffer/require, and
// checks the codec round trip. Run `npm run build` first (imports dist/).
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { generateModelsWith } from "../dist/index.js";
import { createKeyValueEmitter } from "../dist/codecs/index.js";
import { loadBundle } from "../dist/lml/index.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (!existsSync(join(repo, "dist/index.js"))) {
  console.error("browser-smoke: dist/ is missing; run `npm run build` first");
  process.exit(1);
}

const oracle = JSON.parse(readFileSync(join(repo, "test/json/fixtures/oracle.json"), "utf8"));
const bundle = loadBundle(new TextEncoder().encode(JSON.stringify(oracle.bundle)), "json");
const recCase = oracle.cases.find((c) => c.id === "rec-nested");
const kennelCase = oracle.cases.find((c) => c.id === "kennel-poly-list");
if (recCase === undefined || kennelCase === undefined) throw new Error("browser-smoke: oracle cases missing");

const work = mkdtempSync(join(tmpdir(), "lutaml-browser-smoke-"));
try {
  const contractsModule = "./contracts-shim.js";
  const files = generateModelsWith(bundle, { types: {} }, [createKeyValueEmitter("json", { contractsModule })], { contractsModule });
  for (const [path, text] of files) {
    const target = join(work, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  copyFileSync(join(repo, "dist/contracts.js"), join(work, "contracts-shim.js"));
  writeFileSync(join(work, "package.json"), '{"type":"module"}\n');
  const entry = join(work, "browser-entry.ts");
  writeFileSync(
    entry,
    [
      'import { CODECS } from "./json/index.js";',
      'import { MODELS } from "./models.js";',
      'const rec = CODECS["OracleModels::Rec@default"];',
      'const kennel = CODECS["OracleModels::Kennel@default"];',
      `const recOut = rec.stringify(rec.parse(${JSON.stringify(recCase.input)}));`,
      `const kennelOut = kennel.stringify(kennel.parse(${JSON.stringify(kennelCase.input)}));`,
      "export const result = { rec: recOut, kennel: kennelOut, models: Object.keys(MODELS).sort() };",
      "",
    ].join("\n"),
  );
  const out = join(work, "bundle.js");
  execFileSync(
    join(repo, "node_modules/.bin/rolldown"),
    [entry, "--platform", "browser", "--format", "iife", "--name", "LutamlSmoke", "--minify", "-o", out],
    { cwd: work, stdio: "pipe" },
  );
  const code = readFileSync(out, "utf8");
  for (const [label, pattern] of [
    ["node builtin import", /["']node:/],
    ["require()", /\brequire\s*\(/],
    ["process global", /\bprocess\./],
    ["Buffer global", /\bBuffer\b/],
    ["eval", /\beval\s*\(/],
    ["new Function", /\bnew Function\b/],
  ]) {
    if (pattern.test(code)) throw new Error(`browser bundle contains ${label}`);
  }
  const sandbox = { TextEncoder, TextDecoder, console };
  vm.runInNewContext(`${code}\n;globalThis.__lutaml_smoke = LutamlSmoke.result;`, sandbox, { timeout: 5000 });
  const result = sandbox.__lutaml_smoke;
  if (result === undefined) throw new Error("browser bundle did not produce its result");
  if (result.rec !== recCase.expected_output) throw new Error(`unexpected browser codec output: ${result.rec}`);
  if (result.kennel !== kennelCase.expected_output) throw new Error(`unexpected browser polymorphic output: ${result.kennel}`);
  if (!result.models.includes("OracleModels::Rec@default") || !result.models.includes("OracleModels::Kennel@default")) {
    throw new Error("missing generated model class");
  }
  if (typeof sandbox.Buffer !== "undefined" || typeof sandbox.process !== "undefined") {
    throw new Error("sandbox unexpectedly exposes Node globals");
  }
  console.log(JSON.stringify({ smoke: "browser", format: "iife", bytes: code.length, models: result.models.length, rec: result.rec.length, kennel: result.kennel.length }));
} finally {
  rmSync(work, { recursive: true, force: true });
}
