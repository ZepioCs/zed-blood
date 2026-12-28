(doc_comment) @annotation
(attribute) @annotation

(namespace_item "namespace" @context name: (path) @name) @item
(const_item (visibility)? @context "const" @context name: (path) @name) @item
(struct_item (visibility)? @context "struct" @context name: (path) @name) @item
(enum_item (visibility)? @context "enum" @context name: (path) @name) @item
(type_item (visibility)? @context "type" @context name: (path) @name) @item
(trait_item (visibility)? @context "trait" @context name: (path) @name) @item
(service_item (visibility)? @context "service" @context name: (path) @name) @item
(layer_item (visibility)? @context "layer" @context name: (path) @name) @item
(bundle_item (visibility)? @context "bundle" @context name: (path) @name) @item
(impl_item "impl" @context trait: (_)? @name "for"? @context type: (_) @name) @item
(function_item
  (visibility)? @context
  "fn" @context
  name: (path) @name
  parameters: (parameters "(" @context ")" @context)) @item
(test_item "test" @context name: (_) @name) @item
(field_declaration name: (identifier) @name) @item
(enum_variant name: (identifier) @name) @item
