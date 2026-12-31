#!/usr/bin/env node
// Verifies the npm lockfile and dependency pins before install or release.
// Node built-ins only. Exit 0 when consistent, 1 on any violation.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const lock = JSON.parse(readFileSync(join(repo, "package-lock.json"), "utf8"));

const problems = [];
const exactSemver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const pinnedGit = /^git\+https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git#[0-9a-f]{40}$/;
const digest = /^sha(?:256|512)-[A-Za-z0-9+/]+={0,2}$/;
const fullSha = /[0-9a-f]{40}/;

if (typeof lock.lockfileVersion !== "number" || lock.lockfileVersion < 2) {
  problems.push(`package-lock.json lockfileVersion must be >= 2 (found ${String(lock.lockfileVersion)})`);
}
if (lock.name !== pkg.name || lock.version !== pkg.version) {
  problems.push(`lock name/version ${String(lock.name)}@${String(lock.version)} does not match package.json ${pkg.name}@${pkg.version}`);
}
const root = lock.packages?.[""];
if (root === undefined) {
  problems.push('package-lock.json has no root packages[""] entry');
} else {
  if (root.name !== pkg.name || root.version !== pkg.version) {
    problems.push(`lock root ${String(root.name)}@${String(root.version)} does not match package.json ${pkg.name}@${pkg.version}`);
  }
  for (const section of ["dependencies", "devDependencies"]) {
    const declared = pkg[section] ?? {};
    const locked = root[section] ?? {};
    for (const [name, spec] of Object.entries(declared)) {
      if (locked[name] !== spec) {
        problems.push(`${section}.${name} is ${JSON.stringify(spec)} in package.json but ${JSON.stringify(locked[name])} in package-lock.json`);
      }
      const entry = lock.packages?.[`node_modules/${name}`];
      if (entry === undefined) {
        problems.push(`package-lock.json has no node_modules/${name} entry`);
        continue;
      }
      if (typeof spec === "string" && pinnedGit.test(spec)) {
        const commit = spec.slice(spec.indexOf("#") + 1);
        if (typeof entry.resolved !== "string" || !entry.resolved.includes(commit)) {
          problems.push(`${name}: git dependency resolved ${String(entry.resolved)} does not pin ${commit}`);
        }
        if (typeof entry.version !== "string" || entry.version === "") {
          problems.push(`${name}: git dependency has no installed version`);
        }
      } else if (typeof spec === "string" && exactSemver.test(spec)) {
        if (entry.version !== spec) {
          problems.push(`${name}: package.json pins ${spec} but lock has ${String(entry.version)}`);
        }
        if (typeof entry.integrity !== "string" || !digest.test(entry.integrity)) {
          problems.push(`${name}: lock entry has no valid integrity digest`);
        }
      }
    }
    for (const name of Object.keys(locked)) {
      if (!(name in declared)) problems.push(`package-lock.json root ${section}.${name} is not declared in package.json`);
    }
  }
}

const seen = new Map();
for (const [name, spec] of Object.entries(pkg.dependencies ?? {})) seen.set(`dependencies.${name}`, spec);
for (const [name, spec] of Object.entries(pkg.devDependencies ?? {})) seen.set(`devDependencies.${name}`, spec);
for (const [label, spec] of seen) {
  if (typeof spec !== "string") {
    problems.push(`${label} must be a string`);
    continue;
  }
  if (pinnedGit.test(spec)) continue;
  if (exactSemver.test(spec)) continue;
  problems.push(`${label} (${spec}) is not an exact version or a commit-pinned GitHub git dependency`);
}
for (const [name, spec] of Object.entries(pkg.overrides ?? {})) {
  if (typeof spec === "string" && !exactSemver.test(spec) && !pinnedGit.test(spec)) {
    problems.push(`overrides.${name} (${spec}) is not an exact version or commit pin`);
  }
}

let packages = 0;
for (const [path, entry] of Object.entries(lock.packages ?? {})) {
  if (path === "") continue;
  packages += 1;
  if (entry.link === true) {
    problems.push(`${path}: link dependencies are not allowed in the lockfile`);
    continue;
  }
  if (typeof entry.version !== "string" || entry.version === "") {
    problems.push(`${path}: missing locked version`);
  }
  if (typeof entry.resolved !== "string" || entry.resolved === "") {
    problems.push(`${path}: missing resolved location (npm ci needs a reproducible source)`);
  } else if (/^(?:file|link|workspace):/.test(entry.resolved)) {
    problems.push(`${path}: non-reproducible resolved source ${entry.resolved}`);
  } else if (/^git\+|^git:|\.git(?:#|$)/.test(entry.resolved) && !fullSha.test(entry.resolved)) {
    problems.push(`${path}: git source is not pinned to a 40-hex commit: ${entry.resolved}`);
  } else if (entry.resolved.startsWith("http://")) {
    problems.push(`${path}: insecure resolved source ${entry.resolved}`);
  }
  if (entry.resolved !== undefined && !/^git|\.git#/.test(entry.resolved) && entry.integrity === undefined) {
    problems.push(`${path}: missing integrity digest for ${entry.resolved}`);
  }
  if (entry.integrity !== undefined && (typeof entry.integrity !== "string" || !digest.test(entry.integrity))) {
    problems.push(`${path}: invalid integrity digest`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`lockfile: ${problem}`);
  process.exit(1);
}
const direct = Object.keys(pkg.dependencies ?? {}).length + Object.keys(pkg.devDependencies ?? {}).length;
console.log(JSON.stringify({ lockfile: "ok", lockfileVersion: lock.lockfileVersion, direct, packages }));
