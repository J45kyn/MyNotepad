//! Find in files.

use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

const MAX_HITS: usize = 5000;
const MAX_FILE: u64 = 20 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Query {
    pub folder: PathBuf,
    pub text: String,
    pub regex: bool,
    pub match_case: bool,
    pub whole_word: bool,
    /// Such as "*.txt; *.lua". Empty means every file.
    pub files: String,
    /// Names of folders to leave out, such as ".git; node_modules".
    pub skip: String,
}

#[derive(Serialize, Debug)]
pub struct Hit {
    pub path: PathBuf,
    pub line: usize,
    /// Where the hit starts in its line, and where it starts and ends in `text`. Counted the way JavaScript counts.
    pub column: usize,
    pub from: usize,
    pub to: usize,
    pub text: String,
}

#[derive(Serialize, Debug, Default)]
pub struct Found {
    pub hits: Vec<Hit>,
    pub files: usize,
    /// There is more than fits in the list.
    pub cut: bool,
}

fn parts(list: &str) -> Vec<&str> {
    list.split([';', ',']).map(str::trim).filter(|p| !p.is_empty()).collect()
}

/// `*` and `?` as in Windows, without regard to capitals.
fn wildcard(pattern: &str) -> Result<Regex, String> {
    let text = regex::escape(pattern).replace(r"\*", ".*").replace(r"\?", ".");
    RegexBuilder::new(&format!("^{text}$")).case_insensitive(true).build().map_err(|e| e.to_string())
}

pub fn run(q: &Query, stopped: impl Fn() -> bool) -> Result<Found, String> {
    if q.text.is_empty() {
        return Err("Type what to look for".into());
    }
    if !q.folder.is_dir() {
        return Err("This folder does not exist".into());
    }
    let mut pattern = if q.regex { q.text.clone() } else { regex::escape(&q.text) };
    if q.whole_word {
        pattern = format!(r"\b(?:{pattern})\b");
    }
    let what = RegexBuilder::new(&pattern).case_insensitive(!q.match_case).build().map_err(|e| e.to_string())?;
    let wanted = parts(&q.files).into_iter().filter(|p| *p != "*.*").map(wildcard).collect::<Result<Vec<_>, _>>()?;
    let skip = parts(&q.skip);

    let mut found = Found::default();
    let walk = WalkDir::new(&q.folder).into_iter().filter_entry(|e| {
        let name = e.file_name().to_string_lossy();
        !(e.depth() > 0 && e.file_type().is_dir() && skip.iter().any(|s| name.eq_ignore_ascii_case(s)))
    });
    for entry in walk.flatten() {
        if stopped() || found.cut {
            break;
        }
        let name = entry.file_name().to_string_lossy();
        if !entry.file_type().is_file() || entry.path().to_str().is_none() || !(wanted.is_empty() || wanted.iter().any(|w| w.is_match(&name))) {
            continue;
        }
        if entry.metadata().map_or(true, |m| m.len() > MAX_FILE) {
            continue;
        }
        let before = found.hits.len();
        look_in(entry.path(), &what, &mut found);
        found.files += usize::from(found.hits.len() > before);
    }
    Ok(found)
}

fn look_in(path: &Path, what: &Regex, found: &mut Found) {
    let Ok(bytes) = std::fs::read(path) else { return };
    let Ok(file) = crate::text::decode(&bytes, None) else { return };
    if file.binary {
        return;
    }
    // Lines are counted as the editor counts them: \r\n, \n and \r all end one.
    let text = file.text.replace("\r\n", "\n").replace('\r', "\n");
    for (number, line) in text.split('\n').enumerate() {
        for m in what.find_iter(line).filter(|m| !m.is_empty()) {
            if found.hits.len() >= MAX_HITS {
                found.cut = true;
                return;
            }
            found.hits.push(cut_out(path, number + 1, line, m.start(), m.end()));
        }
    }
}

/// A line can be a whole minified file, so only the part around the hit is sent.
fn cut_out(path: &Path, number: usize, line: &str, start: usize, end: usize) -> Hit {
    let first = line[..start].char_indices().rev().nth(79).map_or(0, |(i, _)| i);
    let last = line[end..].char_indices().nth(160).map_or(line.len(), |(i, _)| end + i);
    let length = |s: &str| s.encode_utf16().count();
    let from = length(&line[first..start]);
    Hit {
        path: path.to_owned(),
        line: number,
        column: length(&line[..start]),
        from,
        to: from + length(&line[start..end]),
        text: line[first..last].to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn query(folder: &Path, text: &str) -> Query {
        Query {
            folder: folder.into(),
            text: text.into(),
            regex: false,
            match_case: false,
            whole_word: false,
            files: String::new(),
            skip: ".git".into(),
        }
    }

    #[test]
    fn finds_by_text_word_case_and_pattern() {
        let dir = crate::files::tests::folder("find");
        fs::create_dir_all(dir.join(".git")).unwrap();
        fs::write(dir.join("a.txt"), "Cat\r\nconcat cat.\r\n\u{1f600} cat").unwrap();
        fs::write(dir.join("b.lua"), b"\xFC cat").unwrap();
        fs::write(dir.join("c.bin"), b"cat\0").unwrap();
        fs::write(dir.join(".git").join("d.txt"), "cat").unwrap();
        let count = |q: &Query| run(q, || false).unwrap().hits.len();

        let mut q = query(&dir, "cat");
        assert_eq!(count(&q), 5);
        q.whole_word = true;
        assert_eq!(count(&q), 4);
        q.match_case = true;
        assert_eq!(count(&q), 3);
        q.files = "*.TXT; *.md".into();
        assert_eq!(count(&q), 2);
        assert_eq!(count(&query(&dir, "cat.")), 1, "a dot is a dot");
        let mut r = query(&dir, "^c.t$");
        r.regex = true;
        assert_eq!(count(&r), 1);
        r.text = "(".into();
        assert!(run(&r, || false).is_err());

        let hit = &run(&query(&dir, "\u{1f600} c"), || false).unwrap().hits[0];
        assert_eq!((hit.line, hit.column, hit.from, hit.to), (3, 0, 0, 4));
        assert_eq!(run(&query(&dir, "cat"), || true).unwrap().hits.len(), 0, "stopped");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn long_lines_and_long_lists_are_cut() {
        let dir = crate::files::tests::folder("long");
        fs::write(dir.join("a.txt"), format!("{}needle{}", "\u{fc}".repeat(5000), "y".repeat(5000))).unwrap();
        let hit = &run(&query(&dir, "needle"), || false).unwrap().hits[0];
        assert_eq!((hit.column, hit.from, hit.to, hit.text.chars().count()), (5000, 80, 86, 246));
        fs::write(dir.join("b.txt"), "z\n".repeat(6000)).unwrap();
        let many = run(&query(&dir, "z"), || false).unwrap();
        assert!(many.cut && many.hits.len() == MAX_HITS);
        fs::remove_dir_all(dir).unwrap();
    }
}
