# frozen_string_literal: true

# Regenerates test/yaml/fixtures/oracle.json: a bundle exported by the Ruby
# lutaml LML exporter plus replay cases whose expectations come from running
# the real Ruby YAML serializer (lutaml 0.12.73, pinned at LUTAML_REVISION).
# Run with that checkout on the load path:
#
#   ruby -I<lutaml>/lib test/yaml/oracle/generate.rb test/yaml/fixtures/oracle.json
#
# The TypeScript YAML codec takes its parser/writer from the caller, so byte
# equality with Ruby's Psych output is not claimed; parity is the parsed YAML
# tree (and the model data decoded from Ruby's YAML text).
require "lutaml/model"
require "json"

LUTAML_REVISION = ENV.fetch("LUTAML_REVISION", "e8da9859c01dfe0634dd925493380293795aa9e3")

module YamlOracle
  class Tag < Lutaml::Model::Serializable
    attribute :name, :string
    yaml do
      map "name", to: :name
    end
  end

  class Rec < Lutaml::Model::Serializable
    attribute :label, :string
    attribute :flag, :boolean
    attribute :tags, :string, collection: true
    attribute :child, Tag
    attribute :meta, :hash
    attribute :nn, :string
    attribute :ne, :string
    attribute :plain, :string
    yaml do
      map %w[label lbl lab], to: :label
      map "flag", to: :flag
      map "tags", to: :tags
      map "child", to: :child
      map "meta", to: :meta
      map "nn", to: :nn, render_nil: :as_nil
      map "ne", to: :ne, render_nil: :as_empty
      map "plain", to: :plain
    end
  end
end

# [id, model, input YAML text, divergence note or nil]
CASES = [
  ["rec-empty-object", "Rec", "{}\n", nil],
  ["rec-scalars", "Rec", "label: L\nflag: true\nplain: p\n", nil],
  ["rec-flag-false", "Rec", "flag: false\n", nil],
  ["rec-alias-first", "Rec", "lbl: via lbl\n", nil],
  ["rec-alias-third", "Rec", "lab: via lab\n", nil],
  ["rec-alias-both-order-a", "Rec", "label: A\nlbl: B\n", nil],
  ["rec-tags", "Rec", "tags:\n- a\n- b\n", nil],
  ["rec-tags-empty-omitted", "Rec", "tags: []\n", nil],
  ["rec-key-order-is-declaration-order", "Rec", "plain: z\nflag: true\nlabel: a\n", nil],
  ["rec-nested", "Rec", "child:\n  name: c\n", nil],
  ["rec-meta-hash", "Rec", "meta:\n  a: 1\n  c: d\n", nil],
  ["rec-meta-empty-hash-omitted", "Rec", "meta: {}\n", nil],
  ["rec-null-renders-as-nil", "Rec", "nn: null\n", nil],
  ["rec-absent-renders-as-nil", "Rec", "{}\n", nil],
  ["rec-null-as-empty-scalar", "Rec", "ne: null\n", nil],
  ["rec-invalid-yaml", "Rec", "{", nil],
  ["rec-number-for-string", "Rec", "plain: 5\n", "ruby-lenient-ts-strict"],
  ["rec-string-for-boolean", "Rec", "flag: \"true\"\n", "ruby-lenient-ts-strict"]
].freeze

def run_case(id, model, text, note)
  klass = YamlOracle.const_get(model)
  entry = { "id" => id, "model_id" => "YamlOracle::#{model}@default", "input" => text }
  entry["divergence"] = note if note
  begin
    instance = klass.from_yaml(text)
    entry["expected_output"] = instance.to_yaml
    entry["expected_roundtrip"] = klass.from_yaml(entry["expected_output"]).to_yaml
    entry["expected_data"] = JSON.parse(JSON.generate(instance.to_hash))
  rescue StandardError => e
    entry["expected_error"] = e.class.name
  end
  entry
end

roots = [YamlOracle::Rec]
bundle = Lutaml::Model::Lml.export_bundle(roots)
out = {
  "provenance" => {
    "source_revision" => LUTAML_REVISION,
    "lutaml_version" => Lutaml::Model::VERSION,
    "ruby_version" => RUBY_VERSION,
    "command" => "ruby -I<lutaml>/lib test/yaml/oracle/generate.rb test/yaml/fixtures/oracle.json"
  },
  "bundle" => JSON.parse(JSON.generate(bundle.to_h)),
  "cases" => CASES.map { |args| run_case(*args) }
}
File.write(ARGV.fetch(0), JSON.pretty_generate(out) + "\n")
puts "wrote #{out['cases'].size} cases"
