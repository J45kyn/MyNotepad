#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! MyNotepad: a tabbed text editor in the style of Notepad++. Windows code in Rust, typing area from CodeMirror (folder ui).

mod files;
mod search;
mod session;
mod text;
mod windows_ui;

use files::{SaveError, Stamp};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use windows_ui::Ask;

#[derive(Default)]
struct App {
    /// Files named on the command line, until the page asks for them.
    to_open: Mutex<Vec<PathBuf>>,
    /// Counts searches. A search stops as soon as a newer one starts.
    search: AtomicU64,
    /// When the user first asked to close the window.
    closing: Mutex<Option<Instant>>,
}

/// For tests: another folder for settings and unsaved texts, so a running MyNotepad is left alone.
fn test_folder() -> Option<PathBuf> {
    std::env::var_os("MYNOTEPAD_DATA").map(PathBuf::from)
}

fn data_folder(app: &AppHandle) -> Result<PathBuf, String> {
    test_folder().map_or_else(|| app.path().app_data_dir().map_err(|e| e.to_string()), Ok)
}

#[derive(Serialize)]
struct Opened {
    path: PathBuf,
    #[serde(flatten)]
    content: text::Decoded,
    stamp: Stamp,
    readonly: bool,
}

#[tauri::command(async)]
fn open_file(path: PathBuf, encoding: Option<String>) -> Result<Opened, String> {
    let (bytes, stamp, readonly) = files::read(&path)?;
    let content = text::decode(&bytes, encoding.as_deref())?;
    Ok(Opened { path, content, stamp, readonly })
}

#[tauri::command(async)]
fn save_file(path: PathBuf, text: String, encoding: String, eol: String, expected: Option<Stamp>) -> Result<Stamp, SaveError> {
    let bytes = text::encode(&text, &encoding, &eol).map_err(files::failed)?;
    files::save(&path, &bytes, expected.as_ref())
}

/// The present stamp of each file, or nothing for a file that is gone.
#[tauri::command(async)]
fn stamps(paths: Vec<PathBuf>) -> Vec<Option<Stamp>> {
    paths.iter().map(|p| files::stamp(p)).collect()
}

#[tauri::command(async)]
fn list_folder(path: PathBuf) -> Result<Vec<files::Entry>, String> {
    files::list(&path)
}

#[tauri::command(async)]
fn ask_open(window: WebviewWindow, folder: Option<PathBuf>) -> Result<Vec<PathBuf>, String> {
    windows_ui::dialog(&window, Ask::Open, folder, String::new())
}

#[tauri::command(async)]
fn ask_folder(window: WebviewWindow, folder: Option<PathBuf>) -> Result<Option<PathBuf>, String> {
    Ok(windows_ui::dialog(&window, Ask::Folder, folder, String::new())?.pop())
}

#[tauri::command(async)]
fn ask_save(window: WebviewWindow, folder: Option<PathBuf>, name: String) -> Result<Option<PathBuf>, String> {
    Ok(windows_ui::dialog(&window, Ask::Save, folder, name)?.pop())
}

#[tauri::command(async)]
fn show_in_folder(path: PathBuf) -> Result<(), String> {
    windows_ui::show_in_folder(&path)
}

#[tauri::command(async)]
fn find_in_files(app: State<App>, query: search::Query) -> Result<search::Found, String> {
    let mine = app.search.fetch_add(1, Ordering::Relaxed) + 1;
    search::run(&query, || app.search.load(Ordering::Relaxed) != mine)
}

#[tauri::command]
fn stop_search(app: State<App>) {
    app.search.fetch_add(1, Ordering::Relaxed);
}

#[derive(Serialize)]
struct Start {
    session: Option<String>,
    rescued: Option<PathBuf>,
}

#[tauri::command(async)]
fn load_session(app: AppHandle) -> Result<Start, String> {
    let loaded = session::load(&data_folder(&app)?)?;
    Ok(Start { session: loaded.session, rescued: loaded.rescued })
}

#[tauri::command(async)]
fn unsaved_text(app: AppHandle, id: String) -> Result<String, String> {
    session::unsaved_text(&data_folder(&app)?, &id)
}

#[tauri::command(async)]
fn save_session(app: AppHandle, session: String, unsaved: HashMap<String, String>, keep: Vec<String>) -> Result<(), String> {
    session::save(&data_folder(&app)?, &session, &unsaved, &keep)
}

#[tauri::command]
fn files_to_open(app: State<App>) -> Vec<PathBuf> {
    std::mem::take(&mut *app.to_open.lock().unwrap())
}

#[tauri::command]
fn set_title(window: WebviewWindow, title: String) -> Result<(), String> {
    window.set_title(&title).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_look(window: WebviewWindow, glass: bool, dark: bool) -> Result<(), String> {
    window.set_theme(Some(if dark { tauri::Theme::Dark } else { tauri::Theme::Light })).map_err(|e| e.to_string())?;
    windows_ui::glass(&window, glass).map_err(|e| e.to_string())
}

/// Where the window was, in screen pixels. While maximized, the size from before is kept.
#[derive(Serialize, serde::Deserialize, Clone, Copy)]
struct Place {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    maximized: bool,
}

const PLACE_FILE: &str = "window.json";

fn remembered_place(folder: &Path) -> Option<Place> {
    serde_json::from_slice(&std::fs::read(folder.join(PLACE_FILE)).ok()?).ok()
}

fn remember_place(app: &AppHandle) {
    let (Some(window), Ok(folder)) = (app.get_webview_window("main"), data_folder(app)) else { return };
    if window.is_minimized().unwrap_or(true) {
        return;
    }
    let maximized = window.is_maximized().unwrap_or(false);
    let normal = || {
        let (at, size) = (window.outer_position().ok()?, window.inner_size().ok()?);
        Some(Place { x: at.x, y: at.y, width: size.width, height: size.height, maximized: false })
    };
    let place = if maximized { remembered_place(&folder).or_else(normal) } else { normal() };
    let Some(place) = place else { return };
    if let Ok(text) = serde_json::to_vec(&Place { maximized, ..place }) {
        let _ = std::fs::write(folder.join(PLACE_FILE), text);
    }
}

fn restore_place(window: &WebviewWindow, place: Place) {
    // A screen that is gone must not take the window with it: its title bar has to land on one that is there.
    let (x, y) = (place.x + 80, place.y + 10);
    let seen = window.available_monitors().is_ok_and(|all| {
        all.iter().any(|m| {
            let (at, size) = (m.position(), m.size());
            x >= at.x && y >= at.y && x < at.x + size.width as i32 && y < at.y + size.height as i32
        })
    });
    if seen {
        let _ = window.set_position(tauri::PhysicalPosition::new(place.x, place.y));
        let _ = window.set_size(tauri::PhysicalSize::new(place.width, place.height));
    }
    if place.maximized {
        let _ = window.maximize();
    }
}

/// The page has stored everything and is ready to go.
#[tauri::command]
fn quit(app: AppHandle) {
    remember_place(&app);
    app.exit(0);
}

/// The page could not store everything, or the user changed their mind.
#[tauri::command]
fn stay_open(app: State<App>) {
    *app.closing.lock().unwrap() = None;
}

/// The files among the arguments, as full paths.
fn named_files(arguments: &[String], folder: &Path) -> Vec<PathBuf> {
    arguments.iter().skip(1).filter(|a| !a.is_empty() && !a.starts_with("--")).map(|a| folder.join(a)).collect()
}

fn close_asked(window: &tauri::Window, event: &WindowEvent) {
    let WindowEvent::CloseRequested { api, .. } = event else { return };
    let app = window.state::<App>();
    let mut closing = app.closing.lock().unwrap();
    // The page stores unsaved texts first and then calls quit. If it hangs, a second try after a while closes anyway.
    if closing.is_some_and(|since| since.elapsed() > Duration::from_secs(5)) {
        return;
    }
    api.prevent_close();
    closing.get_or_insert_with(Instant::now);
    let _ = window.emit("closing", ());
}

fn main() {
    let app = App::default();
    let arguments: Vec<String> = std::env::args().collect();
    *app.to_open.lock().unwrap() = named_files(&arguments, &std::env::current_dir().unwrap_or_default());

    let mut builder = tauri::Builder::default();
    if test_folder().is_none() {
        // Must be the first plugin. A second start hands its files to the window that is already open.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, arguments, folder| {
            app.state::<App>().to_open.lock().unwrap().extend(named_files(&arguments, Path::new(&folder)));
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
                let _ = window.emit("open-files", ());
            }
        }));
    }
    builder
        .manage(app)
        .setup(|app| {
            let mut window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
                .title("MyNotepad")
                .inner_size(1180.0, 780.0)
                .min_inner_size(560.0, 360.0)
                .transparent(true)
                .theme(Some(tauri::Theme::Dark));
            if let Some(folder) = test_folder() {
                window = window.data_directory(folder.join("browser")).focused(false);
            }
            let window = window.build()?;
            if let Some(place) = data_folder(app.handle()).ok().and_then(|f| remembered_place(&f)) {
                restore_place(&window, place);
            }
            // Without the blur the page still has its own dark background, so this is no reason to stop.
            let _ = windows_ui::glass(&window, true);
            Ok(())
        })
        .on_window_event(close_asked)
        .invoke_handler(tauri::generate_handler![
            open_file,
            save_file,
            stamps,
            list_folder,
            ask_open,
            ask_folder,
            ask_save,
            show_in_folder,
            find_in_files,
            stop_search,
            load_session,
            unsaved_text,
            save_session,
            files_to_open,
            set_title,
            set_look,
            quit,
            stay_open
        ])
        .run(tauri::generate_context!())
        .expect("MyNotepad could not start");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_files_are_taken_from_the_command_line() {
        let arguments = ["MyNotepad.exe", "a.txt", "--new", "D:\\b c.txt", ""].map(String::from);
        let files = named_files(&arguments, Path::new("C:\\here"));
        assert_eq!(files, [PathBuf::from("C:\\here\\a.txt"), PathBuf::from("D:\\b c.txt")]);
        assert!(named_files(&[], Path::new("C:\\")).is_empty());
    }
}
