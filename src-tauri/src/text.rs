//! Bytes to text and back, without changing anything the user did not change.

use encoding_rs::Encoding;
use serde::Serialize;

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Decoded {
    pub text: String,
    /// "utf-8", "utf-8-bom", "utf-16le", "utf-16be" or a name from `OLD_ENCODINGS`.
    pub encoding: String,
    /// "crlf", "lf" or "cr": the line ending that is used most.
    pub eol: &'static str,
    /// The file uses more than one kind of line ending. Saving makes them all the same.
    pub mixed_eol: bool,
    /// Some bytes have no meaning in this encoding, so saving would destroy them.
    pub lossy: bool,
    /// Holds zero bytes: a program, a picture or the like.
    pub binary: bool,
}

/// The encodings from before Unicode that can be chosen.
const OLD_ENCODINGS: &[&str] = &[
    "windows-1250", "windows-1251", "windows-1252", "windows-1253", "windows-1254", "windows-1255", "windows-1256",
    "windows-1257", "windows-1258", "windows-874", "iso-8859-2", "iso-8859-15", "koi8-r", "ibm866", "shift_jis",
    "euc-jp", "gb18030", "big5", "euc-kr",
];

fn old_encoding(name: &str) -> Option<&'static Encoding> {
    OLD_ENCODINGS.contains(&name).then(|| Encoding::for_label(name.as_bytes())).flatten()
}

/// What Windows calls ANSI: the old encoding that belongs to the language of this PC.
fn ansi() -> &'static str {
    // SAFETY: takes nothing and cannot fail.
    match unsafe { windows::Win32::Globalization::GetACP() } {
        1250 => "windows-1250",
        1251 => "windows-1251",
        1253 => "windows-1253",
        1254 => "windows-1254",
        1255 => "windows-1255",
        1256 => "windows-1256",
        1257 => "windows-1257",
        1258 => "windows-1258",
        874 => "windows-874",
        932 => "shift_jis",
        936 => "gb18030",
        949 => "euc-kr",
        950 => "big5",
        _ => "windows-1252",
    }
}

fn utf16(bytes: &[u8], big: bool) -> (String, bool) {
    let units = bytes.chunks_exact(2).map(|b| if big { u16::from_be_bytes([b[0], b[1]]) } else { u16::from_le_bytes([b[0], b[1]]) });
    let mut lossy = bytes.len() % 2 != 0;
    let text = char::decode_utf16(units)
        .map(|c| {
            c.unwrap_or_else(|_| {
                lossy = true;
                char::REPLACEMENT_CHARACTER
            })
        })
        .collect();
    (text, lossy)
}

/// `forced` is the encoding the user picked. Without it the encoding is worked out from the bytes.
pub fn decode(bytes: &[u8], forced: Option<&str>) -> Result<Decoded, String> {
    let bom = match bytes {
        [0xEF, 0xBB, 0xBF, ..] => Some(("utf-8-bom", 3)),
        [0xFF, 0xFE, ..] => Some(("utf-16le", 2)),
        [0xFE, 0xFF, ..] => Some(("utf-16be", 2)),
        _ => None,
    };
    let name = match (forced, bom) {
        (Some(f), _) => f,
        (None, Some((name, _))) => name,
        (None, None) if std::str::from_utf8(bytes).is_ok() => "utf-8",
        (None, None) => ansi(),
    };
    let body = match bom {
        Some((found, length)) if found == name || (found == "utf-8-bom" && name == "utf-8") => &bytes[length..],
        _ => bytes,
    };
    let (text, lossy) = match name {
        "utf-8" | "utf-8-bom" => match std::str::from_utf8(body) {
            Ok(t) => (t.to_owned(), false),
            Err(_) => (String::from_utf8_lossy(body).into_owned(), true),
        },
        "utf-16le" => utf16(body, false),
        "utf-16be" => utf16(body, true),
        old => {
            let encoding = old_encoding(old).ok_or_else(|| format!("Unknown encoding: {old}"))?;
            let (text, errors) = encoding.decode_without_bom_handling(body);
            // Some Asian encodings have two codes for one character. Saving would pick the other one.
            let changes = encoding.encode(&text).0 != body;
            (text.into_owned(), errors || changes)
        }
    };
    let (eol, mixed_eol) = line_ending(&text);
    let binary = text.contains('\0');
    Ok(Decoded { text, encoding: name.to_owned(), eol, mixed_eol, lossy, binary })
}

fn line_ending(text: &str) -> (&'static str, bool) {
    let (mut crlf, mut lf, mut cr) = (0usize, 0usize, 0usize);
    let mut after_cr = false;
    for b in text.bytes() {
        match b {
            b'\n' if after_cr => {
                crlf += 1;
                cr -= 1;
            }
            b'\n' => lf += 1,
            b'\r' => cr += 1,
            _ => {}
        }
        after_cr = b == b'\r';
    }
    let most = crlf.max(lf).max(cr);
    let name = if most == crlf {
        "crlf"
    } else if most == lf {
        "lf"
    } else {
        "cr"
    };
    (name, most != crlf + lf + cr)
}

/// `text` has `\n` between its lines. Fails instead of replacing a character the encoding does not have.
pub fn encode(text: &str, encoding: &str, eol: &str) -> Result<Vec<u8>, String> {
    let text = match eol {
        "lf" => text.to_owned(),
        "cr" => text.replace('\n', "\r"),
        _ => text.replace('\n', "\r\n"),
    };
    Ok(match encoding {
        "utf-8" => text.into_bytes(),
        "utf-8-bom" => [&[0xEF, 0xBB, 0xBF], text.as_bytes()].concat(),
        "utf-16le" => [0xFF, 0xFE].into_iter().chain(text.encode_utf16().flat_map(u16::to_le_bytes)).collect(),
        "utf-16be" => [0xFE, 0xFF].into_iter().chain(text.encode_utf16().flat_map(u16::to_be_bytes)).collect(),
        old => {
            let target = old_encoding(old).ok_or_else(|| format!("Unknown encoding: {old}"))?;
            let (bytes, _, missing) = target.encode(&text);
            if missing {
                let (line, c) = first_missing(&text, target);
                return Err(format!("Line {line} has '{c}', which {old} cannot store. Choose UTF-8 in the Encoding menu and save again."));
            }
            bytes.into_owned()
        }
    })
}

fn first_missing(text: &str, target: &'static Encoding) -> (usize, char) {
    let mut line = 1;
    let mut buffer = [0; 4];
    for c in text.chars() {
        if c == '\n' {
            line += 1;
        }
        if target.encode(c.encode_utf8(&mut buffer)).2 {
            return (line, c);
        }
    }
    (line, '?')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_character_with_two_codes_is_not_changed_silently() {
        assert!(decode(&[0xED, 0x40], Some("shift_jis")).unwrap().lossy); // Saved as FA 5C.
        assert!(!decode(&[0xFA, 0x5C], Some("shift_jis")).unwrap().lossy);
    }

    /// What the editor does: it splits the text into lines and gives it back with `\n`.
    fn round_trip(bytes: &[u8], forced: Option<&str>) -> Vec<u8> {
        let d = decode(bytes, forced).unwrap();
        assert!(!d.lossy && !d.mixed_eol, "{d:?}");
        encode(&d.text.replace("\r\n", "\n").replace('\r', "\n"), &d.encoding, d.eol).unwrap()
    }

    #[test]
    fn files_come_back_byte_for_byte() {
        let files: &[(&[u8], &str)] = &[
            (b"", "utf-8"),
            (b"one\r\ntwo\r\n", "utf-8"),
            (b"one\ntwo", "utf-8"),
            (b"one\rtwo\r", "utf-8"),
            ("gr\u{fc}n \u{1f600}\n".as_bytes(), "utf-8"),
            (b"\xEF\xBB\xBFwith mark\r\n", "utf-8-bom"),
            (b"\xFF\xFEa\0\r\0\n\0\x3d\xd8\x00\xde", "utf-16le"),
            (b"\xFE\xFF\0a\0\n\0b", "utf-16be"),
        ];
        for (bytes, encoding) in files {
            assert_eq!(decode(bytes, None).unwrap().encoding, *encoding);
            assert_eq!(round_trip(bytes, None), *bytes, "{encoding}");
        }
        assert_eq!(round_trip(b"gr\xFCn\r\n", Some("windows-1252")), b"gr\xFCn\r\n");
        assert_eq!(round_trip(b"\x93\xFA\x96\x7B\n", Some("shift_jis")), b"\x93\xFA\x96\x7B\n");
        // Every byte of the usual ANSI encoding survives, even the five without a letter.
        let all: Vec<u8> = (1..=255u8).filter(|b| *b != b'\r' && *b != b'\n').collect();
        assert_eq!(round_trip(&all, Some("windows-1252")), all);
    }

    #[test]
    fn old_bytes_are_not_mistaken_for_utf8() {
        assert_ne!(decode(b"gr\xFCn", None).unwrap().encoding, "utf-8");
    }

    #[test]
    fn damage_is_noticed_before_saving() {
        assert!(decode(b"gr\xFCn", Some("utf-8")).unwrap().lossy);
        assert!(decode(b"\xFF\xFEa\0b", None).unwrap().lossy, "half a character at the end");
        assert!(decode(b"\xFF\xFE\x3d\xd8a\0", None).unwrap().lossy, "half a pair");
        assert!(decode(b"MZ\0\0", None).unwrap().binary);
        assert!(decode(b"a", Some("nonsense")).is_err());
    }

    #[test]
    fn a_character_that_does_not_fit_stops_the_save() {
        let error = encode("one\ntwo \u{1f600}", "windows-1252", "crlf").unwrap_err();
        assert!(error.contains("Line 2") && error.contains('\u{1f600}'), "{error}");
    }

    #[test]
    fn mixed_line_endings_are_reported() {
        let d = decode(b"a\r\nb\r\nc\n", None).unwrap();
        assert_eq!((d.eol, d.mixed_eol), ("crlf", true));
        assert_eq!(line_ending("a\n\r\nb"), ("crlf", true));
        assert_eq!(line_ending("no line end"), ("crlf", false));
    }
}
