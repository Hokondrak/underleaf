use crate::project::{
    Entry, Result, Session, Settings, describe, digest, now, read_json, unix_path, write_json,
};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Default, Clone)]
pub struct Builds {
    jobs: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

struct Job {
    builds: Builds,
    id: String,
    cancelled: Arc<AtomicBool>,
}

impl Drop for Job {
    fn drop(&mut self) {
        if let Ok(mut jobs) = self.builds.jobs.lock() {
            jobs.remove(&self.id);
        }
    }
}

impl Builds {
    pub fn cancel(&self, id: &str) -> Result<()> {
        let prefix = format!("{id}:");
        for (key, job) in self.jobs.lock().map_err(describe)?.iter() {
            if key.starts_with(&prefix) {
                job.store(true, Ordering::Relaxed);
            }
        }
        Ok(())
    }

    fn start(&self, id: &str) -> Result<Job> {
        let mut jobs = self.jobs.lock().map_err(describe)?;
        if jobs.contains_key(id) {
            return Err("A build is already running.".into());
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        jobs.insert(id.into(), cancelled.clone());
        Ok(Job {
            builds: self.clone(),
            id: id.into(),
            cancelled,
        })
    }
}

#[derive(Serialize)]
pub struct Diagnostic {
    severity: &'static str,
    message: String,
    path: Option<String>,
    line: Option<u32>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct BuildOptions {
    pub profile: String,
    pub include: Option<String>,
    pub snapshots: Option<bool>,
}

#[derive(Serialize)]
pub struct Overfull {
    pub path: String,
    pub line: u32,
    pub end: u32,
    pub excess: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Build {
    ok: bool,
    cancelled: bool,
    elapsed_ms: u64,
    log: String,
    diagnostics: Vec<Diagnostic>,
    preview: Option<String>,
    outputs: Vec<String>,
    cache_key: String,
    runner: &'static str,
    include: Option<String>,
    overfull: Vec<Overfull>,
}

#[derive(Serialize)]
pub struct PdfLocation {
    pub page: u32,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Serialize)]
pub struct SourceLocation {
    pub path: String,
    pub line: u32,
    pub column: u32,
}

pub(crate) fn stop(child: &mut Child) {
    #[cfg(unix)]
    {
        // latexmk starts separate engine and bibliography subprocesses.
        unsafe {
            libc::kill(-(child.id() as i32), libc::SIGKILL);
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn metadata_time(path: &Path) -> Option<std::time::SystemTime> {
    path.metadata().ok()?.modified().ok()
}

fn tail(path: &Path, max: u64) -> String {
    let read = || -> std::io::Result<String> {
        let mut file = File::open(path)?;
        let start = file.metadata()?.len().saturating_sub(max);
        file.seek(SeekFrom::Start(start))?;
        let mut bytes = Vec::new();
        file.take(max).read_to_end(&mut bytes)?;
        let output = String::from_utf8_lossy(&bytes);
        Ok(if start == 0 {
            output.into_owned()
        } else {
            format!("[Earlier log omitted]\n{output}")
        })
    };
    read().unwrap_or_default()
}

fn project_file(session: &Session, name: &str) -> Option<String> {
    let name = Path::new(name);
    let absolute = if name.is_absolute() {
        name.to_path_buf()
    } else {
        session.root.join(name)
    };
    let absolute = absolute.canonicalize().ok()?;
    if let Ok(relative) = absolute.strip_prefix(&session.root) {
        return Some(unix_path(relative));
    }
    let mirrored = absolute.strip_prefix(session.data.join("build")).ok()?;
    let mut parts = mirrored.components();
    let cache = parts.next()?.as_os_str().to_str()?;
    if cache.len() != 64 || parts.next()?.as_os_str() != "snapshot-tree" {
        return None;
    }
    let relative = unix_path(parts.as_path());
    session.path(&relative, false).ok().map(|_| relative)
}

fn diagnostics(session: &Session, main: &str, log: &str) -> Vec<Diagnostic> {
    let file_error =
        Regex::new(r"^(.+\.(?:tex|bib|cls|sty|ltx|def|bbl|aux)):(\d+):\s*(.+)").unwrap();
    let warning = Regex::new(
        r"(?i)^(?:LaTeX(?: Font)?|Package [\w-]+|Class [\w-]+|pdfTeX|LuaTeX) Warning:\s*(.+)",
    )
    .unwrap();
    let lines = Regex::new(r"(?:input line|at lines?) (\d+)").unwrap();
    let error_line = Regex::new(r"^l\.(\d+)\b").unwrap();
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    let mut pending = None;
    for row in log.lines() {
        let row = row.trim();
        let item = if let Some(parts) = file_error.captures(row) {
            pending = None;
            Some(Diagnostic {
                severity: "error",
                message: parts[3].into(),
                path: project_file(session, &parts[1]),
                line: parts[2].parse().ok(),
            })
        } else if let Some(parts) = warning.captures(row) {
            Some(Diagnostic {
                severity: "warning",
                message: parts[1].into(),
                path: None,
                line: lines.captures(row).and_then(|part| part[1].parse().ok()),
            })
        } else if row.starts_with("Overfull ") || row.starts_with("Underfull ") {
            Some(Diagnostic {
                severity: "info",
                message: row.into(),
                path: None,
                line: lines.captures(row).and_then(|part| part[1].parse().ok()),
            })
        } else if let Some(message) = row.strip_prefix("! ") {
            if message.starts_with("==>") {
                continue;
            }
            if let Some(previous) = pending.replace(message.to_owned()) {
                found.push(Diagnostic {
                    severity: "error",
                    message: previous,
                    path: None,
                    line: None,
                });
            }
            None
        } else if let Some(parts) = error_line.captures(row) {
            pending.take().map(|message| Diagnostic {
                severity: "error",
                message,
                path: Some(main.into()),
                line: parts[1].parse().ok(),
            })
        } else {
            None
        };
        if let Some(item) = item {
            let key = (
                item.severity,
                item.path.clone(),
                item.line,
                item.message.clone(),
            );
            if seen.insert(key) {
                found.push(item);
            }
        }
        if found.len() >= 250 {
            break;
        }
    }
    if let Some(message) = pending {
        found.push(Diagnostic {
            severity: "error",
            message,
            path: None,
            line: None,
        });
    }
    found.sort_by_key(|item| match item.severity {
        "error" => 0,
        "warning" => 1,
        _ => 2,
    });
    found
}

fn publish(session: &Session, pdf: &Path, snapshot_root: Option<&Path>) -> Result<String> {
    let folder = session.data.join("previews");
    fs::create_dir_all(&folder).map_err(describe)?;
    let staging = tempfile::tempdir_in(&folder).map_err(describe)?;
    fs::copy(pdf, staging.path().join("document.pdf")).map_err(describe)?;
    if let Some(root) = snapshot_root {
        fs::write(
            staging.path().join("snapshot-source.txt"),
            root.to_string_lossy().as_bytes(),
        )
        .map_err(describe)?;
    }
    for extension in ["synctex.gz", "synctex"] {
        let file = pdf.with_extension(extension);
        if file.is_file() {
            fs::copy(file, staging.path().join(format!("document.{extension}")))
                .map_err(describe)?;
        }
    }
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let token = (now() * 100_000 + u128::from(SEQUENCE.fetch_add(1, Ordering::Relaxed) % 100_000))
        .to_string();
    fs::rename(staging.path(), folder.join(&token)).map_err(describe)?;
    if let Ok(children) = fs::read_dir(&folder) {
        let mut generations = children
            .flatten()
            .filter(|item| {
                item.file_name()
                    .to_string_lossy()
                    .bytes()
                    .all(|byte| byte.is_ascii_digit())
            })
            .collect::<Vec<_>>();
        generations.sort_by_key(|entry| entry.file_name());
        for older in generations.iter().rev().skip(12) {
            let _ = fs::remove_dir_all(older.path());
        }
    }
    Ok(token)
}

pub fn preview_path(session: &Session, token: &str) -> Result<PathBuf> {
    if token.is_empty() || token.len() > 20 || !token.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("Invalid preview version.".into());
    }
    let path = session
        .data
        .join("previews")
        .join(token)
        .join("document.pdf");
    if !path.is_file() {
        return Err("Compile the project to generate a PDF.".into());
    }
    Ok(path)
}

fn work_path(
    session: &Session,
    settings: &Settings,
    include: Option<&str>,
    snapshot: bool,
) -> PathBuf {
    let identity = format!(
        "{}:{}:{}:{}:{}:{}",
        settings.engine,
        settings.main,
        settings.draft,
        settings.shell_escape,
        include.unwrap_or(""),
        snapshot
    );
    session.data.join("build").join(digest(identity.as_bytes()))
}

pub fn output_path(session: &Session, name: &str, cache_key: Option<&str>) -> Result<PathBuf> {
    if name.is_empty() || name.contains(['/', '\\']) || matches!(name, "." | "..") {
        return Err("Invalid output file.".into());
    }
    let folder = if let Some(key) = cache_key {
        if key.len() != 64 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err("Invalid output group.".into());
        }
        session.data.join("build").join(key)
    } else {
        work_path(session, &session.settings()?, None, false)
    };
    let target = if folder.join("snapshot-inputs.json").is_file() {
        folder.join("snapshot-tree").join(name)
    } else {
        folder.join(name)
    };
    if !target.is_file() {
        return Err("This output file is unavailable.".into());
    }
    Ok(target)
}

fn sync_snapshot_tree(session: &Session, work: &Path, entries: &[Entry]) -> Result<PathBuf> {
    let source = work.join("snapshot-tree");
    let manifest = work.join("snapshot-inputs.json");
    let previous: BTreeMap<String, String> = read_json(&manifest)?;
    let mut revisions = BTreeMap::new();
    fs::create_dir_all(&source).map_err(describe)?;
    for item in entries {
        let target = source.join(&item.path);
        if item.kind == "dir" {
            fs::create_dir_all(&target).map_err(describe)?;
        } else if item.kind != "link" {
            let signature = format!("{}:{}", item.bytes, item.modified);
            if previous.get(&item.path) != Some(&signature) || !target.is_file() {
                let from = session.path(&item.path, false)?;
                let target_folder = target.parent().ok_or("Missing source parent folder.")?;
                fs::create_dir_all(target_folder).map_err(describe)?;
                let mut temporary =
                    tempfile::NamedTempFile::new_in(target_folder).map_err(describe)?;
                std::io::copy(&mut File::open(from).map_err(describe)?, &mut temporary)
                    .map_err(describe)?;
                temporary.persist(&target).map_err(describe)?;
            }
            revisions.insert(item.path.clone(), signature);
        }
    }
    for path in previous
        .keys()
        .filter(|path| !revisions.contains_key(*path))
    {
        let path = source.join(crate::project::validate_relative(path)?);
        if path.is_file() {
            fs::remove_file(path).map_err(describe)?;
        }
    }
    write_json(&manifest, &revisions)?;
    Ok(source)
}

fn copy_auxiliary(full: &Path, focus: &Path) -> Result<()> {
    if !full.is_dir() {
        return Ok(());
    }
    for entry in walkdir::WalkDir::new(full)
        .into_iter()
        .filter_map(std::result::Result::ok)
    {
        let path = entry.path();
        if !path.is_file()
            || !path.extension().is_some_and(|ext| {
                matches!(
                    ext.to_str(),
                    Some("aux" | "bbl" | "toc" | "out" | "lof" | "lot")
                )
            })
        {
            continue;
        }
        let target = focus.join(path.strip_prefix(full).map_err(describe)?);
        if metadata_time(path) > metadata_time(&target) {
            fs::create_dir_all(target.parent().ok_or("Missing auxiliary parent folder.")?)
                .map_err(describe)?;
            fs::copy(path, target).map_err(describe)?;
        }
    }
    Ok(())
}

fn overfull(session: &Session, main: &str, log: &str) -> Vec<Overfull> {
    let box_line =
        Regex::new(r"^Overfull \\hbox \(([0-9.]+)pt too wide\).*? at lines? (\d+)(?:--(\d+))?")
            .unwrap();
    let mut stack = Vec::<Option<String>>::new();
    let mut found = Vec::new();
    for row in log.lines() {
        if let Some(cap) = box_line.captures(row) {
            if let (Ok(line), Ok(excess)) = (cap[2].parse::<u32>(), cap[1].parse::<f64>()) {
                let end = cap
                    .get(3)
                    .and_then(|value| value.as_str().parse().ok())
                    .unwrap_or(line);
                let path = stack
                    .iter()
                    .rev()
                    .find_map(|file| file.clone())
                    .unwrap_or_else(|| main.into());
                found.push(Overfull {
                    path,
                    line,
                    end,
                    excess,
                });
            }
            if found.len() >= 120 {
                break;
            }
            continue;
        }
        for (at, character) in row.char_indices() {
            if character == '(' {
                let candidate = row[at + 1..].trim_start();
                let path = if let Some(quoted) = candidate.strip_prefix('"') {
                    quoted
                        .split('"')
                        .next()
                        .and_then(|file| project_file(session, file))
                } else if candidate.starts_with(['.', '/']) {
                    let file = candidate
                        .split(|character: char| {
                            character.is_whitespace() || matches!(character, ')' | '(')
                        })
                        .next()
                        .unwrap_or_default();
                    project_file(session, file)
                } else {
                    None
                };
                stack.push(path);
            } else if character == ')' {
                stack.pop();
            }
        }
    }
    found
}

fn binary_on_path(name: &str) -> bool {
    std::env::var_os("PATH")
        .is_some_and(|path| std::env::split_paths(&path).any(|dir| dir.join(name).is_file()))
}

pub fn compile(
    session: &Session,
    builds: &Builds,
    clean: bool,
    options: BuildOptions,
) -> Result<Build> {
    let mut settings = session.settings()?;
    match options.profile.as_str() {
        "" => {}
        "draft" => settings.draft = true,
        "final" => settings.draft = false,
        _ => return Err("Unknown build profile.".into()),
    }
    let include = options.include.filter(|item| !item.is_empty());
    if let Some(name) = &include {
        if name.len() > 200
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"/_-. ".contains(&byte))
            || name.split('/').any(|part| matches!(part, "" | "." | ".."))
        {
            return Err(
                "This include uses a filename that cannot be passed to the focused build.".into(),
            );
        }
        session.path(&format!("{}.tex", name.trim_end_matches(".tex")), false)?;
    }
    if settings.main.is_empty() {
        return Err("Create or select a main .tex document in Settings.".into());
    }
    let source = session.path(&settings.main, false)?;
    let base = source
        .file_stem()
        .ok_or("Missing source name.")?
        .to_string_lossy();
    let requested = options.snapshots.unwrap_or(settings.snapshots);
    let incremental = requested && !clean && !settings.shell_escape && binary_on_path("tenkana");
    let work = work_path(session, &settings, include.as_deref(), incremental);
    let cache_key = work
        .file_name()
        .ok_or("Missing build cache name.")?
        .to_string_lossy()
        .into_owned();
    let job = builds.start(&format!("{}:{cache_key}", session.id))?;
    if clean && work.exists() {
        fs::remove_dir_all(&work).map_err(describe)?;
    }
    fs::create_dir_all(&work).map_err(describe)?;
    let files = session.files()?;
    let root = if incremental {
        sync_snapshot_tree(session, &work, &files)?
    } else {
        session.root.clone()
    };
    let destination = if incremental {
        root.clone()
    } else {
        work.clone()
    };
    // TeX writes a separate auxiliary file for each include, in its relative directory.
    for entry in files.iter().filter(|entry| entry.kind == "dir") {
        fs::create_dir_all(destination.join(&entry.path)).map_err(describe)?;
    }
    if include.is_some() {
        copy_auxiliary(&work_path(session, &settings, None, false), &destination)?;
        if incremental {
            copy_auxiliary(
                &work_path(session, &settings, None, true).join("snapshot-tree"),
                &destination,
            )?;
        }
    }
    let pdf = destination.join(format!("{base}.pdf"));
    let previous_pdf = metadata_time(&pdf);
    let start = Instant::now();
    let console = work.join("underleaf-build.txt");
    let stderr = File::create(&console).map_err(describe)?;
    let engine = match settings.engine.as_str() {
        "xelatex" => "-xelatex",
        "lualatex" => "-lualatex",
        _ => "-pdf",
    };
    let shell = if settings.shell_escape {
        "-shell-escape"
    } else {
        "-no-shell-escape"
    };
    let runner = if incremental {
        "tenkana"
    } else if requested && !clean && !settings.shell_escape {
        "latexmk-fallback"
    } else {
        "latexmk"
    };
    let mut command = if incremental {
        let mut command = Command::new("tenkana");
        command
            .args(["-v", "latexmk"])
            .env("TENKANA_TTL", "90")
            .env("XDG_CACHE_HOME", session.data.join("snapshot-cache"));
        command
    } else {
        Command::new("latexmk")
    };
    command
        .current_dir(&root)
        .env("openout_any", "p")
        .args([
            "-norc",
            engine,
            "-synctex=1",
            "-interaction=nonstopmode",
            "-file-line-error",
        ])
        .arg(format!("-latexoption={shell}"))
        .stdin(Stdio::null())
        .stdout(Stdio::from(stderr.try_clone().map_err(describe)?))
        .stderr(Stdio::from(stderr));
    if !incremental {
        command.arg(format!("-outdir={}", work.display()));
    }
    let mut pretex = String::new();
    if settings.draft {
        pretex.push_str(r"\PassOptionsToPackage{draft}{graphicx}");
    }
    if let Some(name) = &include {
        pretex.push_str(&format!(r"\includeonly{{{name}}}\def\includeonly#1{{}}"));
    }
    if !pretex.is_empty() {
        command.arg(format!("-usepretex={pretex}"));
    }
    if settings.halt_on_error {
        command.arg("-halt-on-error");
    } else {
        command.arg("-f");
    }
    command.arg(format!("./{}", settings.main));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "latexmk was not found on PATH. Install latexmk and a local TeX distribution, then relaunch Underleaf.".into()
        } else {
            describe(error)
        }
    })?;
    let mut timed_out = false;
    let mut cancelled = false;
    let ok = loop {
        if let Some(status) = child.try_wait().map_err(describe)? {
            break status.success() && pdf.is_file();
        }
        cancelled = job.cancelled.load(Ordering::Relaxed);
        timed_out = start.elapsed() > Duration::from_secs(180);
        if cancelled || timed_out {
            stop(&mut child);
            break false;
        }
        std::thread::sleep(Duration::from_millis(70));
    };
    let engine_log = tail(&destination.join(format!("{base}.log")), 2_000_000);
    let console_log = tail(&console, 1_000_000);
    if incremental && !ok && !cancelled && !timed_out {
        let mut fallback = compile(
            session,
            builds,
            clean,
            BuildOptions {
                profile: options.profile,
                include,
                snapshots: Some(false),
            },
        )?;
        fallback.log = format!(
            "Tenkana build failed; retried with latexmk.\n{console_log}\n\n{}",
            fallback.log
        );
        fallback.runner = "latexmk-fallback";
        return Ok(fallback);
    }
    let mut diagnostics = if cancelled {
        Vec::new()
    } else {
        let latest = diagnostics(session, &settings.main, &engine_log);
        if ok || latest.iter().any(|issue| issue.severity == "error") {
            latest
        } else {
            diagnostics(
                session,
                &settings.main,
                &format!("{engine_log}\n{console_log}"),
            )
        }
    };
    if timed_out || (!ok && !cancelled && diagnostics.iter().all(|item| item.severity != "error")) {
        diagnostics.insert(
            0,
            Diagnostic {
                severity: "error",
                message: if timed_out {
                    "Compilation exceeded three minutes.".into()
                } else {
                    console_log
                        .lines()
                        .rev()
                        .find(|line| !line.trim().is_empty())
                        .unwrap_or("The compiler did not produce a PDF.")
                        .trim()
                        .into()
                },
                path: None,
                line: None,
            },
        );
    }
    let fresh_partial = !cancelled
        && !timed_out
        && metadata_time(&pdf).is_some_and(|time| Some(time) != previous_pdf);
    let preview = if ok || fresh_partial {
        Some(publish(session, &pdf, incremental.then_some(&root))?)
    } else {
        None
    };
    let source_names: HashSet<_> = files.iter().map(|file| file.path.as_str()).collect();
    let mut outputs = fs::read_dir(&destination)
        .map_err(describe)?
        .flatten()
        .filter_map(|entry| {
            if !entry.path().is_file() {
                return None;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == "underleaf-build.txt" || incremental && source_names.contains(name.as_str())
            {
                return None;
            }
            Some(name)
        })
        .collect::<Vec<_>>();
    outputs.sort();
    Ok(Build {
        ok,
        cancelled,
        elapsed_ms: start.elapsed().as_millis() as u64,
        log: format!("{console_log}\n\n── TeX transcript ──\n{engine_log}"),
        diagnostics,
        preview,
        outputs,
        cache_key,
        runner,
        include,
        overfull: overfull(session, &settings.main, &engine_log),
    })
}

fn sync_source_root(session: &Session, pdf: &Path) -> Result<PathBuf> {
    let metadata = pdf.with_file_name("snapshot-source.txt");
    if !metadata.is_file() {
        return Ok(session.root.clone());
    }
    let root = PathBuf::from(fs::read_to_string(metadata).map_err(describe)?);
    if !root.starts_with(session.data.join("build")) || !root.is_dir() {
        return Err("Snapshot source no longer exists. Recompile the project.".into());
    }
    Ok(root)
}

fn synctex(root: &Path, args: &[&str]) -> Result<String> {
    let result = Command::new("synctex")
        .current_dir(root)
        .env_remove("SYNCTEX_EDITOR")
        .env_remove("SYNCTEX_VIEWER")
        .args(args)
        .output()
        .map_err(|error| format!("Could not run synctex: {error}"))?;
    if !result.status.success() {
        return Err(
            "SyncTeX has no matching position. Recompile and try a line that appears in the PDF."
                .into(),
        );
    }
    Ok(String::from_utf8_lossy(&result.stdout).into_owned())
}

fn property<'a>(output: &'a str, key: &str) -> Option<&'a str> {
    output
        .lines()
        .find_map(|line| line.strip_prefix(key))
        .map(str::trim)
}

pub fn forward(
    session: &Session,
    token: &str,
    source: &str,
    line: u32,
    column: u32,
) -> Result<PdfLocation> {
    let pdf = preview_path(session, token)?;
    let root = sync_source_root(session, &pdf)?;
    let path = session.path(source, false)?;
    let path = root.join(path.strip_prefix(&session.root).map_err(describe)?);
    let output = synctex(
        &root,
        &[
            "view",
            "-i",
            &format!("{line}:{column}:{}", path.display()),
            "-o",
            &pdf.to_string_lossy(),
        ],
    )?;
    let value = |key| property(&output, key).and_then(|value| value.parse::<f64>().ok());
    let page = property(&output, "Page:")
        .and_then(|value| value.parse().ok())
        .ok_or("No PDF location for this line.")?;
    Ok(PdfLocation {
        page,
        x: value("h:").or_else(|| value("x:")).unwrap_or_default(),
        y: value("v:").or_else(|| value("y:")).unwrap_or_default(),
        width: value("W:").unwrap_or(0.0),
        height: value("H:").unwrap_or(0.0),
    })
}

pub fn backward(
    session: &Session,
    token: &str,
    page: u32,
    x: f64,
    y: f64,
) -> Result<SourceLocation> {
    if page == 0 || !x.is_finite() || !y.is_finite() {
        return Err("Invalid PDF position.".into());
    }
    let pdf = preview_path(session, token)?;
    let root = sync_source_root(session, &pdf)?;
    let output = synctex(
        &root,
        &["edit", "-o", &format!("{page}:{x}:{y}:{}", pdf.display())],
    )?;
    let path = property(&output, "Input:")
        .and_then(|value| project_file(session, value))
        .ok_or("The PDF position maps outside the project.")?;
    let line = property(&output, "Line:")
        .and_then(|value| value.parse().ok())
        .unwrap_or(1);
    let column = property(&output, "Column:")
        .and_then(|value| value.parse().ok())
        .unwrap_or(1);
    Ok(SourceLocation { path, line, column })
}
