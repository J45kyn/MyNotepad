//! The parts that talk to Windows itself: the file dialogs and the glass behind the window.

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use tauri::WebviewWindow;
use windows::core::{s, w, BOOL, HSTRING};
use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMSBT_NONE, DWMWA_SYSTEMBACKDROP_TYPE};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
use windows::Win32::UI::Shell::{
    FileOpenDialog, FileSaveDialog, IFileDialog, IFileOpenDialog, IFileSaveDialog, IShellItem, SHCreateItemFromParsingName,
    FOS_ALLOWMULTISELECT, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
};

#[derive(Clone, Copy, PartialEq)]
pub enum Ask {
    Open,
    Folder,
    Save,
}

/// Shows the normal Windows dialog. An empty list means the user cancelled.
/// Runs on a thread of its own, so the window keeps drawing while the dialog is open.
pub fn dialog(window: &WebviewWindow, ask: Ask, folder: Option<PathBuf>, name: String) -> Result<Vec<PathBuf>, String> {
    let owner = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    std::thread::spawn(move || {
        // SAFETY: COM is started and stopped on this thread, and nothing from it leaves the thread.
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().map_err(|e| e.message())?;
            let result = show(HWND(owner as *mut c_void), ask, folder, &name);
            CoUninitialize();
            result.map_err(|e| e.message())
        }
    })
    .join()
    .unwrap_or_else(|_| Err("The dialog stopped working".into()))
}

unsafe fn show(owner: HWND, ask: Ask, folder: Option<PathBuf>, name: &str) -> windows::core::Result<Vec<PathBuf>> {
    let all = [COMDLG_FILTERSPEC { pszName: w!("All files"), pszSpec: w!("*.*") }];
    let dialog: IFileDialog = if ask == Ask::Save {
        windows::core::Interface::cast(&CoCreateInstance::<_, IFileSaveDialog>(&FileSaveDialog, None, CLSCTX_INPROC_SERVER)?)?
    } else {
        windows::core::Interface::cast(&CoCreateInstance::<_, IFileOpenDialog>(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?)?
    };
    let mut options = dialog.GetOptions()? | FOS_FORCEFILESYSTEM;
    match ask {
        Ask::Open => options |= FOS_ALLOWMULTISELECT | FOS_FILEMUSTEXIST,
        Ask::Folder => options |= FOS_PICKFOLDERS,
        Ask::Save => dialog.SetFileName(&HSTRING::from(name))?,
    }
    dialog.SetOptions(options)?;
    if ask != Ask::Folder {
        dialog.SetFileTypes(&all)?;
    }
    if let Some(folder) = folder {
        // A folder that is gone is no reason to fail: Windows then shows the last one.
        if let Ok(item) = SHCreateItemFromParsingName::<_, _, IShellItem>(&HSTRING::from(folder.as_path()), None) {
            let _ = dialog.SetFolder(&item);
        }
    }
    match dialog.Show(Some(owner)) {
        Err(e) if e.code() == ERROR_CANCELLED.to_hresult() => return Ok(Vec::new()),
        other => other?,
    }
    if ask != Ask::Open {
        return Ok(vec![path_of(&dialog.GetResult()?)?]);
    }
    let items = windows::core::Interface::cast::<IFileOpenDialog>(&dialog)?.GetResults()?;
    (0..items.GetCount()?).map(|i| path_of(&items.GetItemAt(i)?)).collect()
}

unsafe fn path_of(item: &IShellItem) -> windows::core::Result<PathBuf> {
    let text = item.GetDisplayName(SIGDN_FILESYSPATH)?;
    let path = text.to_hstring().to_os_string().into();
    CoTaskMemFree(Some(text.0 as *const c_void));
    Ok(path)
}

/// Opens the folder of a file in Explorer with the file selected.
pub fn show_in_folder(path: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let text = path.to_string_lossy();
    if text.contains('"') || !path.exists() {
        return Err("This file does not exist".into());
    }
    let windows = std::env::var_os("SystemRoot").map(PathBuf::from).ok_or("No Windows folder")?;
    // Explorer reads its own command line, so the quotes must be exactly here.
    let mut explorer = std::process::Command::new(windows.join("explorer.exe"));
    explorer.raw_arg(format!("/select,\"{text}\"")).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[repr(C)]
struct AccentPolicy {
    state: u32,
    flags: u32,
    color: u32,
    animation: u32,
}
#[repr(C)]
struct AttributeData {
    attribute: u32,
    data: *mut c_void,
    size: usize,
}
type SetAttribute = unsafe extern "system" fn(HWND, *mut AttributeData) -> BOOL;

const WCA_ACCENT_POLICY: u32 = 19;
const DISABLED: u32 = 0;
const ACRYLIC_BLUR_BEHIND: u32 = 4;
/// Alpha 0x66 (40 %), then blue, green, red of #14161c. ui/glass.test.js checks the text colors against it.
const TINT: u32 = 0x661C_1614;

/// Blurs what is behind the window. The same way as in MyNeoHtop: Windows 11's own acrylic turns everything nearly grey.
pub fn glass(window: &WebviewWindow, on: bool) -> Result<(), Box<dyn std::error::Error>> {
    let hwnd = HWND(window.hwnd()?.0);
    let backdrop = DWMSBT_NONE;
    let mut policy = AccentPolicy { state: if on { ACRYLIC_BLUR_BEHIND } else { DISABLED }, flags: 0, color: TINT, animation: 0 };
    let mut data = AttributeData {
        attribute: WCA_ACCENT_POLICY,
        data: (&mut policy as *mut AccentPolicy).cast(),
        size: std::mem::size_of::<AccentPolicy>(),
    };
    // SAFETY: the window is alive, and both structures live until the calls return.
    unsafe {
        let size = std::mem::size_of_val(&backdrop) as u32;
        DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, (&backdrop as *const _ as *const c_void).cast(), size)?;
        let user32 = GetModuleHandleW(w!("user32.dll"))?;
        let set = GetProcAddress(user32, s!("SetWindowCompositionAttribute")).ok_or("this Windows has no window blur")?;
        let set: SetAttribute = std::mem::transmute(set);
        if !set(hwnd, &mut data).as_bool() {
            return Err("Windows refused the window blur".into());
        }
    }
    Ok(())
}
