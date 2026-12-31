#!/usr/bin/env node
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { LmlError } from "./contracts.js";
import type { Bindings, SchemaFormat } from "./contracts.js";
import { generateArtifacts, staleFiles } from "./artifacts/index.js";
import { exportJsonSchema, exportMcpTools, exportOdcsContract } from "./contract/index.js";
import type { ContractProfile } from "./contract/index.js";
import { bundleChecksum, loadBundle } from "./lml/index.js";
import type { KeyValueFormat } from "./codecs/index.js";
import { checkDocumentVersion } from "./version.js";
import { ioGuard, listArtifactFiles, unlistedEntries, verifyArtifacts, verifyBundleChecksum } from "./lml/verify.js";
import { signBundle, verifyBundleSignature } from "./lml/signature.js";
import { createValidationReceipt, verifyValidationReceipt } from "./lml/receipt.js";
import type { ValidationKind } from "./lml/receipt.js";

const USAGE = `usage: lutaml <command>

commands:
  version                     print supported contract versions
  check-version <file.json>   verify a document/bundle declares a supported version
  generate <bundle> --out <dir> [options]
                              write TypeScript models, codecs and manifest.json
      --format json|yaml      key-value codec family (repeatable; default json)
      --bindings <file.json>  trusted value-type bindings ({"types": {...}})
      --check                 write nothing; exit 1 if <dir> is missing, stale or holds extra files
  verify bundle <bundle> --expected-sha256 <sha256:...>
                              exit 1 (checksum_mismatch) unless the bundle's checksum equals the pin
  verify artifacts <dir> --expected-sha256 <sha256:...> [--bundle <bundle>]
                              check manifest digest, every listed file and that no file is extra or missing
  export json-schema|mcp|odcs <bundle> [options]
                              export a JSON Schema 2020-12, MCP tool or ODCS v3.2 contract
      --root <model@register> export this root (repeatable; default the bundle roots)
      --profile strict|permissive
      --out <file>            write the JSON document to a file; stdout prints its identity digest
  sign bundle <bundle> --key <private.pem> [--key-id <id>] [--out <signature.json>]
                              write a detached lutaml-detached-signature-v1 envelope
  verify signature bundle <bundle> --signature <signature.json> --public-key <public.pem>
                              exit 1 (checksum_mismatch) unless the canonical bundle signature verifies
  receipt document|bundle|manifest <input> [--format json|yaml] [--out <receipt.json>]
                              write a lutaml-validation-receipt-v1 for the loader result
  verify receipt <receipt.json> [--input <file>] [--expected-lml-checksum <sha256:...>]
                              check the receipt digest, pins and (with --input) that validation matches
`;

interface GenerateArgs {
  readonly bundle: string;
  readonly out: string;
  readonly formats: readonly KeyValueFormat[];
  readonly bindings: string | undefined;
  readonly check: boolean;
}

class UsageError extends Error {}

function parseGenerate(args: readonly string[]): GenerateArgs {
  let bundle: string | undefined;
  let out: string | undefined;
  let bindings: string | undefined;
  let check = false;
  const formats: KeyValueFormat[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    const value = (): string => {
      i += 1;
      const next = args[i];
      if (next === undefined) throw new UsageError(`${arg} needs a value`);
      return next;
    };
    if (arg === "--out") out = value();
    else if (arg === "--bindings") bindings = value();
    else if (arg === "--check") check = true;
    else if (arg === "--format") {
      const format = value();
      if (format !== "json" && format !== "yaml") throw new UsageError(`unknown format ${format}`);
      formats.push(format);
    } else if (arg.startsWith("--")) throw new UsageError(`unknown option ${arg}`);
    else if (bundle === undefined) bundle = arg;
    else throw new UsageError(`unexpected argument ${arg}`);
  }
  if (bundle === undefined) throw new UsageError("missing <bundle>");
  if (out === undefined) throw new UsageError("missing --out");
  return { bundle, out, formats: formats.length === 0 ? ["json"] : formats, bindings, check };
}

function schemaFormat(path: string): SchemaFormat {
  return /\.ya?ml$/i.test(path) ? "yaml" : "json";
}

type ExportFormat = "json-schema" | "mcp" | "odcs";

interface ExportArgs {
  readonly format: ExportFormat;
  readonly bundle: string;
  readonly roots: readonly string[];
  readonly profile: ContractProfile;
  readonly out: string | undefined;
  readonly title: string | undefined;
}

function parseExport(args: readonly string[]): ExportArgs {
  const [format, bundle, ...rest] = args;
  if (format !== "json-schema" && format !== "mcp" && format !== "odcs") {
    throw new UsageError("export needs a format: json-schema, mcp or odcs");
  }
  if (bundle === undefined) throw new UsageError("missing <bundle>");
  const roots: string[] = [];
  let profile: ContractProfile = "strict";
  let out: string | undefined;
  let title: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] as string;
    const value = (): string => {
      i += 1;
      const next = rest[i];
      if (next === undefined) throw new UsageError(`${arg} needs a value`);
      return next;
    };
    if (arg === "--root") roots.push(value());
    else if (arg === "--profile") {
      const next = value();
      if (next !== "strict" && next !== "permissive") throw new UsageError(`unknown profile ${next}`);
      profile = next;
    } else if (arg === "--out") out = value();
    else if (arg === "--title") title = value();
    else throw new UsageError(`unexpected argument ${arg}`);
  }
  return { format, bundle, roots, profile, out, title };
}

function exportContract(args: readonly string[]): number {
  const parsed = parseExport(args);
  const bundle = loadBundle(readFileSync(parsed.bundle), schemaFormat(parsed.bundle));
  const options = {
    ...(parsed.roots.length > 0 ? { roots: parsed.roots } : {}),
    profile: parsed.profile,
    ...(parsed.title === undefined ? {} : { title: parsed.title }),
  };
  let document: unknown;
  let digest: string | undefined;
  if (parsed.format === "json-schema") {
    const schema = exportJsonSchema(bundle, options);
    document = schema;
    digest = (schema["x-lutaml-contract"] as { contract_digest?: string } | undefined)?.contract_digest;
  } else if (parsed.format === "mcp") {
    const tools = exportMcpTools(bundle, options);
    document = { tools };
    digest = tools[0]?._meta["lutaml/contract"].contract_digest;
  } else {
    const contract = exportOdcsContract(bundle, options);
    document = contract;
    const props = contract["customProperties"] as readonly { readonly property: string; readonly value: unknown }[] | undefined;
    const identity = props?.find((p) => p.property === "lutamlContractIdentity")?.value as { contract_digest?: string } | undefined;
    digest = identity?.contract_digest;
  }
  const text = `${JSON.stringify(document, null, 2)}\n`;
  if (parsed.out === undefined) process.stdout.write(text);
  else {
    writeFileSync(parsed.out, text, "utf8");
    process.stdout.write(`${digest ?? ""}\n`);
  }
  return 0;
}

/** Generated file content, undefined when absent; anything that is not a regular file reads as a mismatch, never opened. */
function readOptional(root: string, path: string): string | undefined {
  try {
    if (!lstatSync(join(root, path)).isFile()) return "\0not a regular file";
    return readFileSync(join(root, path), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return ioGuard(join(root, path), () => {
      throw error;
    });
  }
}

function inside(real: string, path: string): boolean {
  return path === real || path.startsWith(real + sep);
}

/** Creates the directories for `path` under `real`, refusing any symlink that leaves it. */
function safeTarget(real: string, path: string): string {
  const segments = path.split("/");
  const escape = (): never => {
    throw new Error(`refusing to write outside ${real}: ${path}`);
  };
  let current = real;
  segments.forEach((segment, index) => {
    if (segment === "" || segment === "." || segment === "..") escape();
    const next = join(current, segment);
    let stat = null;
    try {
      stat = lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const last = index === segments.length - 1;
    if (stat === null) {
      if (!last) mkdirSync(next);
      current = next;
    } else if (stat.isSymbolicLink()) {
      let resolved = "";
      try {
        resolved = realpathSync(next);
      } catch {
        escape(); // a dangling link cannot be proven to stay inside
      }
      if (!inside(real, resolved)) escape();
      current = resolved;
    } else {
      current = next;
    }
  });
  return current;
}

function generate(args: readonly string[]): number {
  const parsed = parseGenerate(args);
  const bindings: Bindings =
    parsed.bindings === undefined ? { types: {} } : (JSON.parse(readFileSync(parsed.bindings, "utf8")) as Bindings);
  const result = generateArtifacts({
    bundleBytes: readFileSync(parsed.bundle),
    bundleFormat: schemaFormat(parsed.bundle),
    bindings,
    formats: parsed.formats,
  });
  const root = resolve(parsed.out);
  if (parsed.check) {
    const report = staleFiles(result.files, (path) => readOptional(root, path));
    const extra = existsSync(root) ? unlistedEntries(listArtifactFiles(root), (p) => result.files.has(p)) : [];
    if (report.missing.length === 0 && report.changed.length === 0 && extra.length === 0) {
      process.stdout.write(`up to date: ${result.manifestSha256}\n`);
      return 0;
    }
    for (const path of report.missing) process.stderr.write(`missing: ${path}\n`);
    for (const path of report.changed) process.stderr.write(`stale: ${path}\n`);
    for (const path of extra) process.stderr.write(`extra: ${path}\n`);
    return 1;
  }
  mkdirSync(root, { recursive: true });
  const real = realpathSync(root);
  // Resolve every target through the real filesystem before writing anything:
  // a symlinked directory or file inside --out must not carry a write outside it.
  const targets = [...result.files].map(([path, text]) => ({ target: safeTarget(real, path), text }));
  for (const { target, text } of targets) writeFileSync(target, text, "utf8");
  process.stdout.write(`${result.manifestSha256}\n`);
  return 0;
}

function verify(args: readonly string[]): number {
  const [what, subject, ...rest] = args;
  if (what === "signature") return verifySignatureCommand(args.slice(1));
  if (what === "receipt") return verifyReceiptCommand(args.slice(1));
  if ((what !== "bundle" && what !== "artifacts") || subject === undefined) throw new UsageError("verify bundle|artifacts <path> --expected-sha256 <digest>");
  let expected: string | undefined;
  let bundle: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] as string;
    const next = rest[i + 1];
    if (arg === "--expected-sha256" && next !== undefined) expected = next;
    else if (arg === "--bundle" && what === "artifacts" && next !== undefined) bundle = next;
    else throw new UsageError(`unexpected argument ${arg}`);
    i += 1;
  }
  if (expected === undefined) throw new UsageError("missing --expected-sha256");
  if (what === "bundle") {
    verifyBundleChecksum(readFileSync(subject), schemaFormat(subject), expected);
    process.stdout.write(`ok: ${expected}\n`);
    return 0;
  }
  const lmlChecksum = bundle === undefined ? undefined : verifyBundleSelf(bundle);
  verifyArtifacts({ root: subject, expectedSha256: expected, ...(lmlChecksum === undefined ? {} : { lmlChecksum }) });
  process.stdout.write(`ok: ${expected}\n`);
  return 0;
}

function verifyBundleSelf(path: string): string {
  return bundleChecksum(loadBundle(readFileSync(path), schemaFormat(path)));
}

function optionValue(args: readonly string[], name: string): { readonly value: string; readonly rest: readonly string[] } | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined) throw new UsageError(`${name} needs a value`);
  return { value, rest: [...args.slice(0, index), ...args.slice(index + 2)] };
}

function signCommand(args: readonly string[]): number {
  if (args[0] !== "bundle") throw new UsageError("sign needs the subject: bundle");
  let bundlePath: string | undefined;
  let key: string | undefined;
  let keyId: string | undefined;
  let out: string | undefined;
  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i] as string;
    const value = (): string => {
      i += 1;
      const next = args[i];
      if (next === undefined) throw new UsageError(`${arg} needs a value`);
      return next;
    };
    if (arg === "--key") key = value();
    else if (arg === "--key-id") keyId = value();
    else if (arg === "--out") out = value();
    else if (arg.startsWith("--")) throw new UsageError(`unknown option ${arg}`);
    else if (bundlePath === undefined) bundlePath = arg;
    else throw new UsageError(`unexpected argument ${arg}`);
  }
  if (bundlePath === undefined) throw new UsageError("missing <bundle>");
  if (key === undefined) throw new UsageError("missing --key");
  const bundle = loadBundle(readFileSync(bundlePath), schemaFormat(bundlePath));
  const envelope = signBundle(bundle, readFileSync(key, "utf8"), keyId === undefined ? {} : { keyId });
  const text = `${JSON.stringify(envelope, null, 2)}\n`;
  if (out === undefined) process.stdout.write(text);
  else {
    writeFileSync(out, text, "utf8");
    process.stdout.write(`${envelope.payload_sha256}\n`);
  }
  return 0;
}

function verifySignatureCommand(args: readonly string[]): number {
  if (args[0] !== "bundle") throw new UsageError("verify signature needs the subject: bundle");
  const subject = args[1];
  if (subject === undefined) throw new UsageError("missing <bundle>");
  let rest = args.slice(2);
  const signature = optionValue(rest, "--signature");
  if (signature === undefined) throw new UsageError("missing --signature");
  rest = [...signature.rest];
  const publicKey = optionValue(rest, "--public-key");
  if (publicKey === undefined) throw new UsageError("missing --public-key");
  rest = [...publicKey.rest];
  if (rest.length > 0) throw new UsageError(`unexpected argument ${rest[0]}`);
  const bundle = loadBundle(readFileSync(subject), schemaFormat(subject));
  const envelope = readFileSync(signature.value, "utf8");
  const key = readFileSync(publicKey.value, "utf8");
  const digest = verifyBundleSignature(bundle, envelope, key);
  process.stdout.write(`ok: ${digest}\n`);
  return 0;
}

function receiptCommand(args: readonly string[]): number {
  const [kind, input, ...rest] = args;
  if (kind !== "document" && kind !== "bundle" && kind !== "manifest") throw new UsageError("receipt needs document, bundle or manifest");
  if (input === undefined) throw new UsageError("missing <input>");
  let format: SchemaFormat = schemaFormat(input);
  let options = rest;
  const formatOption = optionValue(options, "--format");
  if (formatOption !== undefined) {
    if (formatOption.value !== "json" && formatOption.value !== "yaml") throw new UsageError(`unknown format ${formatOption.value}`);
    format = formatOption.value;
    options = [...formatOption.rest];
  }
  const out = optionValue(options, "--out");
  if (out !== undefined) options = [...out.rest];
  if (options.length > 0) throw new UsageError(`unexpected argument ${options[0]}`);
  const receipt = createValidationReceipt({ input: readFileSync(input), format, kind: kind as ValidationKind });
  const text = `${JSON.stringify(receipt, null, 2)}\n`;
  if (out === undefined) process.stdout.write(text);
  else {
    writeFileSync(out.value, text, "utf8");
    process.stdout.write(`${receipt.receipt_digest}\n`);
  }
  return 0;
}

function verifyReceiptCommand(args: readonly string[]): number {
  const receiptPath = args[0];
  if (receiptPath === undefined) throw new UsageError("missing <receipt>");
  let options = args.slice(1);
  const input = optionValue(options, "--input");
  if (input !== undefined) options = [...input.rest];
  const expected = optionValue(options, "--expected-lml-checksum");
  if (expected !== undefined) options = [...expected.rest];
  if (options.length > 0) throw new UsageError(`unexpected argument ${options[0]}`);
  const receipt = verifyValidationReceipt(readFileSync(receiptPath, "utf8"), {
    ...(input === undefined ? {} : { input: readFileSync(input.value) }),
    ...(expected === undefined ? {} : { expectedLmlChecksum: expected.value }),
  });
  process.stdout.write(`ok: ${receipt.receipt_digest}\n`);
  return 0;
}

export function run(argv: readonly string[]): number {
  const [command, file] = argv;
  try {
    switch (command) {
      case "version":
        process.stdout.write("lml document: 2\nlml bundle: 1\nmanifest: 1\n");
        return 0;
      case "check-version": {
        if (file === undefined) {
          process.stderr.write(USAGE);
          return 2;
        }
        const kind = checkDocumentVersion(JSON.parse(readFileSync(file, "utf8")));
        process.stdout.write(`ok: ${kind}\n`);
        return 0;
      }
      case "generate":
        return generate(argv.slice(1));
      case "verify":
        return verify(argv.slice(1));
      case "export":
        return exportContract(argv.slice(1));
      case "sign":
        return signCommand(argv.slice(1));
      case "receipt":
        return receiptCommand(argv.slice(1));
      default:
        process.stderr.write(USAGE);
        return 2;
    }
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n${USAGE}`);
      return 2;
    }
    if (error instanceof LmlError) {
      const info = error.info;
      process.stderr.write(`${error.message}${info.location ? ` at ${info.location}` : ""}\n`);
      return 1;
    }
    process.stderr.write(`error: ${(error as Error).message}\n`);
    return 1;
  }
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exitCode = run(process.argv.slice(2));
}
