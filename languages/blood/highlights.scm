; Later patterns win, so this file goes from general to specific.

(identifier) @variable

; Names by convention: `Vec`, `MAX_LINES`, `u64`
((identifier) @type
  (#match? @type "^(r#)?[A-Z]"))

((identifier) @constant
  (#match? @constant "^[A-Z][A-Z0-9_]+$"))

; Fields
(field_expression field: (identifier) @property)
(field_expression field: (tuple_index) @number)
(field_declaration name: (identifier) @property)
(field_initializer name: (identifier) @property)
(field_pattern name: (identifier) @property)
(labeled_argument label: (identifier) @property)

; Lowercase segments leading to a type are namespaces: std.bytes.Bytes
((field_expression
  value: (field_expression field: (identifier) @namespace)
  field: (identifier) @_type)
  (#match? @namespace "^[a-z]")
  (#match? @_type "^[A-Z]"))
((field_expression
  value: (field_expression value: (identifier) @_root field: (identifier) @namespace))
  (#eq? @_root "std")
  (#match? @namespace "^[a-z]"))

((field_expression field: (identifier) @type)
  (#match? @type "^[A-Z]"))
((field_expression field: (identifier) @constant)
  (#match? @constant "^[A-Z][A-Z0-9_]+$"))

; Types
(named_type (identifier) @namespace)
(named_type name: (identifier) @type)
(generic_type member: (identifier) @type)
(type_parameter name: (identifier) @type)

((named_type name: (identifier) @type.builtin)
  (#any-of? @type.builtin
    "u8" "u16" "u32" "u64" "i8" "i16" "i32" "i64" "f16" "f32" "f64" "bool" "str" "buf" "simd" "Self"))

; Definitions
(namespace_item name: (path (identifier) @namespace))
(struct_item name: (path name: (identifier) @type))
(enum_item name: (path name: (identifier) @type))
(type_item name: (path name: (identifier) @type))
(trait_item name: (path name: (identifier) @type))
(service_item name: (path name: (identifier) @type))
(layer_item name: (path name: (identifier) @type))
(bundle_item name: (path name: (identifier) @type))
(const_item name: (path name: (identifier) @constant))
(function_item name: (path name: (identifier) @function))

; Variants: `.Some`, `Status.Open`
(enum_variant name: (identifier) @variant)
(enum_literal name: (identifier) @variant)
(path_pattern name: (identifier) @variant)

; Calls
(call_expression function: (identifier) @function)
(call_expression function: (field_expression field: (identifier) @function))
(call_expression
  function: (generic_expression value: (identifier) @function))
(call_expression
  function: (generic_expression
    value: (field_expression field: (identifier) @function)))

((call_expression function: (field_expression field: (identifier) @variant))
  (#match? @variant "^[A-Z]"))
((call_expression function: (identifier) @type)
  (#match? @type "^[A-Z]"))

((identifier) @variable.special
  (#eq? @variable.special "self"))

; Attributes: `@derive(Copy, Eq)`
(attribute "@" @attribute)
(attribute name: (path (identifier) @attribute))

; Metaprogramming splices
(splice "$" @punctuation.special)

; Literals
(integer_literal) @number
(float_literal) @number
(boolean_literal) @boolean
(char_literal) @string

[
  (string)
  (block_string)
  (raw_string)
  (byte_string)
] @string

(escape_sequence) @string.escape
(interpolation) @embedded
(interpolation "}" @punctuation.special)
(interpolated_name) @variable.special

; Comments
(line_comment) @comment
(doc_comment) @comment.doc

; Keywords
[
  "assert"
  "break"
  "bundle"
  "catch"
  "const"
  "continue"
  "default"
  "defer"
  "dyn"
  "else"
  "ensures"
  "enum"
  "errdefer"
  "extern"
  "fail"
  "fails"
  "fn"
  "for"
  "from"
  "if"
  "impl"
  "in"
  "is"
  "layer"
  "let"
  "linear"
  "loop"
  "match"
  "move"
  "mut"
  "namespace"
  "needs"
  "provide"
  "requires"
  "return"
  "service"
  "shareable"
  "struct"
  "test"
  "trait"
  "try"
  "type"
  "view"
  "where"
  "while"
] @keyword

(visibility) @keyword
(modifier) @keyword
(concurrent_expression ["all" "race" "race_ok"] @keyword)
(quote_expression "quote" @keyword)

; Operators and punctuation
[
  "-" "!" "~" "+" "*" "/" "%" "&" "|" "^" "<<" ">>"
  "==" "!=" "<=" ">=" "&&" "||" "??" "?"
  "=" "+=" "-=" "*=" "/=" "%=" "&=" "|=" "^=" "<<=" ">>="
  ".." "..=" "..." "->" "=>"
] @operator

(binary_expression operator: ["<" ">"] @operator)

["(" ")" "[" "]" "{" "}"] @punctuation.bracket
(type_arguments ["<" ">"] @punctuation.bracket)
(type_parameters ["<" ">"] @punctuation.bracket)
["," ";" ":" "." "::"] @punctuation.delimiter

[(wildcard) (rest_pattern) (delegate)] @punctuation.special
