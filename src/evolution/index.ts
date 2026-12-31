/**
 * Wire-level model evolution steps, mirroring Ruby
 * `Lutaml::Model::EvolutionSteps` (lutaml `lib/lutaml/model/evolution_steps.rb`,
 * `evolution from:` DSL, #265).
 *
 * Ruby declares evolution as closures around a model class; the steps are
 * host code and never travel in an LML bundle. This module gives the same
 * four declarative operations as plain data so generated TypeScript codecs can
 * migrate an older wire record before decoding it:
 *
 *   const record = applyEvolution(raw, [
 *     wireRename("author", "creator"),
 *     wireMerge(["first_name", "last_name"], "full_name", (...parts) => parts.filter(Boolean).join(" ")),
 *     wireDrop("first_name", "last_name"),
 *   ]);
 *
 * Like Ruby, steps run in declaration order against a deep copy of the source
 * document; the caller's object is never mutated. A step raises on a target
 * that cannot hold the moved value rather than dropping data.
 */

/** One wire-level evolution step. Without a custom merge function a step is plain JSON data. */
export type EvolutionStep =
  | { readonly op: "rename"; readonly from: string; readonly to: string }
  | { readonly op: "move"; readonly from: string; readonly to: readonly string[] }
  | {
      readonly op: "merge";
      readonly from: readonly string[];
      readonly to: string;
      readonly merge?: (...values: readonly unknown[]) => unknown;
    }
  | { readonly op: "drop"; readonly keys: readonly string[] };

export type EvolutionErrorCode = "non_object_target" | "merge_requires_function" | "invalid_step";

/** A wire evolution step could not be applied. */
export class EvolutionError extends Error {
  readonly code: EvolutionErrorCode;
  constructor(code: EvolutionErrorCode, message: string) {
    super(message);
    this.name = "EvolutionError";
    this.code = code;
  }
}

/** Accept a document written with a former wire name for the current attribute. The current name wins when both appear. */
export function wireRename(from: string, to: string): EvolutionStep {
  return { op: "rename", from, to };
}

/** Relocate a former top-level key into a nested position, given as a dot path or array of segments. */
export function wireMove(from: string, to: string | readonly string[]): EvolutionStep {
  return { op: "move", from, to: typeof to === "string" ? to.split(".") : [...to] };
}

/**
 * Combine former keys into one. With `merge`, it receives the source values in
 * declared order; without it, all source values must be plain objects and are
 * merged shallowly in declared order.
 */
export function wireMerge(
  from: readonly string[],
  to: string,
  merge?: (...values: readonly unknown[]) => unknown,
): EvolutionStep {
  return merge === undefined ? { op: "merge", from: [...from], to } : { op: "merge", from: [...from], to, merge };
}

/** Retire former keys explicitly. */
export function wireDrop(...keys: string[]): EvolutionStep {
  return { op: "drop", keys: [...keys] };
}

type WireRecord = Record<string, unknown>;

function isRecord(value: unknown): value is WireRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setOwn(target: WireRecord, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Deep copy of JSON-like data (plain objects and arrays); other values are kept by reference as Ruby's wire hash holds them. */
function copyValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyValue);
  if (isRecord(value)) {
    const out: WireRecord = {};
    for (const key of Object.keys(value)) setOwn(out, key, copyValue(value[key]));
    return out;
  }
  return value;
}

function cloneDocument(document: unknown): WireRecord {
  if (!isRecord(document)) {
    throw new EvolutionError("invalid_step", "wire evolution needs a plain object document");
  }
  return copyValue(document) as WireRecord;
}

function rename(target: WireRecord, from: string, to: string): void {
  if (!Object.hasOwn(target, from)) return;
  // Ruby: hash[to] = hash.delete(from_key) unless hash.key?(to). The current
  // name wins: when the destination exists the step leaves both keys untouched.
  if (Object.hasOwn(target, to)) return;
  const value = target[from];
  delete target[from];
  setOwn(target, to, value);
}

function move(target: WireRecord, from: string, path: readonly string[]): void {
  if (path.length === 0) throw new EvolutionError("invalid_step", "wire_move needs a non-empty destination path");
  if (!Object.hasOwn(target, from)) return;
  const value = target[from];
  delete target[from];
  if (value === null || value === undefined) return;
  let node = target;
  for (const segment of path.slice(0, -1)) {
    const existing = Object.hasOwn(node, segment) ? node[segment] : undefined;
    if (existing === null || existing === undefined || existing === false) {
      const created: WireRecord = {};
      setOwn(node, segment, created);
      node = created;
      continue;
    }
    if (!isRecord(existing)) {
      throw new EvolutionError(
        "non_object_target",
        `wire_move cannot relocate ${JSON.stringify(from)} through non-object segment ${JSON.stringify(segment)}`,
      );
    }
    node = existing;
  }
  setOwn(node, path[path.length - 1] as string, value);
}

function merge(
  target: WireRecord,
  keys: readonly string[],
  to: string,
  withFn: Extract<EvolutionStep, { readonly op: "merge" }>,
): void {
  const values = keys.map((key) => {
    const present = Object.hasOwn(target, key);
    const value = present ? target[key] : undefined;
    delete target[key];
    return value;
  });
  if (withFn.merge !== undefined) {
    setOwn(target, to, withFn.merge(...values));
    return;
  }
  if (!values.every(isRecord)) {
    throw new EvolutionError(
      "merge_requires_function",
      "wire_merge requires with: when the merged values are not all hashes",
    );
  }
  let merged: WireRecord | null = null;
  for (const value of values as WireRecord[]) {
    if (merged === null) {
      merged = copyValue(value) as WireRecord;
    } else {
      for (const key of Object.keys(value)) setOwn(merged, key, copyValue(value[key]));
    }
  }
  setOwn(target, to, merged);
}

function drop(target: WireRecord, keys: readonly string[]): void {
  for (const key of keys) delete target[key];
}

/**
 * Applies evolution steps in declaration order to a deep copy of `document`
 * and returns the evolved record. The input is never mutated.
 */
export function applyEvolution(document: unknown, steps: readonly EvolutionStep[]): WireRecord {
  const target = cloneDocument(document);
  for (const step of steps) {
    switch (step.op) {
      case "rename":
        rename(target, step.from, step.to);
        break;
      case "move":
        move(target, step.from, step.to);
        break;
      case "merge":
        merge(target, step.from, step.to, step);
        break;
      case "drop":
        drop(target, step.keys);
        break;
      default:
        throw new EvolutionError("invalid_step", `unknown evolution step ${JSON.stringify((step as { op?: unknown }).op)}`);
    }
  }
  return target;
}
