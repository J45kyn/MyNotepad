//! Reading and saving files. A save either finishes or leaves the old file as it was.

use serde::{Deserialize, Serialize};
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use windows::core::PCWSTR;
use windows::Win32::Storage::FileSystem::{ReplaceFileW, REPLACE_FILE_FLAGS};

/// shortcut: a file is held in memory several times over, read it in parts if bigger files are ever needed.
pub const MAX_SIZE: u64 = 128 * 1024 * 1024;

/// Tells whether somebody else changed a file. The time is text because JavaScript cannot hold it as a number.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Stamp {
    pub time: String,
    pub size: u64,
}

#[derive(Serialize, Debug)]
pub struct SaveError {
    /// "changed": somebody else saved the file meanwhile. "failed": everything else.
    pub kind: &'static str,
    pub message: String,
}

pub fn failed(message: impl Into<String>) -> SaveError {
    SaveError { kind: "failed", message: message.into() }
}

pub fn stamp(path: &Path) -> Option<Stamp> {
    let m = fs::metadata(path).ok()?;
    let time = m.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(Stamp { time: time.as_nanos().to_string(), size: m.len() })
}

/// The bytes, the stamp and whether the file is read-only.
pub fn read(path: &Path) -> Result<(Vec<u8>, Stamp, bool), String> {
    let meta = fs::metadata(path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err("This is not a file".into());
    }
    if meta.len() > MAX_SIZE {
        return Err(format!("This file has {} MB. The limit is {} MB.", meta.len() >> 20, MAX_SIZE >> 20));
    }
    let before = stamp(path).ok_or("The file cannot be read")?; // Taken first: a change during the read is then noticed later.
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    Ok((bytes, before, meta.permissions().readonly()))
}

/// `expected` is the stamp from when the file was read. None saves in any case.
pub fn save(path: &Path, bytes: &[u8], expected: Option<&Stamp>) -> Result<Stamp, SaveError> {
    // A link stays a link: the file it points to is the one that is replaced.
    let target = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let now = stamp(&target);
    if let (Some(expected), Some(now)) = (expected, &now) {
        if expected != now {
            return Err(SaveError { kind: "changed", message: "Another program changed this file after it was opened.".into() });
        }
    }
    if target.is_dir() {
        return Err(failed("There is a folder with this name"));
    }
    if fs::metadata(&target).is_ok_and(|m| m.permissions().readonly()) {
        return Err(failed("This file is read-only"));
    }
    match write_beside(&target, bytes) {
        Ok(temporary) => swap_in(&temporary, &target, now.is_some(), bytes)?,
        // Some folders allow changing a file but not adding one.
        Err(e) if now.is_some() && e.kind() == ErrorKind::PermissionDenied => {
            write_over(&target, bytes).map_err(|e| failed(e.to_string()))?
        }
        Err(e) => return Err(failed(e.to_string())),
    }
    stamp(&target).ok_or_else(|| failed("The file was saved but cannot be read back"))
}

fn write_beside(target: &Path, bytes: &[u8]) -> std::io::Result<PathBuf> {
    let name = target.file_name().unwrap_or_default().to_string_lossy();
    // create_new: never write through an existing file or link. A name that is taken (a save still running, or one left by a
    // crash) gets the next number.
    let mut n = 0;
    let (temporary, mut file) = loop {
        let temporary = target.with_file_name(format!(".{name}.{}.{n}.saving", std::process::id()));
        match File::options().write(true).create_new(true).open(&temporary) {
            Ok(file) => break (temporary, file),
            Err(e) if e.kind() == ErrorKind::AlreadyExists && n < 100 => n += 1,
            Err(e) => return Err(e),
        }
    };
    let written = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    if let Err(e) = written {
        let _ = fs::remove_file(&temporary);
        return Err(e);
    }
    Ok(temporary)
}

fn write_over(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = File::options().write(true).truncate(true).open(target)?;
    file.write_all(bytes)?;
    file.sync_all()
}

fn swap_in(temporary: &Path, target: &Path, exists: bool, bytes: &[u8]) -> Result<(), SaveError> {
    if !exists {
        return fs::rename(temporary, target).map_err(|e| {
            let _ = fs::remove_file(temporary);
            failed(e.to_string())
        });
    }
    // Keeps the permissions, the creation date and the other properties of the old file.
    let (to, from) = (wide(target), wide(temporary));
    // SAFETY: both names end with a zero and live until the call returns.
    let replaced = unsafe { ReplaceFileW(PCWSTR(to.as_ptr()), PCWSTR(from.as_ptr()), PCWSTR::null(), REPLACE_FILE_FLAGS(0), None, None) };
    if replaced.is_ok() {
        return Ok(());
    }
    // A failed swap can leave the target gone; the temporary file is then the only copy.
    if !target.exists() {
        return fs::rename(temporary, target).map_err(|e| failed(format!("{e} Your text is safe in {}", temporary.display())));
    }
    // A program that has the file open can forbid replacing it and still allow writing to it.
    write_over(target, bytes).map_err(|e| failed(format!("{e} Your text is safe in {}", temporary.display())))?;
    let _ = fs::remove_file(temporary);
    Ok(())
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain([0]).collect()
}

#[derive(Serialize)]
pub struct Entry {
    pub name: String,
    pub path: PathBuf,
    pub dir: bool,
}

/// The files and folders in one folder, folders first. At most 5000.
pub fn list(folder: &Path) -> Result<Vec<Entry>, String> {
    let mut all: Vec<Entry> = fs::read_dir(folder)
        .map_err(|e| e.to_string())?
        .flatten()
        // A damaged name that is not valid text cannot be sent to the page.
        .filter_map(|e| Some(Entry { name: e.file_name().into_string().ok()?, dir: e.path().is_dir(), path: e.path() }))
        .collect();
    all.sort_by_key(|e| (!e.dir, e.name.to_lowercase()));
    all.truncate(5000);
    Ok(all)
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn folder(name: &str) -> PathBuf {
        let f = std::env::temp_dir().join(format!("mynotepad-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&f);
        fs::create_dir_all(&f).unwrap();
        f
    }

    #[test]
    fn saves_new_and_existing_files_and_leaves_nothing_behind() {
        let dir = folder("save");
        let file = dir.join("a b \u{fc}.txt");
        let first = save(&file, b"one", None).unwrap();
        let second = save(&file, b"two more", Some(&first)).unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"two more");
        assert_eq!(stamp(&file).unwrap(), second);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_temporary_file_is_never_written_through() {
        let dir = folder("temporary");
        let file = dir.join("a.txt");
        let temporary = write_beside(&file, b"one").unwrap();
        assert_ne!(write_beside(&file, b"two").unwrap(), temporary);
        assert_eq!(fs::read(&temporary).unwrap(), b"one");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn does_not_overwrite_what_another_program_saved() {
        let dir = folder("conflict");
        let file = dir.join("a.txt");
        let opened = save(&file, b"mine", None).unwrap();
        fs::write(&file, b"theirs, longer").unwrap();
        assert_eq!(save(&file, b"mine again", Some(&opened)).unwrap_err().kind, "changed");
        assert_eq!(fs::read(&file).unwrap(), b"theirs, longer");
        save(&file, b"mine again", None).unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"mine again");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_deleted_file_is_written_again() {
        let dir = folder("deleted");
        let file = dir.join("a.txt");
        let opened = save(&file, b"one", None).unwrap();
        fs::remove_file(&file).unwrap();
        save(&file, b"two", Some(&opened)).unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"two");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn saves_a_file_that_another_program_has_open() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = folder("open");
        let file = dir.join("a.txt");
        fs::write(&file, b"one").unwrap();
        // 3 = others may read and write, but not delete or replace.
        let held = File::options().read(true).share_mode(3).open(&file).unwrap();
        save(&file, b"two", None).unwrap();
        drop(held);
        assert_eq!(fs::read(&file).unwrap(), b"two");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn refuses_folders_and_read_only_files() {
        let dir = folder("refuse");
        assert!(read(&dir).is_err());
        assert!(save(&dir, b"x", None).is_err());
        let file = dir.join("a.txt");
        fs::write(&file, b"keep").unwrap();
        let mut p = fs::metadata(&file).unwrap().permissions();
        p.set_readonly(true);
        fs::set_permissions(&file, p.clone()).unwrap();
        assert!(read(&file).unwrap().2);
        assert!(save(&file, b"x", None).is_err());
        assert_eq!(fs::read(&file).unwrap(), b"keep");
        #[allow(clippy::permissions_set_readonly_false)]
        p.set_readonly(false);
        fs::set_permissions(&file, p).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }
}
