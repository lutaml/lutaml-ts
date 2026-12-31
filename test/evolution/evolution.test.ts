import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EvolutionError,
  applyEvolution,
  wireDrop,
  wireMerge,
  wireMove,
  wireRename,
} from "../../src/evolution/index.js";
import type { EvolutionStep } from "../../src/evolution/index.js";

interface VectorCase {
  readonly id: string;
  readonly document: unknown;
  readonly steps: readonly EvolutionStep[];
  readonly expected?: unknown;
  readonly error_code?: string;
}
const vectors = JSON.parse(readFileSync(new URL("./fixtures/evolution_vectors.json", import.meta.url), "utf8")) as {
  readonly cases: readonly VectorCase[];
};

// Expectations follow Ruby `Lutaml::Model::EvolutionSteps`
// (lutaml lib/lutaml/model/evolution_steps.rb) and spec/lutaml/model/evolution_spec.rb.
describe("wire evolution steps (Ruby EvolutionSteps parity)", () => {
  it.each(vectors.cases.map((c) => [c.id, c] as const))("vector %s", (_id, c) => {
    if (c.error_code !== undefined) {
      try {
        applyEvolution(c.document, c.steps);
      } catch (error) {
        expect(error).toBeInstanceOf(EvolutionError);
        expect((error as EvolutionError).code).toBe(c.error_code);
        return;
      }
      throw new Error(`${c.id}: expected ${c.error_code}`);
    }
    const before = JSON.stringify(c.document);
    expect(applyEvolution(c.document, c.steps)).toEqual(c.expected);
    expect(JSON.stringify(c.document)).toBe(before);
  });

  it("renames a key and lets the current name win when both appear", () => {
    expect(applyEvolution({ author: "Ruth", name: "n" }, [wireRename("author", "creator")])).toEqual({
      name: "n",
      creator: "Ruth",
    });
    // Ruby: hash[to] = hash.delete(from_key) unless hash.key?(to) leaves both untouched when the target exists.
    expect(applyEvolution({ author: "old", creator: "new" }, [wireRename("author", "creator")])).toEqual({
      author: "old",
      creator: "new",
    });
    expect(applyEvolution({ name: "n" }, [wireRename("author", "creator")])).toEqual({ name: "n" });
  });

  it("moves a key into a nested dot path or array path, creating intermediate objects", () => {
    expect(applyEvolution({ creator: "Ruth", name: "n" }, [wireMove("creator", "meta.creator")])).toEqual({
      name: "n",
      meta: { creator: "Ruth" },
    });
    expect(applyEvolution({ creator: "Ruth" }, [wireMove("creator", ["a", "b", "c"])])).toEqual({
      a: { b: { c: "Ruth" } },
    });
    expect(applyEvolution({ creator: "Ruth", meta: { kept: true } }, [wireMove("creator", "meta.creator")])).toEqual({
      meta: { kept: true, creator: "Ruth" },
    });
    // Ruby: value = hash.delete(from_key); next hash if value.nil? — nil removes the source only.
    expect(applyEvolution({ creator: null, other: 1 }, [wireMove("creator", "meta.creator")])).toEqual({ other: 1 });
    expect(applyEvolution({ other: 1 }, [wireMove("creator", "meta.creator")])).toEqual({ other: 1 });
    // `||=` replaces nil/false intermediates; other values cannot hold a child key.
    expect(applyEvolution({ creator: "Ruth", meta: null }, [wireMove("creator", "meta.creator")])).toEqual({
      meta: { creator: "Ruth" },
    });
    expect(() => applyEvolution({ creator: "Ruth", meta: "text" }, [wireMove("creator", "meta.creator")])).toThrow(
      EvolutionError,
    );
    try {
      applyEvolution({ creator: "Ruth", meta: "text" }, [wireMove("creator", "meta.creator")]);
    } catch (error) {
      expect((error as EvolutionError).code).toBe("non_object_target");
    }
  });

  it("merges former keys with a function, in declared order", () => {
    const record = {
      author: "Ruth",
      first_name: "Ada",
      last_name: "L",
      name: "n",
    };
    const evolved = applyEvolution(record, [
      wireMerge(["first_name", "last_name"], "full_name", (...parts) => parts.filter(Boolean).join(" ")),
    ]);
    expect(evolved).toEqual({ author: "Ruth", name: "n", full_name: "Ada L" });
    // Missing keys arrive as undefined, as Ruby's deleted lookup arrives as nil.
    expect(applyEvolution({ a: "x" }, [wireMerge(["a", "b"], "ab", (a, b) => `${String(a)}/${String(b)}`)])).toEqual({
      ab: "x/undefined",
    });
  });

  it("merges plain objects shallowly when no function is given; declared order wins", () => {
    expect(
      applyEvolution({ a: { x: 1, y: 2 }, b: { y: 3, z: 4 }, keep: true }, [wireMerge(["a", "b"], "merged")]),
    ).toEqual({ keep: true, merged: { x: 1, y: 3, z: 4 } });
    expect(applyEvolution({ a: { x: 1 } }, [wireMerge(["a"], "merged")])).toEqual({ merged: { x: 1 } });
    expect(applyEvolution({ a: { x: 1 } }, [wireMerge([], "merged")])).toEqual({ a: { x: 1 }, merged: null });
    // Ruby reduces with merge only when every source value is a Hash.
    expect(() => applyEvolution({ a: "x", b: { y: 2 } }, [wireMerge(["a", "b"], "merged")])).toThrow(
      /wire_merge requires with: when the merged values are not all hashes/,
    );
    try {
      applyEvolution({ a: 1, b: 2 }, [wireMerge(["a", "b"], "merged")]);
    } catch (error) {
      expect(error).toBeInstanceOf(EvolutionError);
      expect((error as EvolutionError).code).toBe("merge_requires_function");
    }
  });

  it("drops the named keys", () => {
    expect(
      applyEvolution({ first_name: "Ada", last_name: "L", deprecated_field: "gone", keep: "yes" }, [
        wireDrop("first_name", "last_name", "deprecated_field"),
      ]),
    ).toEqual({ keep: "yes" });
  });

  it("applies a Ruby-spec v1 -> v2 sequence in declaration order", () => {
    const source = {
      author: "Ruth",
      first_name: "Ada",
      last_name: "L",
      tag: "core",
      deprecated_field: "gone",
    };
    const steps = [
      wireRename("author", "creator"),
      wireRename("tag", "tags"),
      wireMerge(["first_name", "last_name"], "full_name", (...parts) => parts.filter(Boolean).join(" ")),
      wireDrop("first_name", "last_name", "deprecated_field"),
    ];
    expect(applyEvolution(source, steps)).toEqual({
      creator: "Ruth",
      tags: "core",
      full_name: "Ada L",
    });
    // The caller's source hash is untouched (Ruby: "does not mutate the caller's source hash").
    expect(source).toEqual({
      author: "Ruth",
      first_name: "Ada",
      last_name: "L",
      tag: "core",
      deprecated_field: "gone",
    });
  });

  it("deep-copies nested data so later steps cannot mutate the caller's nested objects", () => {
    const source = { meta: { kept: [1, 2] }, old: "x" };
    const evolved = applyEvolution(source, [wireMove("old", "meta.added"), wireDrop("unused")]);
    expect(evolved).toEqual({ meta: { kept: [1, 2], added: "x" } });
    expect(source).toEqual({ meta: { kept: [1, 2] }, old: "x" });
    expect(evolved["meta"]).not.toBe(source.meta);
  });

  it("keeps steps as declarative data when no merge function is used", () => {
    const steps = [wireRename("a", "b"), wireMove("c", "d.e"), wireMerge(["x", "y"], "xy"), wireDrop("z")];
    expect(JSON.parse(JSON.stringify(steps))).toEqual(steps);
  });

  it("refuses a non-object document and an unknown step", () => {
    expect(() => applyEvolution([], [])).toThrow(/plain object document/);
    expect(() => applyEvolution({}, [{ op: "bogus" } as never])).toThrow(EvolutionError);
  });
});
