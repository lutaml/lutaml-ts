/**
 * LutaML graph path syntax and read-only resolution over plain data.
 *
 * The parser mirrors lutaml-rs `src/graph/path.rs` (`GraphPath::parse`), whose
 * behaviour is pinned by the shared `ruby_path_parity.json` fixture:
 *
 * - segments are separated by `.`;
 * - `items[0]` and `items.0` both select collection index 0;
 * - `\` escapes the next character, making the whole segment a literal
 *   attribute name (`a\.b`, `\0`, `items\[0\]`, `\@children`);
 * - unescaped `@children`, `@links` and `@residue` are structural selectors of
 *   a live graph node.
 *
 * `resolvePath` evaluates attribute and index steps against plain JSON-like
 * data (including generated model instances, whose declared members are own
 * properties). Structural selectors parse and are refused by name on plain
 * data: they address a live graph node of the Ruby/Rust graph kernel, which
 * this package does not implement.
 */

export type PathStep =
  | { readonly kind: "attribute"; readonly name: string }
  | { readonly kind: "index"; readonly index: number }
  | { readonly kind: "children" }
  | { readonly kind: "links" }
  | { readonly kind: "residue" };

export interface GraphPath {
  readonly raw: string;
  readonly steps: readonly PathStep[];
  readonly isRoot: boolean;
}

export type PathErrorCode =
  | "invalid_path"
  | "unknown_attribute"
  | "type_mismatch"
  | "not_a_collection"
  | "index_out_of_bounds"
  | "unsupported_path";

/** A path could not be parsed or resolved. `code` mirrors the graph kernel's error vocabulary. */
export class PathError extends Error {
  readonly code: PathErrorCode;
  readonly path: string;
  constructor(code: PathErrorCode, path: string, message: string) {
    super(message);
    this.name = "PathError";
    this.code = code;
    this.path = path;
  }
}

function invalidPath(raw: string, detail: string): PathError {
  return new PathError("invalid_path", raw, `invalid path ${JSON.stringify(raw)}: ${detail}`);
}

function parseIndex(raw: string, digits: string): number {
  const value = Number(digits);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw invalidPath(raw, "collection index out of range");
  }
  return value;
}

/** Parses one graph path expression; an empty string is the root path. */
export function parsePath(raw: string): GraphPath {
  if (typeof raw !== "string") throw invalidPath(String(raw), "path must be a string");
  if (raw === "") return { raw, steps: [], isRoot: true };
  const chars = Array.from(raw);
  const steps: PathStep[] = [];
  let i = 0;
  while (i < chars.length) {
    if (chars[i] === ".") throw invalidPath(raw, "empty path segment");
    let name = "";
    let escaped = false;
    let leadingEscaped = false;
    let index: number | null = null;
    let sawBracket = false;
    while (i < chars.length) {
      const ch = chars[i] as string;
      if (ch === "\\") {
        if (sawBracket) throw invalidPath(raw, "escape after collection index");
        i += 1;
        if (i >= chars.length) throw invalidPath(raw, "trailing escape");
        if (name === "") leadingEscaped = true;
        name += chars[i] as string;
        escaped = true;
        i += 1;
      } else if (ch === ".") {
        i += 1;
        if (i === chars.length) throw invalidPath(raw, "trailing separator");
        break;
      } else if (ch === "[") {
        if (sawBracket) throw invalidPath(raw, "duplicate collection index");
        i += 1;
        const start = i;
        while (i < chars.length && /^[0-9]$/.test(chars[i] as string)) i += 1;
        if (i === start) throw invalidPath(raw, "collection index requires digits");
        if (i >= chars.length || chars[i] !== "]") throw invalidPath(raw, "unterminated collection index");
        index = parseIndex(raw, chars.slice(start, i).join(""));
        sawBracket = true;
        i += 1;
      } else if (ch === "]") {
        throw invalidPath(raw, "unexpected ']'");
      } else {
        if (sawBracket) throw invalidPath(raw, "unexpected character after collection index");
        name += ch;
        i += 1;
      }
    }
    if (name === "" && index === null) throw invalidPath(raw, "empty path segment");
    if (!leadingEscaped && name.startsWith("@")) {
      const structural: PathStep | undefined =
        name === "@children" ? { kind: "children" } : name === "@links" ? { kind: "links" } : name === "@residue" ? { kind: "residue" } : undefined;
      if (structural === undefined) throw invalidPath(raw, `unknown structural selector ${JSON.stringify(name)}`);
      steps.push(structural);
      if (index !== null) steps.push({ kind: "index", index });
    } else if (index !== null) {
      if (name !== "") steps.push({ kind: "attribute", name });
      steps.push({ kind: "index", index });
    } else if (!escaped && name !== "" && /^[0-9]+$/.test(name)) {
      steps.push({ kind: "index", index: parseIndex(raw, name) });
    } else {
      steps.push({ kind: "attribute", name });
    }
  }
  return { raw, steps, isRoot: false };
}

/** The parity fixture's step spelling: `attr:<name>`, `index:<n>`, `children`, `links`, `residue`. */
export function pathStepLabel(step: PathStep): string {
  switch (step.kind) {
    case "attribute":
      return `attr:${step.name}`;
    case "index":
      return `index:${step.index}`;
    case "children":
      return "children";
    case "links":
      return "links";
    case "residue":
      return "residue";
  }
}

function isObjectLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Resolves a path against plain data. Attribute steps read an own property
 * (never a prototype member); index steps read an array element. Missing or
 * mistyped steps raise PathError.
 */
export function resolvePath(root: unknown, path: string | GraphPath): unknown {
  const parsed = typeof path === "string" ? parsePath(path) : path;
  let current: unknown = root;
  for (const step of parsed.steps) {
    switch (step.kind) {
      case "attribute": {
        if (!isObjectLike(current) || Array.isArray(current)) {
          throw new PathError(
            "type_mismatch",
            parsed.raw,
            `path ${JSON.stringify(parsed.raw)}: attribute ${JSON.stringify(step.name)} needs an object`,
          );
        }
        if (!Object.hasOwn(current, step.name)) {
          throw new PathError(
            "unknown_attribute",
            parsed.raw,
            `path ${JSON.stringify(parsed.raw)}: object has no attribute ${JSON.stringify(step.name)}`,
          );
        }
        current = (current as Record<string, unknown>)[step.name];
        break;
      }
      case "index": {
        if (!Array.isArray(current)) {
          throw new PathError(
            "not_a_collection",
            parsed.raw,
            `path ${JSON.stringify(parsed.raw)}: index ${step.index} needs a collection`,
          );
        }
        if (step.index >= current.length) {
          throw new PathError(
            "index_out_of_bounds",
            parsed.raw,
            `path ${JSON.stringify(parsed.raw)}: index ${step.index} is out of bounds for length ${current.length}`,
          );
        }
        current = current[step.index];
        break;
      }
      default:
        throw new PathError(
          "unsupported_path",
          parsed.raw,
          `path ${JSON.stringify(parsed.raw)}: @${step.kind} addresses a live graph node; plain data has no structural ${step.kind} (the live graph kernel is not provided by lutaml-ts)`,
        );
    }
  }
  return current;
}
