# MyNotepad

A tabbed text editor for Windows in the style of Notepad++. Files, encodings, backups, search and the window are written in Rust (Tauri). The typing area is CodeMirror 6.

- Tabs that come back after a restart, also with text that was never saved. Unsaved text is stored every few seconds in `%APPDATA%\local.mynotepad`.
- Colors for about 140 languages, folding, several cursors (Ctrl+click), column selection (Alt+drag), word completion, bracket matching.
- Find and replace, also with regular expressions. Find in a whole folder. Compare two tabs, or a tab with its file.
- Reads and writes UTF-8, UTF-16 and 19 older encodings, keeps line endings, and refuses to save what it could not read correctly.
- Saving writes a new file first and then swaps it in, so a crash cannot leave half a file. If another program changed the file, it asks.
- Line tools: sort, join, remove repeated or empty lines, tabs and spaces, upper and lower case. Bookmarks, folder tree.
- Right-click a tab to close others or to the right, copy the path, or show the file in Explorer. The window reopens where it was.
- Themes: Liquid glass (default), Dark, Light.

The keys are in the menus and follow Notepad++. Not there: macros, plugins, printing, replace in files, document map and function list.

## Build and test

```
npm install --ignore-scripts
powershell -ExecutionPolicy Bypass -File build-windows.ps1              the program: src-tauri\target\release\MyNotepad.exe
powershell -ExecutionPolicy Bypass -File build-windows.ps1 cargo test   tests of the Rust part
npm test                                                                colors stay readable
node test/window.mjs                                                    drives the finished program with its own settings folder
```

`build-windows.ps1` uses the Windows SDK in `E:\WindowsSDK-portable`.

License: MIT. CodeMirror and Tauri are MIT too.
