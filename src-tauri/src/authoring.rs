use crate::project::{
    Edit, MAX_TEXT, Result, Session, Text, atomic_write, describe, digest, read_json, write_json,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

pub fn watch(session: &Session, window: tauri::Window) -> Result<notify::RecommendedWatcher> {
    use notify::Watcher;
    use tauri::Emitter;

    let root = session.root.clone();
    let id = session.id.clone();
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else { return };
        if !matches!(
            event.kind,
            notify::EventKind::Create(_)
                | notify::EventKind::Modify(_)
                | notify::EventKind::Remove(_)
        ) {
            return;
        }
        let visible = event.paths.iter().any(|path| {
            path.strip_prefix(&root).ok().is_some_and(|path| {
                path.components().all(|part| {
                    !matches!(part.as_os_str().to_str(), Some(".git" | ".underleaf-trash"))
                })
            })
        });
        if visible {
            let _ = window.emit("project-files-changed", &id);
        }
    })
    .map_err(describe)?;
    watcher
        .watch(&session.root, notify::RecursiveMode::Recursive)
        .map_err(describe)?;
    Ok(watcher)
}

pub fn save_batch(session: &Session, edits: Vec<Edit>) -> Result<BTreeMap<String, String>> {
    let mut paths = HashSet::new();
    let mut candidates = Vec::new();
    for edit in edits {
        if !paths.insert(edit.path.clone()) || edit.text.len() as u64 > MAX_TEXT {
            return Err("Invalid batch edit.".into());
        }
        let existing = session.read_text(&edit.path)?;
        if existing.revision != edit.revision {
            return Err(format!(
                "{} changed on disk. Reopen the operation before applying changes.",
                edit.path
            ));
        }
        candidates.push((session.path(&edit.path, false)?, edit, existing));
    }
    let mut saved: Vec<(&Path, &str, &Text)> = Vec::new();
    let mut revisions = BTreeMap::new();
    for (path, edit, existing) in &candidates {
        let next = digest(edit.text.as_bytes());
        let outcome = session.read_text(&edit.path).and_then(|current| {
            if current.revision != existing.revision {
                return Err(format!("{} changed on disk during the edit.", edit.path));
            }
            atomic_write(path, edit.text.as_bytes())
        });
        if let Err(error) = outcome {
            let mut failed = Vec::new();
            for (file, relative, original) in saved.into_iter().rev() {
                let restored = session.read_text(relative).and_then(|current| {
                    if revisions.get(relative) != Some(&current.revision) {
                        return Err("The file changed again during the operation.".into());
                    }
                    atomic_write(file, original.text.as_bytes())
                });
                if restored.is_err() {
                    failed.push(relative);
                }
            }
            return if failed.is_empty() {
                Err(error)
            } else {
                Err(format!(
                    "{error}. Use the checkpoint to recover: {}",
                    failed.join(", ")
                ))
            };
        }
        saved.push((path, &edit.path, existing));
        revisions.insert(edit.path.clone(), next);
    }
    Ok(revisions)
}

pub fn save_figure(session: &Session, bytes: Vec<u8>) -> Result<String> {
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") || bytes.len() > 16 * 1024 * 1024 {
        return Err("Choose a PNG image under 16 MiB.".into());
    }
    if session.path("figures", false).is_err() {
        let folder = session.path("figures", true)?;
        fs::create_dir(folder).map_err(describe)?;
    }
    let folder = session.path("figures", false)?;
    let mut temporary = tempfile::NamedTempFile::new_in(&folder).map_err(describe)?;
    temporary.write_all(&bytes).map_err(describe)?;
    let stamp = crate::project::now();
    for index in 0..100 {
        let relative = format!("figures/screenshot-{stamp}-{index}.png");
        let target = folder.join(
            Path::new(&relative)
                .file_name()
                .ok_or("Missing figure name.")?,
        );
        match temporary.persist_noclobber(target) {
            Ok(_) => return Ok(relative),
            Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                temporary = error.file
            }
            Err(error) => return Err(describe(error)),
        }
    }
    Err("Could not reserve a screenshot filename.".into())
}

pub fn open_reference_pdf(session: &Session, candidates: Vec<String>) -> Result<()> {
    let location = session.settings()?.bibliography_directory;
    let library = if location.is_empty() {
        None
    } else {
        Path::new(&location).canonicalize().ok()
    };
    for name in candidates.into_iter().take(6) {
        let target = Path::new(&name);
        if !target
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
        {
            continue;
        }
        let project_file = if target.is_absolute() {
            target
                .canonicalize()
                .ok()
                .filter(|path| path.starts_with(&session.root))
        } else {
            session.path(&name, false).ok()
        };
        let library_file = library.as_ref().and_then(|library| {
            let source = if target.is_absolute() {
                target.to_path_buf()
            } else {
                library.join(target)
            };
            source
                .canonicalize()
                .ok()
                .filter(|path| path.starts_with(library))
        });
        if let Some(path) = project_file.or(library_file).filter(|path| {
            path.is_file()
                && path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
        }) {
            Command::new("xdg-open")
                .arg(path)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|error| format!("Could not open the local PDF: {error}"))?;
            return Ok(());
        }
    }
    Err("No matching PDF in the project or the bibliography folder. Set the folder under Settings or add a BibTeX file field.".into())
}

#[derive(Serialize)]
pub struct ToolResult {
    pub ok: bool,
    pub output: String,
}

fn run_tool(mut command: Command, input: &[u8], limit: Duration) -> Result<ToolResult> {
    let mut stdin = tempfile::tempfile().map_err(describe)?;
    stdin.write_all(input).map_err(describe)?;
    stdin.seek(SeekFrom::Start(0)).map_err(describe)?;
    let mut log = tempfile::tempfile().map_err(describe)?;
    command
        .stdin(Stdio::from(stdin))
        .stdout(Stdio::from(log.try_clone().map_err(describe)?))
        .stderr(Stdio::from(log.try_clone().map_err(describe)?));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(describe)?;
    let started = Instant::now();
    let success = loop {
        if let Some(status) = child.try_wait().map_err(describe)? {
            break status.success();
        }
        if started.elapsed() > limit {
            crate::compiler::stop(&mut child);
            return Err("The local command timed out.".into());
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    let length = log.metadata().map_err(describe)?.len();
    log.seek(SeekFrom::Start(length.saturating_sub(512 * 1024)))
        .map_err(describe)?;
    let mut bytes = Vec::new();
    log.take(512 * 1024)
        .read_to_end(&mut bytes)
        .map_err(describe)?;
    Ok(ToolResult {
        ok: success,
        output: String::from_utf8_lossy(&bytes).into_owned(),
    })
}

pub fn regenerate(session: &Session, figure: &str) -> Result<ToolResult> {
    let settings = session.settings()?;
    session.path(figure, false)?;
    let recipe = settings
        .figure_recipes
        .get(figure)
        .ok_or("Configure a script for this figure first.")?;
    let script = session.path(&recipe.script, false)?;
    let program = match script.extension().and_then(|extension| extension.to_str()) {
        Some("py") => "python3",
        Some("sh") => "sh",
        Some("R" | "r") => "Rscript",
        Some("js" | "mjs") => "node",
        _ => return Err("Choose a .py, .sh, .R, .js, or .mjs script in the project.".into()),
    };
    let mut command = Command::new(program);
    command
        .current_dir(&session.root)
        .arg(script)
        .args(&recipe.args);
    run_tool(command, &[], Duration::from_secs(90))
}

pub fn chktex(session: &Session, path: &str, source: &str) -> Result<ToolResult> {
    session.path(path, false)?;
    if source.len() as u64 > MAX_TEXT {
        return Err("This file is too large to lint.".into());
    }
    let mut command = Command::new("chktex");
    command
        .current_dir(&session.root)
        .args(["-q", "-I0", "-x1", "-f", "%l\t%c\t%n\t%k\t%m\n"]);
    run_tool(command, source.as_bytes(), Duration::from_secs(8))
}

#[derive(Default)]
pub struct LanguageServer(Option<Child>);

impl LanguageServer {
    pub fn start(&mut self, directory: &Path) -> Result<()> {
        if let Some(child) = self.0.as_mut() {
            if child.try_wait().map_err(describe)?.is_none() {
                return Ok(());
            }
        }
        let directory = directory.canonicalize().map_err(describe)?;
        if !directory.join("languagetool-server.jar").is_file() {
            return Err(
                "Choose the extracted LanguageTool folder containing languagetool-server.jar."
                    .into(),
            );
        }
        self.0 = Some(
            Command::new("java")
                .current_dir(&directory)
                .args([
                    "-cp",
                    "languagetool-server.jar",
                    "org.languagetool.server.HTTPServer",
                    "--port",
                    "8081",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(describe)?,
        );
        Ok(())
    }
}

impl Drop for LanguageServer {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

pub fn language_tool(text: &str, language: &str) -> Result<serde_json::Value> {
    if text.len() > 28_000
        || language.len() > 15
        || !language
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err("Use a supported LanguageTool language and a shorter selection.".into());
    }
    let mut command = Command::new("curl");
    command.args([
        "-q",
        "--fail",
        "--silent",
        "--show-error",
        "--noproxy",
        "*",
        "--max-time",
        "8",
        "--data-urlencode",
        "text@-",
        "--data-urlencode",
        &format!("language={language}"),
        "http://127.0.0.1:8081/v2/check",
    ]);
    let result = run_tool(command, text.as_bytes(), Duration::from_secs(10))?;
    if !result.ok {
        return Err(
            "Start a local LanguageTool server on port 8081, then run the grammar check again."
                .into(),
        );
    }
    serde_json::from_str(&result.output).map_err(describe)
}

#[derive(Clone, Serialize, Deserialize)]
pub struct DiagramPoint {
    pub name: String,
    pub x: f64,
    pub y: f64,
}

#[derive(Serialize, Deserialize)]
pub struct Fragment {
    pub token: String,
    pub points: Vec<DiagramPoint>,
    pub lower: Option<[f64; 2]>,
    pub upper: Option<[f64; 2]>,
    pub units: Option<[f64; 2]>,
    #[serde(skip)]
    dependencies: BTreeMap<PathBuf, String>,
}

fn signature(file: &Path) -> String {
    fs::metadata(file)
        .ok()
        .and_then(|metadata| {
            let modified = metadata
                .modified()
                .ok()?
                .duration_since(std::time::UNIX_EPOCH)
                .ok()?;
            Some(format!("{}:{}", metadata.len(), modified.as_nanos()))
        })
        .unwrap_or_default()
}

fn diagram_code(names: &[String]) -> String {
    if names.is_empty() {
        return String::new();
    }
    let mut output = String::from(
        r"
\makeatletter
\newdimen\UnderleafX\newdimen\UnderleafY
\def\UnderleafAnchor#1#2#3{%
  \pgfextractx{\UnderleafX}{\pgfpointanchor{#2}{#3}}%
  \pgfextracty{\UnderleafY}{\pgfpointanchor{#2}{#3}}%
  \typeout{ULPOS:#1:\the\UnderleafX:\the\UnderleafY}}%
\UnderleafAnchor{lower}{current bounding box}{south west}
\UnderleafAnchor{upper}{current bounding box}{north east}
\pgfextractx{\UnderleafX}{\pgfpointxy{1}{0}}
\pgfextracty{\UnderleafY}{\pgfpointxy{0}{1}}
\typeout{ULPOS:units:\the\UnderleafX:\the\UnderleafY}
",
    );
    for name in names {
        output.push_str(&format!(
            r"\UnderleafAnchor{{node-{name}}}{{{name}}}{{center}}"
        ));
        output.push('\n');
    }
    output.push_str("\\makeatother\n");
    output
}

pub fn fragment(
    session: &Session,
    preamble: &str,
    body: &str,
    names: Vec<String>,
) -> Result<Fragment> {
    if preamble.len() > 512 * 1024
        || body.len() > 250 * 1024
        || names.len() > 60
        || names.iter().any(|name| {
            name.len() > 40
                || name.is_empty()
                || !name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        })
    {
        return Err("The preview fragment exceeds its editing limits.".into());
    }
    let settings = session.settings()?;
    let key = digest(
        format!(
            "underleaf-fragment-v2\0{}\0{}\0{}\0{:?}",
            settings.engine, preamble, body, names
        )
        .as_bytes(),
    );
    let root = session.data.join("fragments");
    let cache = root.join(&key);
    if cache.join("fragment.pdf").is_file() {
        let dependencies: BTreeMap<PathBuf, String> = read_json(&cache.join("dependencies.json"))?;
        if dependencies
            .iter()
            .all(|(path, original)| signature(path) == *original)
        {
            let mut result: Fragment =
                serde_json::from_slice(&fs::read(cache.join("preview.json")).map_err(describe)?)
                    .map_err(describe)?;
            result.dependencies = dependencies;
            return Ok(result);
        }
        fs::remove_dir_all(&cache).map_err(describe)?;
    }
    fs::create_dir_all(&root).map_err(describe)?;
    let stage = tempfile::tempdir_in(&root).map_err(describe)?;
    let body = if names.is_empty() {
        body.to_owned()
    } else {
        let end = body
            .rfind(r"\end{tikzpicture}")
            .ok_or("Choose a complete tikzpicture.")?;
        format!(
            "{}\n{}\n{}",
            &body[..end],
            diagram_code(&names),
            &body[end..]
        )
    };
    let preamble = if preamble.contains(r"\documentclass") {
        preamble
    } else {
        r"\documentclass{article}"
    };
    let tex = format!(
        r"{preamble}
\usepackage[active,tightpage]{{preview}}
\setlength{{\PreviewBorder}}{{0pt}}
\begin{{document}}
\begin{{preview}}
{body}
\end{{preview}}
\end{{document}}
"
    );
    let input = stage.path().join("fragment.tex");
    fs::write(&input, tex).map_err(describe)?;
    let engine = match settings.engine.as_str() {
        "xelatex" => "xelatex",
        "lualatex" => "lualatex",
        _ => "pdflatex",
    };
    let mut command = Command::new(engine);
    command
        .current_dir(&session.root)
        .env("openout_any", "p")
        .args([
            "-no-shell-escape",
            "-interaction=nonstopmode",
            "-halt-on-error",
            "-file-line-error",
            "-recorder",
        ])
        .arg(format!("-output-directory={}", stage.path().display()))
        .arg(&input);
    let result = run_tool(command, &[], Duration::from_secs(25))?;
    if !result.ok || !stage.path().join("fragment.pdf").is_file() {
        let excerpt = result
            .output
            .lines()
            .filter(|line| line.starts_with("!") || line.contains("fragment.tex:"))
            .take(3)
            .collect::<Vec<_>>()
            .join("\n");
        return Err(if excerpt.is_empty() {
            "The fragment did not typeset. Check that the preamble and the preview package compile."
                .into()
        } else {
            excerpt
        });
    }
    let recorder = fs::read_to_string(stage.path().join("fragment.fls")).map_err(describe)?;
    let dependencies = recorder
        .lines()
        .filter_map(|line| line.strip_prefix("INPUT "))
        .filter_map(|value| {
            let path = Path::new(value);
            let path = if path.is_absolute() {
                path.to_path_buf()
            } else {
                session.root.join(path)
            };
            if path.starts_with(stage.path()) {
                return None;
            }
            let fingerprint = signature(&path);
            (!fingerprint.is_empty()).then_some((path, fingerprint))
        })
        .collect();
    let mut fragment = Fragment {
        token: key,
        points: vec![],
        lower: None,
        upper: None,
        units: None,
        dependencies,
    };
    let point = Regex::new(r"ULPOS:([A-Za-z0-9_-]+):(-?[\d.]+)pt:(-?[\d.]+)pt").unwrap();
    for capture in point.captures_iter(&result.output) {
        let (Ok(x), Ok(y)) = (capture[2].parse::<f64>(), capture[3].parse::<f64>()) else {
            continue;
        };
        match &capture[1] {
            "lower" => fragment.lower = Some([x, y]),
            "upper" => fragment.upper = Some([x, y]),
            "units" => fragment.units = Some([x, y]),
            name if name.starts_with("node-") => fragment.points.push(DiagramPoint {
                x,
                y,
                name: name[5..].into(),
            }),
            _ => {}
        }
    }
    write_json(&stage.path().join("preview.json"), &fragment)?;
    write_json(
        &stage.path().join("dependencies.json"),
        &fragment.dependencies,
    )?;
    fs::rename(stage.path(), cache).map_err(describe)?;
    let mut rendered = fs::read_dir(&root)
        .map_err(describe)?
        .flatten()
        .filter(|entry| entry.file_name().len() == 64)
        .collect::<Vec<_>>();
    rendered.sort_by_key(|entry| {
        entry
            .metadata()
            .and_then(|metadata| metadata.modified())
            .ok()
    });
    let expired = rendered.len().saturating_sub(96);
    for entry in rendered.into_iter().take(expired) {
        let _ = fs::remove_dir_all(entry.path());
    }
    Ok(fragment)
}

pub fn fragment_path(session: &Session, token: &str) -> Result<PathBuf> {
    if token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Invalid preview identifier.".into());
    }
    Ok(session
        .data
        .join("fragments")
        .join(token)
        .join("fragment.pdf"))
}
