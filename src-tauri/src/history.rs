use crate::project::{Result, Session, describe, now, read_json, write_json};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Snapshot {
    id: String,
    timestamp: u128,
    label: String,
    files: BTreeMap<String, String>,
}

fn snapshots(session: &Session) -> Result<Vec<Snapshot>> {
    read_json(&session.data.join("history.json"))
}

pub fn list(session: &Session) -> Result<Vec<Snapshot>> {
    snapshots(session)
}

pub fn checkpoint(session: &Session, label: String) -> Result<Vec<Snapshot>> {
    let mut history = snapshots(session)?;
    let index = session.index()?;
    let files = index
        .files
        .iter()
        .map(|file| (file.path.clone(), file.revision.clone()))
        .collect::<BTreeMap<_, _>>();
    if label.is_empty() && history.first().is_some_and(|last| last.files == files) {
        return Ok(history);
    }
    let blobs = session.data.join("blobs");
    fs::create_dir_all(&blobs).map_err(describe)?;
    for item in index.files {
        let path = blobs.join(&item.revision);
        if !path.exists() {
            crate::project::atomic_write(&path, item.text.as_bytes())?;
        }
    }
    let timestamp = now();
    history.insert(
        0,
        Snapshot {
            id: format!("{timestamp}-{}", history.len()),
            timestamp,
            label,
            files,
        },
    );
    let mut automatic = 0;
    history.retain(|snapshot| {
        if snapshot.label.is_empty() {
            automatic += 1;
        }
        !snapshot.label.is_empty() || automatic <= 120
    });
    write_json(&session.data.join("history.json"), &history)?;
    let live = history
        .iter()
        .flat_map(|snapshot| snapshot.files.values())
        .collect::<HashSet<_>>();
    for file in fs::read_dir(blobs).map_err(describe)?.flatten() {
        let filename = file.file_name().to_string_lossy().into_owned();
        if !live.contains(&filename) {
            let _ = fs::remove_file(file.path());
        }
    }
    Ok(history)
}

pub fn version(session: &Session, id: &str, path: &str) -> Result<String> {
    let history = snapshots(session)?;
    let snapshot = history
        .iter()
        .find(|snapshot| snapshot.id == id)
        .ok_or("Checkpoint missing.")?;
    let revision = snapshot
        .files
        .get(path)
        .ok_or("The file was not in this checkpoint.")?;
    if revision.len() != 64 || !revision.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Invalid history revision.".into());
    }
    fs::read_to_string(session.data.join("blobs").join(revision)).map_err(describe)
}
