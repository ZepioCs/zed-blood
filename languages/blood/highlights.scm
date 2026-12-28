; Later patterns win, so this file goes from general to specific.

[(identifier) (raw_identifier)] @variable

; Names by convention: `Vec`, `MAX_LINES`
((identifier) @type
  (#match? @type "^[A-Z]"))
((raw_identifier) @type
  (#match? @type "^r#[A-Z]"))
((identifier) @constant
  (#match? @constant "^[A-Z][A-Z0-9_]+$"))

; Fields. `a.b` is a `path` or a `member_expr`, depending on what follows.
(member_expr property: [(identifier) (raw_identifier)] @property)
(applied_member_expr property: [(identifier) (raw_identifier)] @property)
(path (path_segment) (path_segment name: [(identifier) (raw_identifier)] @property))
(tuple_index) @number
(field name: [(identifier) (raw_identifier)] @property)
(field_initializer name: [(identifier) (raw_identifier)] @property)
(argument label: [(identifier) (raw_identifier)] @property)
(attribute_argument key: [(identifier) (raw_identifier)] @property)

; Lowercase segments leading to a type are namespaces: std.bytes.Bytes
((path . (path_segment name: (identifier) @namespace))
  (#eq? @namespace "std"))
((path (path_segment name: (identifier) @namespace) . (path_segment name: (identifier) @_type))
  (#match? @namespace "^[a-z]")
  (#match? @_type "^[A-Z]"))
((path . (path_segment name: (identifier) @_root) . (path_segment name: (identifier) @namespace))
  (#eq? @_root "std")
  (#match? @namespace "^[a-z]"))
((member_expr
  object: (primary (path (path_segment name: (identifier) @namespace) .))
  property: (identifier) @_type)
  (#match? @namespace "^[a-z]")
  (#match? @_type "^[A-Z]"))
((member_expr
  object: (member_expr property: (identifier) @namespace)
  property: (identifier) @_type)
  (#match? @namespace "^[a-z]")
  (#match? @_type "^[A-Z]"))
((member_expr
  object: (primary (path . (path_segment name: (identifier) @_root) .))
  property: (identifier) @namespace)
  (#eq? @_root "std")
  (#match? @namespace "^[a-z]"))

((member_expr property: (identifier) @type)
  (#match? @type "^[A-Z]"))
((path (path_segment) (path_segment name: (identifier) @type))
  (#match? @type "^[A-Z]"))

; Types
(type_segment [(identifier) (raw_identifier)] @type)
((type_path (type_segment (identifier) @namespace) (type_segment))
  (#match? @namespace "^[a-z]"))
(type_parameter name: [(identifier) (raw_identifier)] @type)
[(scalar_type) (self_type)] @type.builtin
((type_segment (identifier) @type.builtin)
  (#any-of? @type.builtin "buf" "simd"))
((path_segment name: (identifier) @type.builtin)
  (#any-of? @type.builtin
    "u8" "u16" "u32" "u64" "i8" "i16" "i32" "i64" "f16" "f32" "f64" "bool" "str"))

; `needs { std.sys.Stdio }`, `fails { NotFound }`
(brace_list (identifier) @namespace)
((brace_list (identifier) @type)
  (#match? @type "^[A-Z]"))

; Definitions
(namespace_item [(identifier) (raw_identifier)] @namespace)
(struct_item name: (identifier) @type)
(enum_item name: (identifier) @type)
(type_item name: (identifier) @type)
(trait_item name: (identifier) @type)
(service_item name: (identifier) @type)
(layer_item name: (identifier) @type)
(bundle_item name: (identifier) @type)
(const_item name: (identifier) @constant)
(fn_item
  [(identifier) (raw_identifier)] @function
  .
  [(type_parameters) (parameters)])

; Variants: `.Some`, `Status.Open`
((path
  (path_segment name: (identifier) @_enum) . (path_segment name: (identifier) @variant))
  (#match? @_enum "^[A-Z]")
  (#match? @variant "^[A-Z]"))
((member_expr
  object: (primary (path (path_segment name: (identifier) @_enum) .))
  property: (identifier) @variant)
  (#match? @_enum "^[A-Z]")
  (#match? @variant "^[A-Z]"))
((member_expr
  object: (member_expr property: (identifier) @_enum)
  property: (identifier) @variant)
  (#match? @_enum "^[A-Z]")
  (#match? @variant "^[A-Z]"))
(variant name: [(identifier) (raw_identifier)] @variant)
(implicit_variant [(identifier) (raw_identifier)] @variant)

((member_expr property: (identifier) @constant)
  (#match? @constant "^[A-Z][A-Z0-9_]+$"))
((path (path_segment) (path_segment name: (identifier) @constant))
  (#match? @constant "^[A-Z][A-Z0-9_]+$"))

; Calls
(call_expr
  function: (primary (path (path_segment name: [(identifier) (raw_identifier)] @function) .)))
(call_expr
  function: (member_expr property: [(identifier) (raw_identifier)] @function))
(call_expr
  function: (applied_member_expr property: [(identifier) (raw_identifier)] @function))
(generic_call_expr
  function: (primary (path (path_segment name: [(identifier) (raw_identifier)] @function) .)))
(generic_call_expr
  function: (member_expr property: [(identifier) (raw_identifier)] @function))
(generic_call_expr
  function: (applied_member_expr property: [(identifier) (raw_identifier)] @function))

((call_expr function: (member_expr property: (identifier) @variant))
  (#match? @variant "^[A-Z]"))
((call_expr function: (primary (path . (path_segment name: (identifier) @type) .)))
  (#match? @type "^[A-Z]"))

(self) @variable.special
((identifier) @punctuation.special
  (#eq? @punctuation.special "_"))

; Attributes: `@derive(Copy, Eq)`
(attribute "@" @attribute)
(attribute [(identifier) (raw_identifier)] @attribute)
(pin) @attribute

; Metaprogramming splices
(dollar_hole "$" @punctuation.special)

; Literals
(number) @number
(boolean) @boolean

[
  (string)
  (block_string)
  (raw_string)
  (bytes_string)
  (c_string)
  (char)
] @string

[(escape_sequence) (string_dollar)] @string.escape
(interpolation_expression) @embedded
(interpolation_expression "}" @punctuation.special)
(interpolation_name) @variable.special

; Comments
[(line_comment) (shebang)] @comment
(doc_comment) @comment.doc

; Keywords
[
  "all"
  "as"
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
  "fork"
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
  "prop"
  "provide"
  "race"
  "race_ok"
  "requires"
  "return"
  "scope"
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
  "with_timeout"
] @keyword

[(visibility) (quote_open)] @keyword
(manifest_item ["Package" "Workspace"] @type)

; Operators and punctuation
[
  "-" "!" "~" "+" "*" "/" "%" "&" "|" "^" "<<" ">>"
  "==" "!=" "<" ">" "<=" ">=" "&&" "||" "??" "?"
  "=" "+=" "-=" "*=" "/=" "%=" "&=" "|=" "^=" "<<=" ">>="
  ".." "..=" "..." "->" "=>"
] @operator

["(" ")" "[" "]" "{" "}"] @punctuation.bracket
(type_arguments ["<" ">"] @punctuation.bracket)
(type_parameters ["<" ">"] @punctuation.bracket)
["," ";" ":" "." "::"] @punctuation.delimiter
