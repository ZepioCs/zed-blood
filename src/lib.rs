use std::{env, fs, path::Path};

use zed_extension_api::{
    self as zed,
    lsp::{Completion, CompletionKind},
    settings::LspSettings,
    CodeLabel, CodeLabelSpan, DownloadedFileType, LanguageServerId,
    LanguageServerInstallationStatus, Result,
};

/// The ids in `extension.toml`: `blood lsp`, and the server in `server/`, which only does completion.
const TOOLCHAIN: &str = "blood";
const COMPLETIONS: &str = "blood-completions";

/// The release of this repository that belongs to this version of the extension.
const SERVER_URL: &str = concat!(
    "https://github.com/ZepioCs/zed-blood/releases/download/v",
    env!("CARGO_PKG_VERSION"),
    "/server.cjs"
);
const SERVER_FILE: &str = concat!("server-", env!("CARGO_PKG_VERSION"), ".cjs");

/// Runs the language server built into the Blood toolchain (`blood lsp`), and next to it
/// a small one for completion, which the toolchain does not have yet.
struct BloodExtension;

/// Where the Blood installer puts the compiler; on Windows it does not add itself to `PATH`.
fn default_install(env: &[(String, String)]) -> Option<String> {
    let variable = |wanted: &str| {
        env.iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(wanted))
            .map(|(_, value)| value)
    };
    match zed::current_platform().0 {
        zed::Os::Windows => {
            variable("LOCALAPPDATA").map(|dir| format!("{dir}\\Programs\\Blood\\bin\\blood.exe"))
        }
        _ => variable("HOME").map(|dir| format!("{dir}/.blood/bin/blood")),
    }
}

/// The compiler: the `lsp.blood.binary.path` setting, `PATH`, then the default install.
fn find_blood(worktree: &zed::Worktree, env: &[(String, String)]) -> Option<String> {
    LspSettings::for_worktree(TOOLCHAIN, worktree)
        .ok()
        .and_then(|settings| settings.binary?.path)
        .or_else(|| worktree.which("blood"))
        .or_else(|| default_install(env))
}

/// Downloads the completion server once per version and returns its path.
fn completion_server(id: &LanguageServerId) -> Result<String> {
    if !Path::new(SERVER_FILE).is_file() {
        let status = |status| zed::set_language_server_installation_status(id, &status);
        status(LanguageServerInstallationStatus::Downloading);
        let partial = format!("{SERVER_FILE}.part");
        let fetched = zed::download_file(SERVER_URL, &partial, DownloadedFileType::Uncompressed)
            .and_then(|()| fs::rename(&partial, SERVER_FILE).map_err(|error| error.to_string()))
            .map_err(|error| format!("could not download {SERVER_URL}: {error}"));
        if let Err(error) = fetched {
            status(LanguageServerInstallationStatus::Failed(error.clone()));
            return Err(error);
        }
        status(LanguageServerInstallationStatus::None);
        remove_old_servers();
    }
    let folder = env::current_dir().map_err(|error| format!("no work folder: {error}"))?;
    Ok(native_path(&folder.join(SERVER_FILE)))
}

fn remove_old_servers() {
    let Ok(entries) = fs::read_dir(".") else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with("server-") && name != SERVER_FILE {
            // A leftover file does no harm.
            fs::remove_file(name).ok();
        }
    }
}

/// On Windows the sandbox reports `/C:/dir`, which Node does not accept.
fn native_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    match path.strip_prefix('/') {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.to_string(),
        _ => path.into_owned(),
    }
}

/// A label that shows part of a piece of Blood code, colored like the editor colors it.
fn code_label(before: &str, name: &str, shown: &str, after: &str) -> CodeLabel {
    let range = before.len()..before.len() + name.len() + shown.len();
    CodeLabel {
        code: format!("{before}{name}{shown}{after}"),
        spans: vec![CodeLabelSpan::code_range(range)],
        filter_range: (0..name.len()).into(),
    }
}

/// A label in one color, with a dimmed remark behind it.
fn plain_label(name: &str, highlight: &str, detail: &str) -> CodeLabel {
    let mut spans = vec![CodeLabelSpan::literal(name, Some(highlight.into()))];
    if !detail.is_empty() {
        spans.push(CodeLabelSpan::literal(
            format!("  {detail}"),
            Some("comment".into()),
        ));
    }
    CodeLabel {
        code: String::new(),
        spans,
        filter_range: (0..name.len()).into(),
    }
}

impl zed::Extension for BloodExtension {
    fn new() -> Self {
        Self
    }

    fn language_server_command(
        &mut self,
        id: &LanguageServerId,
        worktree: &zed::Worktree,
    ) -> Result<zed::Command> {
        let env = worktree.shell_env();
        let blood = find_blood(worktree, &env);
        let (path, arguments) = LspSettings::for_worktree(id.as_ref(), worktree)
            .ok()
            .and_then(|settings| settings.binary)
            .map_or((None, None), |binary| (binary.path, binary.arguments));

        if id.as_ref() == COMPLETIONS {
            // Without a compiler the server still knows the names of the project.
            let toolchain = blood.map_or(vec![], |blood| vec!["--blood".into(), blood]);
            let (command, mut args) = match path {
                Some(path) => (path, arguments.unwrap_or_default()),
                None => (zed::node_binary_path()?, vec![completion_server(id)?]),
            };
            args.extend(toolchain);
            return Ok(zed::Command { command, args, env });
        }

        Ok(zed::Command {
            command: blood
                .ok_or("`blood` was not found. Add it to PATH or set `lsp.blood.binary.path`.")?,
            args: arguments.unwrap_or_else(|| vec!["lsp".into()]),
            env,
        })
    }

    fn label_for_completion(
        &self,
        id: &LanguageServerId,
        completion: Completion,
    ) -> Option<CodeLabel> {
        if id.as_ref() != COMPLETIONS {
            return None;
        }
        let name = completion.label.as_str();
        let detail = completion.detail.as_deref().unwrap_or_default();
        Some(match completion.kind? {
            CompletionKind::Function | CompletionKind::Method if detail.starts_with('(') => {
                code_label("fn ", name, detail, " {}")
            }
            CompletionKind::Function | CompletionKind::Method => {
                plain_label(name, "function", detail)
            }
            CompletionKind::Field if !detail.is_empty() => {
                code_label("struct S { ", name, &format!(": {detail}"), " }")
            }
            CompletionKind::Variable if !detail.is_empty() => {
                code_label("fn f(", name, &format!(": {detail}"), ") {}")
            }
            CompletionKind::Field => plain_label(name, "property", detail),
            CompletionKind::Variable => plain_label(name, "variable", detail),
            CompletionKind::Struct
            | CompletionKind::Enum
            | CompletionKind::Class
            | CompletionKind::Interface => plain_label(name, "type", detail),
            CompletionKind::Module => plain_label(name, "namespace", detail),
            CompletionKind::EnumMember => plain_label(name, "variant", detail),
            CompletionKind::Constant => plain_label(name, "constant", detail),
            CompletionKind::Keyword | CompletionKind::Snippet => {
                plain_label(name, "keyword", detail)
            }
            _ => return None,
        })
    }
}

zed::register_extension!(BloodExtension);
