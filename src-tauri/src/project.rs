use include_dir::{Dir, include_dir};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use walkdir::{DirEntry, WalkDir};

pub type Result<T> = std::result::Result<T, String>;
pub const MAX_TEXT: u64 = 4 * 1024 * 1024;
const MAX_ARCHIVE: u64 = 1024 * 1024 * 1024;
const MAX_INDEX: u64 = 48 * 1024 * 1024;
static SAMPLE: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../examples/typography");

#[derive(Clone, Debug)]
pub struct Session {
    pub id: String,
    pub root: PathBuf,
    pub data: PathBuf,
}

pub struct Workspace {
    data: PathBuf,
    active: Mutex<Option<Session>>,
    pub builds: crate::compiler::Builds,
    pub templates: crate::templates::TemplateLibrary,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub main: String,
    pub engine: String,
    pub auto_compile: bool,
    pub halt_on_error: bool,
    pub draft: bool,
    pub shell_escape: bool,
    pub snapshots: bool,
    pub focus_includes: bool,
    pub page_target: u32,
    pub section_word_target: u32,
    pub bibliography_directory: String,
    pub lint_chktex: bool,
    pub lint_language: bool,
    pub language: String,
    pub language_tool_directory: String,
    pub figure_recipes: std::collections::BTreeMap<String, FigureRecipe>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            main: String::new(),
            engine: "pdflatex".into(),
            auto_compile: false,
            halt_on_error: false,
            draft: false,
            shell_escape: false,
            snapshots: false,
            focus_includes: false,
            page_target: 0,
            section_word_target: 0,
            bibliography_directory: String::new(),
            lint_chktex: false,
            lint_language: false,
            language: "en-US".into(),
            language_tool_directory: String::new(),
            figure_recipes: Default::default(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct FigureRecipe {
    pub script: String,
    pub args: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Recent {
    pub path: String,
    pub name: String,
}

#[derive(Serialize)]
pub struct Project {
    pub id: String,
    pub path: String,
    pub name: String,
    pub files: Vec<Entry>,
    pub settings: Settings,
    pub recent: Vec<Recent>,
}

#[derive(Serialize)]
pub struct Entry {
    pub path: String,
    pub kind: &'static str,
    pub bytes: u64,
    pub modified: String,
}

#[derive(Serialize)]
pub struct Text {
    pub text: String,
    pub revision: String,
}

#[derive(Serialize)]
pub struct IndexedFile {
    pub path: String,
    pub text: String,
    pub revision: String,
}

#[derive(Serialize)]
pub struct Index {
    pub files: Vec<IndexedFile>,
    pub truncated: bool,
}

#[derive(Deserialize)]
pub struct Edit {
    pub path: String,
    pub text: String,
    pub revision: String,
}

pub fn describe(error: impl std::fmt::Display) -> String {
    error.to_string()
}

pub fn digest(value: &[u8]) -> String {
    format!("{:x}", Sha256::digest(value))
}

pub fn now() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

pub fn atomic_write(path: &Path, contents: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or("Missing parent directory")?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent).map_err(describe)?;
    if let Ok(existing) = fs::metadata(path) {
        temporary
            .as_file()
            .set_permissions(existing.permissions())
            .map_err(describe)?;
    }
    temporary.write_all(contents).map_err(describe)?;
    temporary.as_file().sync_all().map_err(describe)?;
    temporary.persist(path).map_err(describe)?;
    Ok(())
}

pub fn write_json(path: &Path, value: &impl Serialize) -> Result<()> {
    atomic_write(path, &serde_json::to_vec_pretty(value).map_err(describe)?)
}

pub fn read_json<T: serde::de::DeserializeOwned + Default>(path: &Path) -> Result<T> {
    match fs::read(path) {
        Ok(contents) => serde_json::from_slice(&contents).map_err(describe),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(T::default()),
        Err(error) => Err(describe(error)),
    }
}

pub fn editable(path: &Path) -> bool {
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase();
    name == "makefile"
        || name == "latexmkrc"
        || name == ".latexmkrc"
        || matches!(
            path.extension()
                .and_then(|ext| ext.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase()
                .as_str(),
            "tex"
                | "bib"
                | "sty"
                | "cls"
                | "bst"
                | "dtx"
                | "ins"
                | "ltx"
                | "def"
                | "cfg"
                | "txt"
                | "md"
                | "csv"
                | "tsv"
                | "dat"
                | "tikz"
                | "lua"
                | "json"
                | "xml"
                | "yaml"
                | "yml"
                | "log"
                | "bbl"
                | "rtx"
                | "clo"
                | "xmp"
                | "pgf"
        )
}

fn label(path: &Path) -> String {
    path.file_name()
        .unwrap_or(path.as_os_str())
        .to_string_lossy()
        .into_owned()
}

pub(crate) fn visible(entry: &DirEntry) -> bool {
    entry.depth() == 0
        || !matches!(
            entry.file_name().to_str(),
            Some(".git" | ".underleaf-trash" | ".DS_Store")
        )
}

pub fn unix_path(path: &Path) -> String {
    path.components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

pub(crate) fn validate_relative(value: &str) -> Result<PathBuf> {
    let path = PathBuf::from(value);
    if value.is_empty()
        || value.contains(['\\', ':', '\0'])
        || value
            .split('/')
            .any(|part| part.is_empty() || matches!(part, "." | ".." | ".git" | ".underleaf-trash"))
        || !path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
    {
        return Err("Use a relative project path without . or .. segments.".into());
    }
    Ok(path)
}

impl Session {
    pub fn path(&self, value: &str, new: bool) -> Result<PathBuf> {
        let relative = validate_relative(value)?;
        let mut path = self.root.clone();
        let mut parts = relative.components().peekable();
        while let Some(part) = parts.next() {
            path.push(part);
            match fs::symlink_metadata(&path) {
                Ok(metadata) if metadata.is_symlink() => {
                    return Err(format!(
                        "Symbolic links cannot be edited in Underleaf: {value}"
                    ));
                }
                Ok(_) if new && parts.peek().is_none() => {
                    return Err(format!("Already exists: {value}"));
                }
                Ok(_) => {}
                Err(error)
                    if new && parts.peek().is_none() && error.kind() == io::ErrorKind::NotFound => {
                }
                Err(error) => return Err(format!("{value}: {error}")),
            }
        }
        Ok(path)
    }

    pub fn files(&self) -> Result<Vec<Entry>> {
        let mut files = Vec::new();
        for entry in WalkDir::new(&self.root)
            .min_depth(1)
            .sort_by_file_name()
            .into_iter()
            .filter_entry(visible)
        {
            let entry = entry.map_err(describe)?;
            let path = unix_path(entry.path().strip_prefix(&self.root).map_err(describe)?);
            if validate_relative(&path).is_err() {
                continue;
            }
            let metadata = entry.metadata().map_err(describe)?;
            let kind = if metadata.is_dir() {
                "dir"
            } else if !metadata.is_file() {
                "link"
            } else if editable(entry.path()) && metadata.len() <= MAX_TEXT {
                "text"
            } else {
                "asset"
            };
            let modified = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_nanos().to_string())
                .unwrap_or_default();
            files.push(Entry {
                path,
                kind,
                bytes: metadata.len(),
                modified,
            });
        }
        Ok(files)
    }

    pub fn settings(&self) -> Result<Settings> {
        let mut settings: Settings = read_json(&self.data.join("settings.json"))?;
        if settings.main.is_empty() || self.path(&settings.main, false).is_err() {
            let sources = self
                .files()?
                .into_iter()
                .filter(|file| file.kind == "text" && file.path.to_lowercase().ends_with(".tex"))
                .collect::<Vec<_>>();
            settings.main = sources
                .iter()
                .find(|f| f.path.eq_ignore_ascii_case("main.tex"))
                .or_else(|| {
                    sources.iter().find(|f| {
                        self.read_text(&f.path).is_ok_and(|text| {
                            text.text
                                .lines()
                                .any(|line| line.trim_start().starts_with("\\documentclass"))
                        })
                    })
                })
                .or_else(|| sources.first())
                .map(|file| file.path.clone())
                .unwrap_or_default();
        }
        Ok(settings)
    }

    pub fn save_settings(&self, settings: &Settings) -> Result<()> {
        if !matches!(
            settings.engine.as_str(),
            "pdflatex" | "xelatex" | "lualatex"
        ) {
            return Err("Unknown TeX engine.".into());
        }
        if !settings.main.is_empty() {
            let path = self.path(&settings.main, false)?;
            if !path.is_file()
                || !path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("tex"))
            {
                return Err("Select a .tex file as the main document.".into());
            }
        }
        write_json(&self.data.join("settings.json"), settings)
    }

    pub fn read_text(&self, value: &str) -> Result<Text> {
        let path = self.path(value, false)?;
        let file = File::open(path).map_err(describe)?;
        if !file.metadata().map_err(describe)?.is_file() {
            return Err("Select a regular text file.".into());
        }
        let mut bytes = Vec::new();
        file.take(MAX_TEXT + 1)
            .read_to_end(&mut bytes)
            .map_err(describe)?;
        if bytes.len() as u64 > MAX_TEXT {
            return Err("This file exceeds the 4 MiB editor limit.".into());
        }
        let revision = digest(&bytes);
        let text = String::from_utf8(bytes).map_err(|_| "The file is not UTF-8 encoded.")?;
        Ok(Text { text, revision })
    }

    pub fn save_text(&self, edit: Edit) -> Result<String> {
        let saved = self.read_text(&edit.path)?;
        if edit.text.len() as u64 > MAX_TEXT {
            return Err("This file exceeds the 4 MiB editor limit.".into());
        }
        if saved.revision != edit.revision && saved.text != edit.text {
            return Err(format!(
                "{} changed on disk. Reload it or keep your editor version.",
                edit.path
            ));
        }
        if saved.text != edit.text {
            atomic_write(&self.path(&edit.path, false)?, edit.text.as_bytes())?;
        }
        Ok(digest(edit.text.as_bytes()))
    }

    pub fn index(&self) -> Result<Index> {
        let mut files = Vec::new();
        let mut size = 0;
        let mut truncated = false;
        for entry in self
            .files()?
            .into_iter()
            .filter(|entry| entry.kind == "text")
        {
            if size + entry.bytes > MAX_INDEX {
                truncated = true;
                continue;
            }
            if let Ok(text) = self.read_text(&entry.path) {
                size += text.text.len() as u64;
                files.push(IndexedFile {
                    path: entry.path,
                    text: text.text,
                    revision: text.revision,
                });
            }
        }
        Ok(Index { files, truncated })
    }

    pub fn rename(&self, from: &str, to: &str) -> Result<()> {
        let mut settings = self.settings()?;
        let source = self.path(from, false)?;
        let target = self.path(to, true)?;
        fs::rename(&source, &target).map_err(describe)?;
        if settings.main == from || settings.main.starts_with(&format!("{from}/")) {
            settings.main = format!("{to}{}", &settings.main[from.len()..]);
            if let Err(error) = self.save_settings(&settings) {
                return match fs::rename(&target, &source) {
                    Ok(()) => Err(error),
                    Err(rollback) => Err(format!("{error}; could not undo the move: {rollback}")),
                };
            }
        }
        Ok(())
    }

    pub fn move_to_trash(&self, value: &str) -> Result<String> {
        let folder = self.root.join(".underleaf-trash");
        match fs::create_dir(&folder) {
            Ok(()) => {}
            Err(error)
                if error.kind() == io::ErrorKind::AlreadyExists
                    && fs::symlink_metadata(&folder).is_ok_and(|item| item.is_dir()) => {}
            Err(error) => return Err(describe(error)),
        }
        let ticket = tempfile::Builder::new()
            .prefix("item-")
            .tempdir_in(&folder)
            .map_err(describe)?;
        let source = self.path(value, false)?;
        fs::rename(source, ticket.path().join("item")).map_err(describe)?;
        Ok(label(&ticket.keep()))
    }

    pub fn restore_trash(&self, ticket: &str, value: &str) -> Result<()> {
        if ticket.len() > 32
            || !ticket.starts_with("item-")
            || !ticket
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-')
        {
            return Err("Invalid trash entry.".into());
        }
        let folder = self.root.join(".underleaf-trash").join(ticket);
        if !folder.canonicalize().is_ok_and(|path| path == folder) {
            return Err("Trash entry is unavailable.".into());
        }
        fs::rename(folder.join("item"), self.path(value, true)?).map_err(describe)?;
        let _ = fs::remove_dir(folder);
        Ok(())
    }

    pub fn export_zip(&self, destination: &str) -> Result<()> {
        let destination = Path::new(destination);
        let parent = destination.parent().ok_or("Choose a destination.")?;
        let parent = parent.canonicalize().map_err(describe)?;
        let destination = parent.join(destination.file_name().ok_or("Missing archive name.")?);
        let mut output = tempfile::NamedTempFile::new_in(parent).map_err(describe)?;
        let temporary = output.path().to_path_buf();
        let mut archive = zip::ZipWriter::new(output.as_file_mut());
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        for entry in WalkDir::new(&self.root)
            .min_depth(1)
            .into_iter()
            .filter_entry(visible)
        {
            let entry = entry.map_err(describe)?;
            if entry.path() == temporary
                || entry.path() == destination
                || entry.file_type().is_symlink()
            {
                continue;
            }
            let name = unix_path(entry.path().strip_prefix(&self.root).map_err(describe)?);
            if entry.file_type().is_dir() {
                archive.add_directory(name, options).map_err(describe)?;
            } else if entry.file_type().is_file() {
                archive.start_file(name, options).map_err(describe)?;
                io::copy(
                    &mut File::open(entry.path()).map_err(describe)?,
                    &mut archive,
                )
                .map_err(describe)?;
            }
        }
        archive.finish().map_err(describe)?;
        output.persist(destination).map_err(describe)?;
        Ok(())
    }
}

impl Workspace {
    pub fn new(data: PathBuf) -> Self {
        Self {
            templates: crate::templates::TemplateLibrary::new(data.join("templates")),
            data,
            active: Mutex::new(None),
            builds: Default::default(),
        }
    }

    pub fn session(&self, id: &str) -> Result<Session> {
        self.active
            .lock()
            .map_err(describe)?
            .as_ref()
            .filter(|session| session.id == id)
            .cloned()
            .ok_or_else(|| "The project is no longer open.".into())
    }

    pub fn open(&self, path: &Path) -> Result<Project> {
        let root = path.canonicalize().map_err(describe)?;
        if !root.is_dir() {
            return Err("Choose a project folder.".into());
        }
        let id = digest(root.to_string_lossy().as_bytes());
        let data = self.data.join("projects").join(&id);
        fs::create_dir_all(&data).map_err(describe)?;
        let session = Session { id, root, data };
        let path = session.root.to_string_lossy().into_owned();
        let name = label(&session.root);
        let files = session.files()?;
        let settings = session.settings()?;
        let mut active = self.active.lock().map_err(describe)?;
        let recent_file = self.data.join("recent.json");
        let mut recent: Vec<Recent> = read_json(&recent_file).unwrap_or_default();
        recent.retain(|entry| entry.path != path);
        recent.insert(
            0,
            Recent {
                path: path.clone(),
                name: name.clone(),
            },
        );
        recent.truncate(12);
        write_json(&recent_file, &recent)?;
        let id = session.id.clone();
        *active = Some(session);
        Ok(Project {
            id,
            path,
            name,
            files,
            settings,
            recent,
        })
    }

    pub fn startup(&self) -> Result<Project> {
        let recent: Vec<Recent> = read_json(&self.data.join("recent.json")).unwrap_or_default();
        if let Some(project) = recent
            .iter()
            .find_map(|item| self.open(Path::new(&item.path)).ok())
        {
            return Ok(project);
        }
        let sample = self.data.join("The Shape of Type");
        if !sample.exists() {
            fs::create_dir_all(&self.data).map_err(describe)?;
            let staging = tempfile::tempdir_in(&self.data).map_err(describe)?;
            SAMPLE.extract(staging.path()).map_err(describe)?;
            fs::rename(staging.path(), &sample).map_err(describe)?;
        }
        self.open(&sample)
    }

    pub fn create(&self, path: &Path, template: &str) -> Result<Project> {
        let parent = path.parent().ok_or("Choose a location.")?;
        if path.exists() {
            return Err("Choose a new folder name.".into());
        }
        let staging = tempfile::tempdir_in(parent).map_err(describe)?;
        let settings = if let Some(id) = template.strip_prefix("saved:") {
            self.templates.populate(id, staging.path())?
        } else {
            match template {
                "sample" => SAMPLE.extract(staging.path()).map_err(describe)?,
                "article" => {
                    fs::write(staging.path().join("main.tex"), ARTICLE).map_err(describe)?
                }
                "report" => fs::write(staging.path().join("main.tex"), REPORT).map_err(describe)?,
                "slides" => fs::write(staging.path().join("main.tex"), SLIDES).map_err(describe)?,
                _ => return Err("Unknown project template.".into()),
            }
            None
        };
        fs::rename(staging.path(), path).map_err(describe)?;
        let mut project = self.open(path)?;
        if let Some(settings) = settings {
            let session = self.session(&project.id)?;
            session.save_settings(&settings)?;
            project.settings = session.settings()?;
        }
        Ok(project)
    }

    pub fn import(&self, archive: &str, destination: &Path) -> Result<Project> {
        if destination.exists() {
            return Err("Choose a new folder name for the imported project.".into());
        }
        let staging = tempfile::tempdir_in(destination.parent().ok_or("Choose a location.")?)
            .map_err(describe)?;
        let extracted = extract_zip(Path::new(archive), staging.path())?;
        fs::rename(extracted, destination).map_err(describe)?;
        self.open(destination)
    }
}

pub(crate) fn extract_zip(archive: &Path, staging: &Path) -> Result<PathBuf> {
    let mut source =
        zip::ZipArchive::new(File::open(archive).map_err(describe)?).map_err(describe)?;
    if source.len() > 20_000 {
        return Err("This archive has more than 20,000 entries.".into());
    }
    let mut total = 0;
    for index in 0..source.len() {
        let item = source.by_index(index).map_err(describe)?;
        let name = item.name().trim_end_matches('/').to_owned();
        if name.split('/').next() == Some("__MACOSX")
            || name.ends_with("/.DS_Store")
            || name == ".DS_Store"
        {
            continue;
        }
        let path = validate_relative(&name)?;
        if item.is_symlink() {
            return Err(format!("The ZIP contains a symbolic link: {name}"));
        }
        total += item.size();
        if total > MAX_ARCHIVE {
            return Err("The ZIP expands beyond 1 GiB.".into());
        }
        let output = staging.join(path);
        if item.is_dir() {
            fs::create_dir_all(output).map_err(describe)?;
        } else {
            fs::create_dir_all(output.parent().ok_or("Invalid ZIP path.")?).map_err(describe)?;
            let mut file = File::options()
                .write(true)
                .create_new(true)
                .open(output)
                .map_err(describe)?;
            let size = item.size();
            if io::copy(&mut item.take(size + 1), &mut file).map_err(describe)? != size {
                return Err("Incomplete ZIP entry.".into());
            }
        }
    }
    let top = fs::read_dir(staging)
        .map_err(describe)?
        .collect::<io::Result<Vec<_>>>()
        .map_err(describe)?;
    let root = if top.len() == 1 && top[0].path().is_dir() {
        top[0].path()
    } else {
        staging.to_path_buf()
    };
    Ok(root)
}

const ARTICLE: &str = r"\documentclass[11pt]{article}
\usepackage[margin=1in]{geometry}
\usepackage{amsmath, graphicx, hyperref}

\title{Untitled article}
\author{}
\date{\today}

\begin{document}
\maketitle

\section{Introduction}
Start writing here.

\end{document}
";

const REPORT: &str = r"\documentclass[11pt]{report}
\usepackage[margin=1in]{geometry}
\usepackage{amsmath, graphicx, hyperref}

\title{Untitled report}
\author{}
\date{\today}

\begin{document}
\maketitle
\tableofcontents

\chapter{Introduction}
Start writing here.

\end{document}
";

const SLIDES: &str = r"\documentclass{beamer}
\usetheme{Madrid}

\title{Untitled presentation}
\author{}

\begin{document}
\begin{frame}
  \titlepage
\end{frame}

\begin{frame}{Introduction}
  Start writing here.
\end{frame}
\end{document}
";
