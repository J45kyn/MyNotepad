//! What was open last time, and the text of tabs that were never saved.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

fn session_file(data: &Path) -> PathBuf {
    data.join("session.json")
}

fn backup_folder(data: &Path) -> PathBuf {
    data.join("unsaved")
}

/// The name of a backup comes from the page, so it may only be letters, digits and dashes.
fn backup_file(data: &Path, id: &str) -> Result<PathBuf, String> {
    let fine = !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    fine.then(|| backup_folder(data).join(format!("{id}.txt"))).ok_or_else(|| format!("Bad tab name: {id}"))
}

fn write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    crate::files::save(path, bytes, None).map(|_| ()).map_err(|e| e.message)
}

/// `unsaved`: the text of tabs that changed since the last call. `keep`: every tab that still has unsaved text.
/// New text goes first and old text is deleted last, so a crash in between loses nothing.
pub fn save(data: &Path, session: &str, unsaved: &HashMap<String, String>, keep: &[String]) -> Result<(), String> {
    serde_json::from_str::<serde_json::Value>(session).map_err(|e| e.to_string())?;
    fs::create_dir_all(backup_folder(data)).map_err(|e| e.to_string())?;
    for (id, text) in unsaved {
        write(&backup_file(data, id)?, text.as_bytes())?;
    }
    write(&session_file(data), session.as_bytes())?;
    for old in fs::read_dir(backup_folder(data)).map_err(|e| e.to_string())?.flatten() {
        let path = old.path();
        let id = path.file_stem().unwrap_or_default().to_string_lossy();
        if path.extension().is_some_and(|e| e == "txt") && !keep.iter().any(|k| *k == id) {
            let _ = fs::remove_file(&path);
        }
    }
    Ok(())
}

pub struct Loaded {
    pub session: Option<String>,
    /// Where the unsaved texts were put when the session itself could not be read.
    pub rescued: Option<PathBuf>,
}

pub fn load(data: &Path) -> Result<Loaded, String> {
    if let Ok(text) = fs::read_to_string(session_file(data)) {
        if serde_json::from_str::<serde_json::Value>(&text).is_ok_and(|v| v.is_object()) {
            return Ok(Loaded { session: Some(text), rescued: None });
        }
    }
    // Without a readable session the next save would delete the unsaved texts as left over. Move them out of its way.
    if !fs::read_dir(backup_folder(data)).is_ok_and(|mut d| d.next().is_some()) {
        return Ok(Loaded { session: None, rescued: None });
    }
    let seconds = std::time::UNIX_EPOCH.elapsed().map_or(0, |t| t.as_secs());
    let to = data.join(format!("rescued-{seconds}"));
    // If this fails the page must not store anything, see above.
    fs::rename(backup_folder(data), &to).map_err(|e| format!("{}: {e}", backup_folder(data).display()))?;
    Ok(Loaded { session: None, rescued: Some(to) })
}

pub fn unsaved_text(data: &Path, id: &str) -> Result<String, String> {
    fs::read_to_string(backup_file(data, id)?).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::tests::folder;

    fn texts(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    #[test]
    fn unsaved_text_survives_and_closed_tabs_are_cleaned_up() {
        let data = folder("session");
        save(&data, "{}", &texts(&[("a", "one"), ("b", "two")]), &["a".into(), "b".into()]).unwrap();
        save(&data, r#"{"x":1}"#, &texts(&[("a", "one more")]), &["a".into()]).unwrap();
        assert_eq!(load(&data).unwrap().session.as_deref(), Some(r#"{"x":1}"#));
        assert_eq!(unsaved_text(&data, "a").unwrap(), "one more");
        assert!(unsaved_text(&data, "b").is_err());
        fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn a_damaged_session_does_not_cost_the_unsaved_text() {
        let data = folder("damaged");
        save(&data, "{}", &texts(&[("a", "precious")]), &["a".into()]).unwrap();
        fs::write(session_file(&data), "{ broken").unwrap();
        let loaded = load(&data).unwrap();
        assert!(loaded.session.is_none());
        save(&data, "{}", &HashMap::new(), &[]).unwrap();
        assert_eq!(fs::read_to_string(loaded.rescued.unwrap().join("a.txt")).unwrap(), "precious");
        fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn tab_names_cannot_leave_the_folder() {
        let data = folder("names");
        for bad in ["", "..\\x", "a/b", "C:x", "a.b", "a\0"] {
            assert!(save(&data, "{}", &texts(&[(bad, "x")]), &[]).is_err(), "{bad}");
        }
        assert!(save(&data, "not json", &HashMap::new(), &[]).is_err());
        fs::remove_dir_all(data).unwrap();
    }
}
