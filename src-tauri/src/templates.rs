use crate::project::{
    Result, Session, Settings, describe, extract_zip, now, unix_path, validate_relative, visible,
    write_json,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    pub id: String,
    pub name: String,
    pub source: String,
    pub timestamp: u128,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<Settings>,
}

pub struct TemplateLibrary {
    folder: PathBuf,
}

impl TemplateLibrary {
    pub fn new(folder: PathBuf) -> Self {
        Self { folder }
    }

    fn item_path(&self, id: &str) -> Result<PathBuf> {
        if id.len() > 40
            || !id.starts_with("template-")
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        {
            return Err("Invalid template identifier.".into());
        }
        Ok(self.folder.join(id))
    }

    fn get(&self, id: &str) -> Result<Template> {
        let path = self.item_path(id)?.join("template.json");
        serde_json::from_slice(&fs::read(path).map_err(describe)?).map_err(describe)
    }

    pub fn list(&self) -> Result<Vec<Template>> {
        fs::create_dir_all(&self.folder).map_err(describe)?;
        let mut items = fs::read_dir(&self.folder)
            .map_err(describe)?
            .flatten()
            .filter_map(|entry| self.get(&entry.file_name().to_string_lossy()).ok())
            .collect::<Vec<_>>();
        items.sort_by(|left, right| {
            left.name
                .to_lowercase()
                .cmp(&right.name.to_lowercase())
                .then_with(|| left.timestamp.cmp(&right.timestamp))
        });
        Ok(items)
    }

    fn staging(&self) -> Result<tempfile::TempDir> {
        fs::create_dir_all(&self.folder).map_err(describe)?;
        tempfile::Builder::new()
            .prefix("template-")
            .tempdir_in(&self.folder)
            .map_err(describe)
    }

    fn finish(
        &self,
        staging: tempfile::TempDir,
        name: String,
        source: &str,
        settings: Option<Settings>,
    ) -> Result<Template> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 100 {
            return Err("Enter a template name between 1 and 100 characters.".into());
        }
        let id = staging
            .path()
            .file_name()
            .ok_or("Missing template identifier.")?
            .to_string_lossy()
            .into_owned();
        let item = Template {
            id,
            name: name.into(),
            source: source.into(),
            timestamp: now(),
            settings,
        };
        write_json(&staging.path().join("template.json"), &item)?;
        let _ = staging.keep();
        Ok(item)
    }

    pub fn save(&self, session: &Session, name: String) -> Result<Template> {
        let staging = self.staging()?;
        let files = staging.path().join("files");
        copy_tree(&session.root, &files, &self.folder)?;
        let mut settings = session.settings()?;
        // A template can carry an engine choice, while shell escape remains a per-project decision.
        settings.shell_escape = false;
        self.finish(staging, name, "project", Some(settings))
    }

    pub fn import(&self, archive: &Path, name: String) -> Result<Template> {
        let staging = self.staging()?;
        let extracted = staging.path().join("extracted");
        fs::create_dir(&extracted).map_err(describe)?;
        let root = extract_zip(archive, &extracted)?;
        if fs::read_dir(&root).map_err(describe)?.next().is_none() {
            return Err("The template ZIP is empty.".into());
        }
        fs::rename(root, staging.path().join("files")).map_err(describe)?;
        if extracted.exists() {
            fs::remove_dir(&extracted).map_err(describe)?;
        }
        self.finish(staging, name, "zip", None)
    }

    pub fn populate(&self, id: &str, destination: &Path) -> Result<Option<Settings>> {
        let item = self.get(id)?;
        copy_tree(&self.item_path(id)?.join("files"), destination, destination)?;
        Ok(item.settings)
    }

    pub fn apply_as_folder(&self, session: &Session, id: &str, path: &str) -> Result<()> {
        let destination = session.path(path, true)?;
        let staging =
            tempfile::tempdir_in(destination.parent().ok_or("Missing destination folder.")?)
                .map_err(describe)?;
        self.populate(id, staging.path())?;
        fs::rename(staging.path(), destination).map_err(describe)?;
        Ok(())
    }

    pub fn remove(&self, id: &str) -> Result<()> {
        self.get(id)?;
        fs::remove_dir_all(self.item_path(id)?).map_err(describe)
    }
}

fn copy_tree(source: &Path, destination: &Path, excluded: &Path) -> Result<()> {
    fs::create_dir_all(destination).map_err(describe)?;
    for entry in WalkDir::new(source)
        .min_depth(1)
        .into_iter()
        .filter_entry(|entry| visible(entry) && !entry.path().starts_with(excluded))
    {
        let entry = entry.map_err(describe)?;
        let relative = entry.path().strip_prefix(source).map_err(describe)?;
        let relative = validate_relative(&unix_path(relative))?;
        let target = destination.join(relative);
        if entry.file_type().is_dir() {
            fs::create_dir(target).map_err(describe)?;
        } else if entry.file_type().is_file() {
            fs::copy(entry.path(), target).map_err(describe)?;
        }
    }
    Ok(())
}
