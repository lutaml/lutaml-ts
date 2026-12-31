import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LmlError } from "../../src/contracts.js";
import { bundleChecksum, loadBundle, loadDocument } from "../../src/lml/index.js";

// Cross-runtime validation parity table. Provenance: the 325-row table from
// lutaml/lutaml-rs tests/fixtures/ruby-parity.json at 193e17f, where `ruby`
// was measured against lutaml's DocumentValidator and `ruby_checksum` is the
// Ruby canonical digest of every accepted row. The fixture is derived
// mechanically: each `doc` row is stored with its compact JSON text (which
// preserves float spellings such as `lml_bundle: 1.0` that a JavaScript
// object round-trip would lose) and the provenance block records the source
// revision and digest.
interface ParityCase {
  readonly name: string;
  readonly kind: "document" | "bundle";
  readonly raw: string;
  readonly ruby: string;
  readonly ruby_checksum?: string;
  readonly rust?: string;
  readonly divergence?: string;
}
interface Fixture {
  readonly provenance: {
    readonly repository: string;
    readonly path: string;
    readonly revision: string;
    readonly sha256: string;
  };
  readonly cases: readonly ParityCase[];
}

const fixture = JSON.parse(readFileSync(new URL("./fixtures/ruby_parity_validation.json", import.meta.url), "utf8")) as Fixture;

// Places where TypeScript deliberately differs from the Ruby verdict or error
// spelling, each with the reason and the Rust status recorded in the source table.
const TS_DIVERGENCES: Readonly<Record<string, string>> = {
  // Rust and TypeScript accept the optional marker; the Ruby validator rejects
  // it until its producer emits it (source-table divergence note).
  v2_custom_initialize: "OK",
  // A v1 JSON float that overflows binary64 has no finite spelling; Ruby's JSON
  // parser accepts 1e999 as Infinity (checksum varies by json library version),
  // Rust refuses it as unsupported_type, and TS refuses it as invalid_document.
  v1_json_number_1e999: "ERR invalid_document",
  // Ruby 4's JSON parser raises JSON::ParserError on repeated keys; loadDocument
  // reports the same refusal as LmlError invalid_document (as Rust does).
  r2_dup_key_v1_text: "ERR invalid_document",
};

function run(c: ParityCase): { verdict: string; checksum?: string } {
  const bytes = new TextEncoder().encode(c.raw);
  try {
    if (c.kind === "document") {
      const loaded = loadDocument(bytes, "json");
      return { verdict: "OK", checksum: loaded.checksum };
    }
    const bundle = loadBundle(bytes, "json");
    return { verdict: "OK", checksum: bundleChecksum(bundle) };
  } catch (error) {
    if (error instanceof LmlError) return { verdict: `ERR ${error.info.reason}` };
    throw error;
  }
}

function expectedVerdict(c: ParityCase): string {
  const override = TS_DIVERGENCES[c.name];
  if (override !== undefined) return override;
  if (c.ruby === "OK") return "OK";
  if (c.ruby.startsWith("ERR ")) return c.ruby;
  throw new Error(`unexplained Ruby exception for ${c.name}: ${c.ruby}`);
}

describe("Ruby DocumentValidator parity table (lutaml-rs ruby-parity fixture)", () => {
  it("pins the source provenance and case population", () => {
    expect(fixture.provenance.repository).toBe("lutaml/lutaml-rs");
    expect(fixture.provenance.path).toBe("tests/fixtures/ruby-parity.json");
    expect(fixture.provenance.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(fixture.provenance.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(fixture.cases).toHaveLength(325);
    expect(fixture.cases.filter((c) => c.kind === "document")).toHaveLength(262);
    expect(fixture.cases.filter((c) => c.kind === "bundle")).toHaveLength(63);
    expect(fixture.cases.filter((c) => c.ruby === "OK")).toHaveLength(123);
    expect(fixture.cases.filter((c) => c.ruby_checksum !== undefined)).toHaveLength(96);
    expect(Object.keys(TS_DIVERGENCES).every((name) => fixture.cases.some((c) => c.name === name))).toBe(true);
  });

  it.each(fixture.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const actual = run(c);
    expect(actual.verdict).toBe(expectedVerdict(c));
    if (actual.verdict === "OK" && c.ruby_checksum !== undefined) {
      expect(actual.checksum).toBe(c.ruby_checksum);
    }
  });

  it("documents every deliberate outcome divergence from the Ruby column", () => {
    for (const c of fixture.cases) {
      const actual = run(c);
      const rubyOutcome = c.ruby === "OK" ? "OK" : "ERR";
      const tsOutcome = actual.verdict === "OK" ? "OK" : "ERR";
      if (rubyOutcome === tsOutcome) continue;
      const noted = c.divergence !== undefined || c.name in TS_DIVERGENCES;
      expect(noted, `${c.name}: ruby ${c.ruby} vs ts ${actual.verdict} has no documented divergence`).toBe(true);
    }
  });

  it("reproduces every recorded Ruby canonical checksum for accepted rows", () => {
    const checked = fixture.cases.filter((c) => c.ruby_checksum !== undefined);
    for (const c of checked) {
      const actual = run(c);
      if (actual.verdict !== "OK") continue;
      expect(actual.checksum, c.name).toBe(c.ruby_checksum);
    }
    expect(checked.length).toBe(96);
  });
});
