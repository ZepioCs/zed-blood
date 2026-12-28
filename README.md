# Blood for Zed

Support for the [Blood](https://github.com/anomalyco/blood) programming language in the [Zed](https://zed.dev) editor. A community project, not part of Blood itself.

![Suggestions for a Vec in Zed](docs/completion.png)

- **Highlighting, outline, indentation and brackets**, from the official [tree-sitter-blood](https://github.com/anomalyco/tree-sitter-blood).
- **Errors and everything else `blood lsp` provides**, from the language server built into Blood.
- **Completion**: fields, methods, enum variants, types, keywords and your own names, with signatures and documentation. `blood lsp` does not have this yet, so a small second server in this repository supplies it.

## Setup

Install [Blood](https://github.com/anomalyco/blood). The extension looks for it on `PATH` and then in the default install folder. If it is somewhere else, add this to your Zed settings:

```json
{
  "lsp": {
    "blood": { "binary": { "path": "/path/to/blood" } }
  }
}
```

The first time you open a Blood file, the completion server is downloaded from the releases of this repository, and it reads the standard library from your installed Blood. That takes a few seconds and is repeated only when your Blood version changes.

To turn completion off:

```json
{
  "languages": {
    "Blood": { "language_servers": ["blood", "!blood-completions"] }
  }
}
```

## Limits

- Suggestions come from a lightweight reading of your code, not from the compiler. When the type of a value cannot be worked out, you get a longer list of likely names.
- Blood is young and its syntax still changes. Developed against Blood 0.0.25.

## Development

The extension is in `src/` (Rust), the completion server in `server/` (TypeScript, run with [Bun](https://bun.sh)).

```sh
cd server
bun install
bun run index    # reads std from the installed Blood, for the tests
bun run build    # writes dist/server.cjs
bun run check
bun test
bun run verify   # the grammar is in grammars/blood after a dev install
```

`verify` is the one to run after a Blood update. It checks that the grammar still parses the whole standard library and compares the methods offered for common types with what `blood check` accepts.

To try a server you built yourself, install the extension with `zed: install dev extension` and point Zed at your build:

```json
{
  "lsp": {
    "blood-completions": {
      "binary": { "path": "node", "arguments": ["/path/to/zed-blood/server/dist/server.cjs"] }
    }
  }
}
```

### Releasing

1. Set the new version in `extension.toml` and `Cargo.toml`. They must match, because the extension downloads the server of its own version.
2. Push a tag such as `v0.1.0`. The release workflow builds the server and attaches it.
3. Update the version in [zed-industries/extensions](https://github.com/zed-industries/extensions).
