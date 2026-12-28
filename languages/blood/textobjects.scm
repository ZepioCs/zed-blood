(function_item body: (block "{" (_)* @function.inside "}")) @function.around
(test_item body: (block "{" (_)* @function.inside "}")) @function.around
(closure) @function.around
(struct_item body: (field_declaration_list "{" (_)* @class.inside "}")) @class.around
(enum_item body: (enum_variant_list "{" (_)* @class.inside "}")) @class.around
(trait_item body: (declaration_list "{" (_)* @class.inside "}")) @class.around
(impl_item body: (declaration_list "{" (_)* @class.inside "}")) @class.around
(service_item body: (declaration_list "{" (_)* @class.inside "}")) @class.around
(layer_item body: (declaration_list "{" (_)* @class.inside "}")) @class.around
[(line_comment) (doc_comment)]+ @comment.around
