#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod authoring;
mod compiler;
mod history;
mod project;
mod templates;

use project::{Edit, Entry, Index, Project, Result, Settings, Text, Workspace, describe};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Mutex;
use tauri::{Manager, State, ipc::Response};

struct SnapshotLock(Mutex<()>);
struct ProjectWatcher(Mutex<Option<notify::RecommendedWatcher>>);
struct FragmentLock(Mutex<()>);
struct BatchLock(Mutex<()>);
struct LanguageTool(Mutex<authoring::LanguageServer>);

#[tauri::command]
async fn startup(window: tauri::Window) -> Result<Project> {
    background(move || window.state::<Workspace>().startup()).await
}

async fn background<T: Send + 'static>(
    task: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(describe)?
}

#[tauri::command]
async fn open_project(window: tauri::Window, path: String) -> Result<Project> {
    background(move || window.state::<Workspace>().open(Path::new(&path))).await
}

#[tauri::command]
async fn new_project(window: tauri::Window, path: String, template: String) -> Result<Project> {
    background(move || {
        window
            .state::<Workspace>()
            .create(Path::new(&path), &template)
    })
    .await
}

#[tauri::command]
async fn import_project(
    window: tauri::Window,
    archive: String,
    destination: String,
) -> Result<Project> {
    background(move || {
        window
            .state::<Workspace>()
            .import(&archive, Path::new(&destination))
    })
    .await
}

#[tauri::command]
async fn export_project(window: tauri::Window, id: String, destination: String) -> Result<()> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || session.export_zip(&destination)).await
}

#[tauri::command]
async fn list_files(window: tauri::Window, id: String) -> Result<Vec<Entry>> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || session.files()).await
}

#[tauri::command]
async fn source_index(window: tauri::Window, id: String) -> Result<Index> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || session.index()).await
}

#[tauri::command]
fn read_text(state: State<'_, Workspace>, id: String, path: String) -> Result<Text> {
    state.session(&id)?.read_text(&path)
}

#[tauri::command]
fn save_text(state: State<'_, Workspace>, id: String, edit: Edit) -> Result<String> {
    state.session(&id)?.save_text(edit)
}

#[tauri::command]
fn create_entry(
    state: State<'_, Workspace>,
    id: String,
    path: String,
    directory: bool,
) -> Result<()> {
    let target = state.session(&id)?.path(&path, true)?;
    if directory {
        fs::create_dir(target).map_err(describe)
    } else {
        File::options()
            .write(true)
            .create_new(true)
            .open(target)
            .map(|_| ())
            .map_err(describe)
    }
}

#[tauri::command]
fn rename_entry(state: State<'_, Workspace>, id: String, from: String, to: String) -> Result<()> {
    state.session(&id)?.rename(&from, &to)
}

#[tauri::command]
fn trash_entry(state: State<'_, Workspace>, id: String, path: String) -> Result<String> {
    state.session(&id)?.move_to_trash(&path)
}

#[tauri::command]
fn restore_entry(
    state: State<'_, Workspace>,
    id: String,
    path: String,
    ticket: String,
) -> Result<()> {
    state.session(&id)?.restore_trash(&ticket, &path)
}

#[tauri::command]
async fn import_files(
    window: tauri::Window,
    id: String,
    files: Vec<String>,
    directory: String,
) -> Result<Vec<String>> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || {
        let mut staged = Vec::new();
        for source in files {
            let source = Path::new(&source);
            let name = source
                .file_name()
                .ok_or("Invalid file name.")?
                .to_string_lossy();
            let relative = if directory.is_empty() {
                name.into_owned()
            } else {
                format!("{directory}/{name}")
            };
            if staged.iter().any(|(path, _, _)| path == &relative) {
                return Err(format!("Duplicate file name: {relative}"));
            }
            let target = session.path(&relative, true)?;
            let mut input = fs::File::open(source).map_err(describe)?;
            if !input.metadata().map_err(describe)?.is_file() {
                return Err("Choose regular files to import.".into());
            }
            let mut temporary =
                tempfile::NamedTempFile::new_in(target.parent().ok_or("Invalid destination.")?)
                    .map_err(describe)?;
            std::io::copy(&mut input, &mut temporary).map_err(describe)?;
            staged.push((relative, target, temporary));
        }
        let mut imported = Vec::new();
        for (relative, target, temporary) in staged {
            if let Err(error) = temporary.persist_noclobber(target) {
                return Err(format!(
                    "Imported {} files before an error: {error}",
                    imported.len()
                ));
            }
            imported.push(relative);
        }
        Ok(imported)
    })
    .await
}

#[tauri::command]
async fn read_asset(window: tauri::Window, id: String, path: String) -> Result<Response> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || file_response(&session.path(&path, false)?, 64 * 1024 * 1024)).await
}

fn file_response(path: &Path, max: u64) -> Result<Response> {
    let file = File::open(path).map_err(describe)?;
    if !file.metadata().map_err(describe)?.is_file() {
        return Err("Choose a regular file.".into());
    }
    let mut bytes = Vec::new();
    file.take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(describe)?;
    if bytes.len() as u64 > max {
        return Err("This file exceeds the preview size limit.".into());
    }
    Ok(Response::new(bytes))
}

#[tauri::command]
fn save_settings(state: State<'_, Workspace>, id: String, settings: Settings) -> Result<Settings> {
    let session = state.session(&id)?;
    session.save_settings(&settings)?;
    session.settings()
}

#[tauri::command]
async fn compile(
    window: tauri::Window,
    id: String,
    clean: bool,
    options: Option<compiler::BuildOptions>,
) -> Result<compiler::Build> {
    let state = window.state::<Workspace>();
    let session = state.session(&id)?;
    let builds = state.builds.clone();
    background(move || compiler::compile(&session, &builds, clean, options.unwrap_or_default()))
        .await
}

#[tauri::command]
fn cancel_compile(state: State<'_, Workspace>, id: String) -> Result<()> {
    state.session(&id)?;
    state.builds.cancel(&id)
}

#[tauri::command]
async fn preview_pdf(window: tauri::Window, id: String, token: String) -> Result<Response> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || {
        file_response(
            &compiler::preview_path(&session, &token)?,
            128 * 1024 * 1024,
        )
    })
    .await
}

#[tauri::command]
async fn export_pdf(
    window: tauri::Window,
    id: String,
    token: String,
    destination: String,
) -> Result<()> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || {
        copy_out(
            &compiler::preview_path(&session, &token)?,
            Path::new(&destination),
        )
    })
    .await
}

#[tauri::command]
async fn export_output(
    window: tauri::Window,
    id: String,
    name: String,
    destination: String,
    cache_key: Option<String>,
) -> Result<()> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || {
        copy_out(
            &compiler::output_path(&session, &name, cache_key.as_deref())?,
            Path::new(&destination),
        )
    })
    .await
}

fn copy_out(source: &Path, destination: &Path) -> Result<()> {
    let mut input = File::open(source).map_err(describe)?;
    let mut temporary =
        tempfile::NamedTempFile::new_in(destination.parent().ok_or("Choose a destination.")?)
            .map_err(describe)?;
    std::io::copy(&mut input, &mut temporary).map_err(describe)?;
    temporary.flush().map_err(describe)?;
    temporary.persist(destination).map_err(describe)?;
    Ok(())
}

#[tauri::command]
async fn sync_forward(
    window: tauri::Window,
    id: String,
    token: String,
    source: String,
    line: u32,
    column: u32,
) -> Result<compiler::PdfLocation> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || compiler::forward(&session, &token, &source, line, column)).await
}

#[tauri::command]
async fn sync_backward(
    window: tauri::Window,
    id: String,
    token: String,
    page: u32,
    x: f64,
    y: f64,
) -> Result<compiler::SourceLocation> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || compiler::backward(&session, &token, page, x, y)).await
}

#[tauri::command]
async fn checkpoint(
    window: tauri::Window,
    id: String,
    label: String,
) -> Result<Vec<history::Snapshot>> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || {
        let lock = window.state::<SnapshotLock>();
        let _guard = lock.inner().0.lock().map_err(describe)?;
        history::checkpoint(&session, label)
    })
    .await
}

#[tauri::command]
async fn history_list(window: tauri::Window, id: String) -> Result<Vec<history::Snapshot>> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || history::list(&session)).await
}

#[tauri::command]
async fn history_file(
    window: tauri::Window,
    id: String,
    snapshot: String,
    path: String,
) -> Result<String> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || history::version(&session, &snapshot, &path)).await
}

#[tauri::command]
async fn template_list(window: tauri::Window) -> Result<Vec<templates::Template>> {
    background(move || window.state::<Workspace>().templates.list()).await
}

#[tauri::command]
async fn template_save(
    window: tauri::Window,
    id: String,
    name: String,
) -> Result<templates::Template> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || window.state::<Workspace>().templates.save(&session, name)).await
}

#[tauri::command]
async fn template_import(
    window: tauri::Window,
    archive: String,
    name: String,
) -> Result<templates::Template> {
    background(move || {
        window
            .state::<Workspace>()
            .templates
            .import(Path::new(&archive), name)
    })
    .await
}

#[tauri::command]
async fn template_apply(
    window: tauri::Window,
    id: String,
    template: String,
    path: String,
) -> Result<()> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || {
        window
            .state::<Workspace>()
            .templates
            .apply_as_folder(&session, &template, &path)
    })
    .await
}

#[tauri::command]
async fn template_remove(window: tauri::Window, template: String) -> Result<()> {
    background(move || window.state::<Workspace>().templates.remove(&template)).await
}

#[tauri::command]
fn watch_project(window: tauri::Window, id: String) -> Result<()> {
    let session = window.state::<Workspace>().session(&id)?;
    let watcher = authoring::watch(&session, window.clone())?;
    *window
        .state::<ProjectWatcher>()
        .0
        .lock()
        .map_err(describe)? = Some(watcher);
    Ok(())
}

#[tauri::command]
async fn save_batch(
    window: tauri::Window,
    id: String,
    edits: Vec<Edit>,
) -> Result<std::collections::BTreeMap<String, String>> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || {
        let lock = window.state::<BatchLock>();
        let _guard = lock.inner().0.lock().map_err(describe)?;
        authoring::save_batch(&session, edits)
    })
    .await
}

#[tauri::command]
async fn save_figure(window: tauri::Window, id: String, bytes: Vec<u8>) -> Result<String> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || authoring::save_figure(&session, bytes)).await
}

#[tauri::command]
async fn open_reference_pdf(
    window: tauri::Window,
    id: String,
    candidates: Vec<String>,
) -> Result<()> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || authoring::open_reference_pdf(&session, candidates)).await
}

#[tauri::command]
async fn regenerate_figure(
    window: tauri::Window,
    id: String,
    path: String,
) -> Result<authoring::ToolResult> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || authoring::regenerate(&session, &path)).await
}

#[tauri::command]
async fn chktex(
    window: tauri::Window,
    id: String,
    path: String,
    source: String,
) -> Result<authoring::ToolResult> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || authoring::chktex(&session, &path, &source)).await
}

#[tauri::command]
async fn language_tool(
    window: tauri::Window,
    id: String,
    text: String,
    language: String,
) -> Result<serde_json::Value> {
    let settings = window.state::<Workspace>().session(&id)?.settings()?;
    background(move || {
        if let Ok(value) = authoring::language_tool(&text, &language) {
            return Ok(value);
        }
        if settings.language_tool_directory.is_empty() {
            return Err("Set a local LanguageTool installation in Settings, or start a local server on port 8081.".into());
        }
        let local = window.state::<LanguageTool>();
        local.inner().0.lock().map_err(describe)?.start(Path::new(&settings.language_tool_directory))?;
        for _attempt in 0..15 {
            std::thread::sleep(std::time::Duration::from_millis(300));
            if let Ok(value) = authoring::language_tool(&text, &language) {
                return Ok(value);
            }
        }
        Err("LanguageTool could not check this text. Check the Java installation and language in Settings.".into())
    }).await
}

#[tauri::command]
async fn render_fragment(
    window: tauri::Window,
    id: String,
    preamble: String,
    body: String,
    names: Vec<String>,
) -> Result<authoring::Fragment> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || {
        let lock = window.state::<FragmentLock>();
        let _guard = lock.inner().0.lock().map_err(describe)?;
        authoring::fragment(&session, &preamble, &body, names)
    })
    .await
}

#[tauri::command]
async fn fragment_pdf(window: tauri::Window, id: String, token: String) -> Result<Response> {
    let session = window.state::<Workspace>().session(&id)?;
    background(move || {
        file_response(
            &authoring::fragment_path(&session, &token)?,
            24 * 1024 * 1024,
        )
    })
    .await
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(SnapshotLock(Mutex::new(())))
        .manage(ProjectWatcher(Mutex::new(None)))
        .manage(FragmentLock(Mutex::new(())))
        .manage(BatchLock(Mutex::new(())))
        .manage(LanguageTool(Mutex::new(
            authoring::LanguageServer::default(),
        )))
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            app.manage(Workspace::new(data));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            startup,
            open_project,
            new_project,
            import_project,
            export_project,
            list_files,
            source_index,
            read_text,
            save_text,
            create_entry,
            rename_entry,
            trash_entry,
            restore_entry,
            import_files,
            read_asset,
            save_settings,
            compile,
            cancel_compile,
            preview_pdf,
            export_pdf,
            export_output,
            sync_forward,
            sync_backward,
            checkpoint,
            history_list,
            history_file,
            template_list,
            template_save,
            template_import,
            template_apply,
            template_remove,
            watch_project,
            save_batch,
            save_figure,
            open_reference_pdf,
            regenerate_figure,
            chktex,
            language_tool,
            render_fragment,
            fragment_pdf
        ])
        .run(tauri::generate_context!())
        .expect("Could not start Underleaf");
}
