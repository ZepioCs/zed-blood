(doc_comment) @annotation
(attribute) @annotation

; A dotted name such as `Point.scale` is several `name` nodes with "." between them.
(namespace_item "namespace" @context . (_) @name ("." @name . (_) @name)*) @item
(const_item (visibility)? @context "const" @context . (_) @name ("." @name . (_) @name)*) @item
(struct_item (visibility)? @context "struct" @context . (_) @name ("." @name . (_) @name)*) @item
(enum_item (visibility)? @context "enum" @context . (_) @name ("." @name . (_) @name)*) @item
(type_item (visibility)? @context "type" @context . (_) @name ("." @name . (_) @name)*) @item
(trait_item (visibility)? @context "trait" @context . (_) @name ("." @name . (_) @name)*) @item
(service_item (visibility)? @context "service" @context . (_) @name ("." @name . (_) @name)*) @item
(layer_item (visibility)? @context "layer" @context . (_) @name ("." @name . (_) @name)*) @item
(bundle_item (visibility)? @context "bundle" @context . (_) @name ("." @name . (_) @name)*) @item
(impl_item "impl" @context trait: (_) @name "for" @context type: (_) @name) @item
(fn_item
  (visibility)? @context
  "fn" @context . (_) @name ("." @name . (_) @name)*
  parameters: (parameters "(" @context ")" @context)) @item
(test_item ["test" "prop"] @context name: (_) @name) @item
(field name: (_) @name) @item
(variant name: (_) @name) @item
