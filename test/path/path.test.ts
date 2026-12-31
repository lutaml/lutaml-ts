import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PathError, parsePath, pathStepLabel, resolvePath } from "../../src/path/index.js";

// Shared fixture copied byte-identical from lutaml/lutaml-rs
// tests/fixtures/graph/ruby_path_parity.json (the Ruby path parity table),
// pinned below by digest. Its `steps` labels are Rust PathStep spellings:
// attr:<name>, index:<n>, children, links, residue.
const FIXTURE = new URL("./fixtures/ruby_path_parity.json", import.meta.url);
const FIXTURE_SHA256 = "sha256:80bf27f7b779d1fe1a03afcaa81beb505c6ce5923fb6f0acdbab1eddda677628";
interface Fixture {
  readonly cases: readonly { readonly path: string; readonly steps: readonly string[] }[];
  readonly invalid: readonly string[];
}
const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

describe("graph path syntax (shared ruby_path_parity fixture)", () => {
  it("pins the fixture digest", () => {
    expect(sha256(readFileSync(FIXTURE))).toBe(FIXTURE_SHA256);
    expect(fixture.cases.length).toBe(13);
    expect(fixture.invalid.length).toBe(9);
  });

  it.each(fixture.cases.map((c) => [c.path, c] as const))("parses %s to the shared steps", (_path, c) => {
    expect(parsePath(c.path).steps.map(pathStepLabel)).toEqual(c.steps);
    expect(parsePath(c.path).isRoot).toBe(false);
  });

  it.each(fixture.invalid)("refuses %j with invalid_path", (path) => {
    let error: unknown;
    try {
      parsePath(path);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(PathError);
    expect((error as PathError).code).toBe("invalid_path");
    expect((error as PathError).path).toBe(path);
    expect((error as PathError).message.startsWith(`invalid path ${JSON.stringify(path)}: `)).toBe(true);
  });

  it("treats an empty string as the root path", () => {
    const root = parsePath("");
    expect(root.steps).toEqual([]);
    expect(root.isRoot).toBe(true);
  });

  it("parses structural selectors with an index in either position", () => {
    expect(parsePath("@children[0]").steps).toEqual([{ kind: "children" }, { kind: "index", index: 0 }]);
    expect(parsePath("@children.0").steps).toEqual([{ kind: "children" }, { kind: "index", index: 0 }]);
    expect(parsePath("\\@children[0]").steps).toEqual([
      { kind: "attribute", name: "@children" },
      { kind: "index", index: 0 },
    ]);
  });

  it("refuses duplicate brackets, escapes inside brackets and out-of-range indices", () => {
    for (const bad of ["a[0][1]", "a[0\\]", "a[99999999999999999999]", "a[0]b"]) {
      expect(() => parsePath(bad), bad).toThrow(PathError);
    }
  });
});

describe("read-only resolution over plain data", () => {
  const data = {
    address: { city: "Oslo" },
    tags: ["a", "b"],
    "a.b": "dotted",
    "0": "zero",
    "items[0]": { name: "escaped" },
    "@children": "literal",
    "constructor": "own",
  };

  it("reads attributes and indices through the shared path syntax", () => {
    expect(resolvePath(data, "address.city")).toBe("Oslo");
    expect(resolvePath(data, "tags[0]")).toBe("a");
    expect(resolvePath(data, "tags.1")).toBe("b");
    expect(resolvePath(data, "a\\.b")).toBe("dotted");
    expect(resolvePath(data, "\\0")).toBe("zero");
    expect(resolvePath(data, "items\\[0\\].name")).toBe("escaped");
    expect(resolvePath(data, "\\@children")).toBe("literal");
    expect(resolvePath(data, "constructor")).toBe("own");
    expect(resolvePath(data, "")).toBe(data);
    expect(resolvePath({ a: { b: { c: 3 } } }, parsePath("a.b.c"))).toBe(3);
  });

  it("refuses missing attributes and prototype members", () => {
    const code = (run: () => unknown): string | undefined => {
      try {
        run();
      } catch (error) {
        return error instanceof PathError ? error.code : "other";
      }
      return undefined;
    };
    expect(code(() => resolvePath(data, "missing"))).toBe("unknown_attribute");
    expect(code(() => resolvePath({}, "toString"))).toBe("unknown_attribute");
    expect(code(() => resolvePath({}, "__proto__"))).toBe("unknown_attribute");
  });

  it("refuses mistyped steps by name", () => {
    const code = (run: () => unknown): string | undefined => {
      try {
        run();
      } catch (error) {
        return error instanceof PathError ? error.code : "other";
      }
      return undefined;
    };
    expect(code(() => resolvePath(data, "address[0]"))).toBe("not_a_collection");
    expect(code(() => resolvePath(data, "tags[2]"))).toBe("index_out_of_bounds");
    expect(code(() => resolvePath(data, "tags.name"))).toBe("type_mismatch");
    expect(code(() => resolvePath(data, "address.city.deeper"))).toBe("type_mismatch");
  });

  it("parses structural selectors but refuses to resolve them without a live graph", () => {
    for (const path of ["@children", "@children[0]", "@links.1.name", "@residue"]) {
      let error: unknown;
      try {
        resolvePath({ children: [] }, path);
      } catch (caught) {
        error = caught;
      }
      expect(error, path).toBeInstanceOf(PathError);
      expect((error as PathError).code).toBe("unsupported_path");
      expect((error as PathError).message).toMatch(/live graph/);
    }
  });
});
