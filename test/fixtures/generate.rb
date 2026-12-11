# frozen_string_literal: true

# ruby -I /path/to/lutaml-model/lib test/fixtures/generate.rb
require 'lutaml/model'
require 'lutaml/model/lml'
require 'json'
require 'open3'

module BundleFixture
  class Code < Lutaml::Model::Type::String; end

  class Child < Lutaml::Model::Serializable
    attribute :label, :string, default: 'café/茶 😀'
    attribute :meta, :hash,
              default: { '2' => nil, '10' => false, '😀' => "e\u0301", "\uE000" => "\b\f\n\r\t\u0000\"\\/" }
    json do
      map 'label', to: :label
      map 'meta', to: :meta
    end
  end

  class Record < Lutaml::Model::Serializable
    attribute :child, Child
    attribute :code, Code
    attribute :enabled, :boolean, default: false
    json do
      map 'child', to: :child
      map 'code', to: :code
      map 'enabled', to: :enabled
    end
    xml do
      root 'record'
      map_element 'child', to: :child
      map_element 'code', to: :code
      map_element 'enabled', to: :enabled
    end
  end
end

lml = Lutaml::Model::Lml
source = $LOADED_FEATURES.find { |path| path.end_with?('/lutaml/model/lml.rb') }
revision, status = Open3.capture2('git', '-C', File.dirname(source), 'rev-parse', 'HEAD')
raise 'Cannot pin lutaml-model source revision' unless status.success?

registry = lml::ValueDeclarations.new(
  { BundleFixture::Code => { 'base' => 'string', 'facets' => {} } }
)
bundle = lml.export_bundle(BundleFixture::Record, value_declarations: registry,
                                                  provenance: { 'source_revision' => revision.strip })
lml::DocumentValidator.validate!(bundle.to_h, kind: :bundle)
write = lambda do |name, tree|
  File.write(File.join(__dir__, name), "#{JSON.pretty_generate(tree)}\n")
end
write.call('valid.json', bundle.to_h)
write.call('checksums.json', {
             'bundle' => bundle.checksum,
             'models' => bundle.models.keys.to_h { |id| [id, bundle.model_checksum(id)] }
           })
write.call('canonical.json', { 'bundle' => bundle.canonical_json(include_provenance: false) })
tampered = JSON.parse(bundle.to_json)
tampered['models']['BundleFixture::Child@default']['attributes'][0]['default']['value'] = 'tampered'
write.call('tampered.json', tampered)
missing = JSON.parse(bundle.to_json)
missing['capabilities'].delete('xml')
write.call('missing-capability.json', missing)
