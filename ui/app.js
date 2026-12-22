// Tabs, menus, files and what is remembered between two starts.
import { copyLineDown, deleteLine, moveLineDown, moveLineUp, redo, toggleBlockComment, toggleComment, undo, cursorMatchingBracket } from "@codemirror/commands";
import { foldAll, unfoldAll } from "@codemirror/language";
import { MergeView } from "@codemirror/merge";
import { findNext, findPrevious, openSearchPanel, selectNextOccurrence } from "@codemirror/search";
import {
  applyLock, applyLook, bookmarks, changeCase, changeLines, createState, EditorView, goTo, languageEffect, languageFor, languages, lineTools,
  markedLines, notUndoable, Text,
} from "./editor.js";

const { invoke } = window.__TAURI__.core, { listen } = window.__TAURI__.event;
const $ = selector => document.querySelector(selector);
const make = (tag, props = {}, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
const nameOf = path => path.split(/[\\/]/).pop();
const folderOf = path => path.replace(/[\\/][^\\/]*$/, "");
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const words = e => (typeof e === "string" ? e : e?.message ?? String(e));

const settings = { theme: "liquid", size: 14, wrap: false, whitespace: false, tabSize: 4, spaces: true };
let tabs = [], active = null, recent = [], closed = [], folder = null;
const view = new EditorView({ parent: $("#editor") });

const ENCODINGS = [
  ["utf-8", "UTF-8"], ["utf-8-bom", "UTF-8 with BOM"], ["utf-16le", "UTF-16 LE"], ["utf-16be", "UTF-16 BE"], ["windows-1252", "Western (Windows-1252)"],
  ["windows-1250", "Central European (Windows-1250)"], ["windows-1251", "Cyrillic (Windows-1251)"], ["windows-1253", "Greek (Windows-1253)"],
  ["windows-1254", "Turkish (Windows-1254)"], ["windows-1255", "Hebrew (Windows-1255)"], ["windows-1256", "Arabic (Windows-1256)"], ["windows-1257", "Baltic (Windows-1257)"],
  ["windows-1258", "Vietnamese (Windows-1258)"], ["windows-874", "Thai (Windows-874)"], ["iso-8859-2", "ISO 8859-2"], ["iso-8859-15", "ISO 8859-15"], ["koi8-r", "KOI8-R"],
  ["ibm866", "DOS Cyrillic (866)"], ["shift_jis", "Japanese (Shift JIS)"], ["euc-jp", "Japanese (EUC)"], ["gb18030", "Chinese (GB18030)"], ["big5", "Chinese (Big5)"], ["euc-kr", "Korean (EUC)"],
];
const EOLS = [["crlf", "Windows (CR LF)"], ["lf", "Unix (LF)"], ["cr", "Old Mac (CR)"]];
const labelOf = (list, key) => list.find(([k]) => k === key)?.[1] ?? key;

// ---- Messages and questions ----

function toast(text, seconds = 5) {
  const box = make("div", { textContent: text });
  $("#toasts").append(box);
  setTimeout(() => box.remove(), seconds * 1000);
}

let asking = Promise.resolve();
/** Shows a question. Gives back the key of the chosen button, or null for Escape. One question at a time. */
function ask(title, text, buttons, body) {
  const show = () => new Promise(done => {
    const box = $("#ask");
    box.querySelector("h2").textContent = title;
    box.querySelector("p").textContent = text;
    box.querySelector(".body").replaceChildren(...(body ? [body] : []));
    box.querySelector(".buttons").replaceChildren(...buttons.map(([key, label], i) => make("button", { value: key, textContent: label, className: i ? "" : "strong" })));
    box.returnValue = "";
    box.addEventListener("close", () => { done(box.returnValue || null); view.focus(); }, { once: true });
    box.showModal();
    body?.focus?.();
  });
  return (asking = asking.then(show, show));
}
const tell = (title, e) => ask(title, words(e), [["ok", "OK"]]);

// ---- Tabs ----

const dirty = tab => tab.forced || !tab.saved || !tab.state.doc.eq(tab.saved);
const newId = () => crypto.randomUUID();

function change(tab, spec) {
  if (tab === active) view.dispatch(spec);
  else tab.state = tab.state.update(spec).state;
}

function addTab({ text = "", name, ...rest }) {
  const tab = { id: newId(), path: null, name, encoding: "utf-8", eol: "crlf", language: "", stamp: null, forced: false, locked: "", scroll: 0, ...rest };
  tab.state = createState({
    text, cursor: rest.cursor, bookmarked: rest.bookmarked, locked: !!tab.locked, settings,
    onUpdate(update) {
      if (tab !== active) return;
      tab.state = update.state;
      if (update.docChanged) showTabs();
      if (update.transactions.length) { showStatus(); remember(); }
    },
  });
  if (tab.saved === undefined) tab.saved = tab.state.doc;
  tabs.push(tab);
  setLanguage(tab, tab.language || languageFor(tab.name));
  return tab;
}

async function setLanguage(tab, name) {
  tab.language = name;
  try {
    const effect = await languageEffect(name, tab.state.doc);
    if (tabs.includes(tab) && tab.language === name) change(tab, { effects: effect });
  } catch (e) { toast(`${name} could not be loaded: ${words(e)}`); }
  if (tab === active) showStatus();
}

function activate(tab) {
  if (active && tabs.includes(active)) active.scroll = view.scrollDOM.scrollTop;
  closeCompare();
  active = tab;
  view.setState(tab.state);
  view.dispatch({ effects: [applyLook(settings), applyLock(!!tab.locked)] });
  const top = tab.scroll;
  requestAnimationFrame(() => { if (active === tab) view.scrollDOM.scrollTop = top; });
  showTabs(); showStatus(); showBanner(); remember();
  view.focus();
}

function newTab() {
  let n = 1;
  while (tabs.some(t => !t.path && t.name === `new ${n}`)) n++;
  activate(addTab({ name: `new ${n}` }));
}

function showTabs() {
  // Only what changed is drawn again: this runs on every key.
  const bar = $("#tabs"), old = new Map([...bar.children].map(e => [e.dataset.id, e]));
  tabs.forEach((tab, i) => {
    let e = old.get(tab.id);
    if (!e) {
      e = make("div", { className: "tab", role: "tab", tabIndex: -1 }, make("span"), make("button", { tabIndex: -1, ariaLabel: "Close" }, make("b", { textContent: "×" })));
      e.dataset.id = tab.id;
      e.onpointerdown = ev => { if (ev.button === 0 && !ev.target.closest("button")) { activate(tab); drag(e, tab, ev); } };
      e.onauxclick = ev => { if (ev.button === 1) closeTab(tab); };
      e.lastChild.onclick = () => closeTab(tab);
      e.oncontextmenu = ev => { ev.preventDefault(); tabMenu(tab, ev.clientX, ev.clientY); };
    }
    old.delete(tab.id);
    const name = tab.name;
    if (e.firstChild.textContent !== name) e.firstChild.textContent = name;
    e.title = tab.path ?? name;
    e.classList.toggle("dirty", dirty(tab));
    e.ariaSelected = String(tab === active);
    if (bar.children[i] !== e) bar.insertBefore(e, bar.children[i] ?? null);
  });
  for (const e of old.values()) e.remove();
  bar.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  const title = active ? `${dirty(active) ? "*" : ""}${active.path ?? active.name} - MyNotepad` : "MyNotepad";
  if (title !== document.title) { document.title = title; invoke("set_title", { title }); }
}

function drag(element, tab, start) {
  const move = e => {
    if (Math.abs(e.clientX - start.clientX) < 6) return;
    const over = document.elementFromPoint(e.clientX, element.getBoundingClientRect().top + 8)?.closest(".tab");
    if (!over || over === element) return;
    const box = over.getBoundingClientRect(), to = tabs.findIndex(t => t.id === over.dataset.id), from = tabs.indexOf(tab);
    // Only past the middle, so that a wide tab does not jump back and forth.
    if (to > from ? e.clientX < box.left + box.width / 2 : e.clientX > box.left + box.width / 2) return;
    tabs.splice(from, 1); tabs.splice(to, 0, tab);
    showTabs(); remember();
  };
  const end = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", end); };
  addEventListener("pointermove", move); addEventListener("pointerup", end);
}

async function closeTab(tab) {
  if (dirty(tab)) {
    activate(tab);
    const answer = await ask(`Save ${tab.name}?`, "It has changes that are not saved.", [["save", "Save"], ["drop", "Don't save"], ["cancel", "Cancel"]]);
    if (answer === "save" ? !(await saveTab(tab)) : answer !== "drop") return false;
  }
  const i = tabs.indexOf(tab);
  if (i < 0) return true;
  tabs.splice(i, 1);
  if (tab.path) closed.push(tab.path);
  if (!tabs.length) newTab();
  else if (tab === active) activate(tabs[Math.min(i, tabs.length - 1)]);
  showTabs(); remember();
  return true;
}

async function closeMany(list) {
  for (const tab of list) if (!(await closeTab(tab))) return;
}

const showInExplorer = tab => (tab.path ? invoke("show_in_folder", { path: tab.path }).catch(e => tell("Explorer", e)) : tell("Not a file yet", "Save this tab first."));

function tabMenu(tab, x, y) {
  closeMenu();
  showPopup([
    ["Close", "", () => closeTab(tab)],
    ["Close all others", "", () => closeMany(tabs.filter(t => t !== tab))],
    ["Close tabs to the right", "", () => closeMany(tabs.slice(tabs.indexOf(tab) + 1))],
    ...(tab.path ? [line, ["Copy full path", "", () => navigator.clipboard.writeText(tab.path).catch(e => toast(words(e)))], ["Show in Explorer", "", () => showInExplorer(tab)]] : []),
  ], x, y);
}

// ---- Files ----

async function openPath(path, { encoding, line, from, to } = {}) {
  let tab = tabs.find(t => same(t.path, path));
  if (!tab) {
    let file;
    try { file = await invoke("open_file", { path, encoding }); }
    catch (e) { recent = recent.filter(r => !same(r, path)); await tell(`Cannot open ${nameOf(path)}`, `${path}\n${words(e)}`); return null; }
    tab = tabs.find(t => same(t.path, path)); // A second request for the same file can be faster.
    if (!tab) {
      const empty = tabs.length === 1 && !tabs[0].path && !dirty(tabs[0]) && !tabs[0].state.doc.length ? tabs[0] : null;
      tab = addTab({ path, name: nameOf(path), ...fromFile(file) });
      if (empty) tabs.splice(tabs.indexOf(empty), 1);
    }
  }
  addRecent(path);
  activate(tab);
  if (line) goTo(view, line, from, to);
  return tab;
}

function fromFile(file) {
  const locked = file.binary ? "This looks like a program or a picture, not a text. It is shown read-only, because saving would break it."
    : file.lossy ? "Some bytes do not fit this encoding. The file is read-only until you pick the right one under Encoding, Read again as."
    : "";
  const note = file.mixedEol ? `This file mixes kinds of line endings. Saving makes them all ${labelOf(EOLS, file.eol)}.` : file.readonly ? "Windows marks this file as read-only. Use Save as to keep changes." : "";
  return { text: file.text, encoding: file.encoding, eol: file.eol, stamp: file.stamp, locked, note };
}

function addRecent(path) { recent = [path, ...recent.filter(r => !same(r, path))].slice(0, 15); }

async function reload(tab, { encoding, unlessTyped } = {}) {
  const before = tab.state.doc, picked = encoding ?? tab.picked, file = await invoke("open_file", { path: tab.path, encoding: picked });
  if (unlessTyped && tab.state.doc !== before) return;
  const { text, ...rest } = fromFile(file), doc = Text.of(text.split(/\r\n?|\n/));
  Object.assign(tab, rest, { picked, forced: false, warned: "" });
  // As one change, so undo still reaches the text from before. Not for a log that grows all the time: every step would keep a copy of it.
  change(tab, { annotations: unlessTyped ? notUndoable : [], changes: { from: 0, to: tab.state.doc.length, insert: doc }, selection: { anchor: Math.min(tab.state.selection.main.head, doc.length) } });
  change(tab, { effects: applyLock(!!tab.locked) });
  tab.saved = tab.state.doc;
  showTabs(); showStatus(); showBanner(); remember();
}

async function askReload(tab, encoding) {
  if (!tab.path) return tell("Not a file yet", "Save this tab first.");
  if (dirty(tab) && (await ask("Throw away your changes?", `${tab.name} is read from the disk again.`, [["yes", "Read again"], ["no", "Cancel"]])) !== "yes") return;
  try { await reload(tab, { encoding }); } catch (e) { await tell(`Cannot read ${tab.name}`, e); }
}

/** One after the other, so a quick second Ctrl+S does not take the first one for another program. */
function saveTab(tab, options) {
  tab.saving = (tab.saving ?? 0) + 1;
  return (tab.queue = (tab.queue ?? Promise.resolve()).then(() => saveNow(tab, options)).finally(() => tab.saving--));
}

async function saveNow(tab, { as = false, force = false } = {}) {
  if (tab.locked) { await tell(`${tab.name} cannot be saved`, tab.locked); return false; }
  let path = tab.path;
  try {
    if (as || !path) {
      path = await invoke("ask_save", { folder: tab.path ? folderOf(tab.path) : folder, name: tab.path ? tab.name : /\.\w+$/.test(tab.name) ? tab.name : `${tab.name}.txt` });
      if (!path) return false;
      if (tabs.some(t => t !== tab && same(t.path, path))) { await tell("Already open", `${path}\nis open in another tab. Close that tab first.`); return false; }
    }
    const doc = tab.state.doc, { encoding, eol } = tab;
    const stamp = await invoke("save_file", { path, text: doc.toString(), encoding, eol, expected: force || !same(path, tab.path) ? null : tab.stamp });
    const first = !same(path, tab.path);
    Object.assign(tab, { path, name: nameOf(path), stamp, saved: doc, note: "", warned: "" });
    if (tab.encoding === encoding && tab.eol === eol) tab.forced = false;
    if (first) { addRecent(path); if (!tab.language) setLanguage(tab, languageFor(tab.name)); }
    showTabs(); showStatus(); showBanner(); remember();
    return true;
  } catch (e) {
    if (e?.kind === "changed") {
      const answer = await ask(`${tab.name} was changed by another program`, "Save your text over it, or read the other text and lose yours?", [["over", "Save mine"], ["read", "Read the other"], ["cancel", "Cancel"]]);
      if (answer === "over") return await saveNow(tab, { force: true });
      if (answer === "read") await reload(tab).catch(x => tell("Cannot read the file", x));
      return false;
    }
    await tell(`${tab.name} was not saved`, e);
    return false;
  }
}

async function saveAll() { for (const tab of [...tabs]) if (dirty(tab) && !(await saveTab(tab))) return; }

/** Notices files that other programs changed. A tab without own changes simply shows the new text. */
async function lookForChanges() {
  const list = tabs.filter(t => t.path && t.stamp && !t.saving);
  if (!list.length || document.hidden) return;
  const known = list.map(t => t.stamp), now = await invoke("stamps", { paths: list.map(t => t.path) });
  for (const [i, tab] of list.entries()) {
    const stamp = now[i], key = stamp ? `${stamp.time}/${stamp.size}` : "gone";
    if (!tabs.includes(tab) || tab.saving || tab.stamp !== known[i] || key === `${tab.stamp.time}/${tab.stamp.size}` || tab.warned === key) continue;
    tab.warned = key;
    if (!stamp) { tab.saved = null; toast(`${tab.name} was deleted or moved. Its text is still here.`, 10); showTabs(); }
    else if (dirty(tab)) toast(`${tab.name} was changed by another program. You are asked what to keep when you save.`, 10);
    else await reload(tab, { unlessTyped: true }).then(() => toast(`${tab.name} was changed by another program and read again.`), () => { tab.warned = ""; });
  }
}

// ---- Remembering ----

let timer = 0, writing = Promise.resolve(), restored = false, starting = true;
/** Stores soon, also while the user keeps typing. Very large texts are written less often. */
const backUp = () => storeNow().catch(e => toast(`Unsaved text could not be backed up: ${words(e)}`, 10));
function remember() { timer ||= setTimeout(backUp, 1500 + (active?.state.doc.length ?? 0) / 10000); }

function storeNow() {
  clearTimeout(timer);
  timer = 0;
  const store = async () => {
    // Writing now would remove the unsaved texts of the last time.
    if (!restored) throw "The tabs of the last time could not be read, so nothing is stored this time.";
    const unsaved = {}, keep = [], backedUp = [];
    if (active) active.scroll = view.scrollDOM.scrollTop;
    const list = tabs.map(tab => {
      if (tab.unread) { keep.push(tab.id); return tab.unread; }
      const own = dirty(tab) && (tab.path || tab.state.doc.length > 0);
      if (own) {
        keep.push(tab.id);
        if (tab.backup !== tab.state.doc) { unsaved[tab.id] = tab.state.doc.toString(); backedUp.push([tab, tab.state.doc]); }
      } else tab.backup = null; // Its file is removed now.
      const { id, path, name, encoding, picked, eol, language, stamp, scroll, forced } = tab;
      return { id, path, name, encoding, picked, eol, language, stamp, scroll, forced, own, cursor: tab.state.selection.main.head, bookmarked: markedLines(tab.state) };
    });
    const session = JSON.stringify({ version: 1, tabs: list, active: tabs.indexOf(active), recent, folder, settings });
    await invoke("save_session", { session, unsaved, keep });
    for (const [tab, doc] of backedUp) tab.backup = doc;
  };
  return (writing = writing.then(store, store));
}

async function restore() {
  const { session, rescued } = await invoke("load_session");
  if (rescued) tell("The list of open files was damaged", `Your unsaved texts are safe in\n${rescued}`);
  const old = session ? JSON.parse(session) : {};
  for (const key of Object.keys(settings)) if (typeof old.settings?.[key] === typeof settings[key]) settings[key] = old.settings[key];
  recent = (old.recent ?? []).filter(r => typeof r === "string");
  folder = old.folder ?? null;
  showLook();
  const missing = [];
  let wanted = null;
  const late = new Promise(r => setTimeout(r, 6000, null));
  const files = (old.tabs ?? []).map(t => (t.path ? Promise.race([late, invoke("open_file", { path: t.path, encoding: t.own ? t.encoding : t.picked }).catch(() => null)]) : null));
  for (const [i, t] of (old.tabs ?? []).entries()) {
    const file = await files[i];
    const { text: onDisk, ...rest } = file ? fromFile(file) : {};
    let text = t.own ? await invoke("unsaved_text", { id: t.id }).catch(() => null) : null;
    const mine = text !== null;
    if (t.own && !mine) {
      addTab({ id: t.id, name: t.name, unread: t, forced: true, locked: "The unsaved text of this tab could not be read. It is kept: start MyNotepad again to try once more. Closing this tab removes it." });
      continue;
    }
    text ??= onDisk ?? (t.path ? null : "");
    if (text === null) { missing.push(t.path); continue; }
    const tab = addTab({
      ...rest, text, id: t.id, path: t.path, name: t.name, encoding: mine || !file ? t.encoding : rest.encoding, picked: t.picked, eol: mine || !file ? t.eol : rest.eol, language: t.language, scroll: t.scroll, cursor: t.cursor, bookmarked: t.bookmarked,
      forced: mine && t.forced, stamp: mine ? t.stamp : rest.stamp, locked: mine ? "" : rest.locked,
    });
    if (mine) {
      // Compared with the file only if it is still the one that was opened. Otherwise saving asks first.
      const untouched = file && t.stamp && file.stamp.time === t.stamp.time && file.stamp.size === t.stamp.size;
      tab.saved = untouched ? Text.of(onDisk.split(/\r\n?|\n/)) : null;
      tab.backup = tab.state.doc;
    }
    if (i === old.active) wanted = tab;
  }
  if (missing.length) toast(`Could not be opened again: ${missing.map(nameOf).join(", ")}`, 10);
  restored = true;
  if (tabs.length) activate(wanted ?? tabs[0]); else newTab();
  if (folder) showTree();
}

async function takeFiles() { for (const path of await invoke("files_to_open")) await openPath(path); }

async function close() {
  if (starting) return invoke("quit"); // Nothing is typed yet, and the stored texts stay as they are.
  try { await storeNow(); }
  catch (e) {
    const answer = await ask("Close anyway?", `Unsaved text could not be stored and would be lost:\n${words(e)}`, [["stay", "Stay open"], ["close", "Close and lose it"]]);
    if (answer !== "close") return invoke("stay_open");
  }
  await invoke("quit");
}

// ---- Around the text ----

function showLook() {
  document.documentElement.dataset.theme = settings.theme;
  document.documentElement.style.setProperty("--size", `${settings.size}px`);
  invoke("set_look", { glass: settings.theme === "liquid", dark: settings.theme !== "light" }).catch(e => toast(words(e)));
}

function set(key, value) {
  settings[key] = value;
  showLook();
  if (active) view.dispatch({ effects: applyLook(settings) });
  view.requestMeasure();
  remember();
}

function showBanner() {
  const text = active.locked || active.note || "", box = $("#banner");
  box.hidden = !text;
  box.replaceChildren(make("span", { textContent: text }), ...(active.locked ? [] : [make("button", { textContent: "OK", onclick: () => { active.note = ""; showBanner(); } })]));
}

const statusParts = Object.fromEntries(["info", "place", "language", "eol", "encoding"].map(k => [k, make(k === "info" ? "span" : "button")]));
$("#status").append(...Object.values(statusParts));
function showStatus() {
  if (!active) return;
  const { doc, selection } = active.state, { main } = selection, line = doc.lineAt(main.head);
  const chosen = selection.ranges.reduce((n, r) => n + r.to - r.from, 0);
  const text = {
    info: `${doc.length.toLocaleString()} characters, ${doc.lines.toLocaleString()} ${doc.lines === 1 ? "line" : "lines"}`,
    place: `Line ${line.number}, column ${main.head - line.from + 1}${chosen ? `, ${chosen.toLocaleString()} selected` : ""}${selection.ranges.length > 1 ? `, ${selection.ranges.length} cursors` : ""}`,
    language: active.language || "Plain text", eol: labelOf(EOLS, active.eol), encoding: labelOf(ENCODINGS, active.encoding),
  };
  for (const k in text) if (statusParts[k].textContent !== text[k]) statusParts[k].textContent = text[k];
}

async function showTree() {
  const box = $("#tree");
  box.hidden = !folder;
  if (!folder) return;
  const fill = async (path, into) => {
    let entries;
    try { entries = await invoke("list_folder", { path }); } catch (e) { into.textContent = words(e); return; }
    for (const e of entries) {
      const inside = make("div", { hidden: true });
      const button = make("button", { textContent: `${e.dir ? "▸" : " "} ${e.name}`, title: e.path });
      button.onclick = async () => {
        if (!e.dir) return openPath(e.path);
        inside.hidden = !inside.hidden;
        button.textContent = `${inside.hidden ? "▸" : "▾"} ${e.name}`;
        if (!inside.hidden) { inside.replaceChildren(); await fill(e.path, inside); }
      };
      into.append(button, ...(e.dir ? [inside] : []));
    }
  };
  const list = make("div");
  const head = make("h3", {}, make("span", { textContent: nameOf(folder) || folder, title: folder }), make("button", { textContent: "×", ariaLabel: "Close folder", onclick: () => { folder = null; showTree(); remember(); } }));
  box.replaceChildren(head, list);
  await fill(folder, list);
}

async function openFolder() {
  const path = await invoke("ask_folder", { folder });
  if (path) { folder = path; showTree(); remember(); }
}

// ---- Find in files ----

const find = $("#find");
function openFind() {
  closeCompare();
  find.hidden = false;
  const { main } = active.state.selection, chosen = active.state.sliceDoc(main.from, Math.min(main.to, main.from + 200));
  if (chosen && !chosen.includes("\n")) find.text.value = chosen;
  find.folder.value ||= folder ?? (active.path ? folderOf(active.path) : "");
  find.text.focus(); find.text.select();
}
find.browse.onclick = async () => { const path = await invoke("ask_folder", { folder: find.folder.value || null }); if (path) find.folder.value = path; };
find.close.onclick = () => { invoke("stop_search"); find.hidden = true; view.focus(); };
find.onkeydown = e => { if (e.key === "Escape") find.close.onclick(); };
let searches = 0;
find.onsubmit = async e => {
  e.preventDefault();
  const mine = ++searches, out = find.querySelector("output"), hits = $("#hits");
  out.textContent = "Searching...";
  hits.replaceChildren();
  const f = k => find.elements[k], query = { text: f("text").value, folder: f("folder").value, files: f("files").value, skip: f("skip").value, matchCase: f("matchCase").checked, wholeWord: f("wholeWord").checked, regex: f("regex").checked };
  try {
    const found = await invoke("find_in_files", { query });
    if (mine !== searches) return;
    out.textContent = `${found.hits.length.toLocaleString()}${found.cut ? " or more" : ""} in ${found.files.toLocaleString()} files${found.cut ? ". The list stops here." : ""}`;
    let last = null;
    for (const h of found.hits) {
      if (h.path !== last) hits.append(make("h4", { textContent: (last = h.path) }));
      hits.append(make("button", { type: "button", onclick: () => openPath(h.path, { line: h.line, from: h.column, to: h.column + h.to - h.from }) },
        make("em", { textContent: h.line }), h.text.slice(0, h.from), make("mark", { textContent: h.text.slice(h.from, h.to) }), h.text.slice(h.to)));
    }
  } catch (x) { if (mine === searches) out.textContent = words(x); }
};

// ---- Compare ----

let merge = null;
function closeCompare() {
  if (!merge) return;
  merge.destroy(); merge = null;
  $("#compare").hidden = true; $("#editor").hidden = false;
}
function compare(left, right) {
  closeCompare();
  const plain = [EditorView.editable.of(false), EditorView.lineWrapping];
  merge = new MergeView({ a: { doc: left, extensions: plain }, b: { doc: right, extensions: plain }, parent: $("#compare"), collapseUnchanged: { margin: 3, minSize: 8 } });
  $("#editor").hidden = true; $("#compare").hidden = false;
  toast("Press Escape to go back to the text.");
}
async function compareWith() {
  const choices = [...(active.path ? [["disk", "The file on the disk"]] : []), ...tabs.filter(t => t !== active).map(t => [t.id, t.name])];
  if (!choices.length) return tell("Nothing to compare with", "Open a second file first.");
  const list = make("select", {}, ...choices.map(([value, textContent]) => make("option", { value, textContent })));
  if ((await ask("Compare", `${active.name} with`, [["ok", "Compare"], ["no", "Cancel"]], list)) !== "ok") return;
  try {
    const other = list.value === "disk" ? (await invoke("open_file", { path: active.path, encoding: active.encoding })).text : tabs.find(t => t.id === list.value).state.doc;
    compare(other, active.state.doc);
  } catch (e) { await tell("Cannot compare", e); }
}

async function askLine() {
  const input = make("input", { value: String(active.state.doc.lineAt(active.state.selection.main.head).number), inputMode: "numeric" });
  setTimeout(() => input.select());
  if ((await ask("Go to line", `1 to ${active.state.doc.lines}`, [["ok", "Go"], ["no", "Cancel"]], input)) === "ok" && parseInt(input.value)) goTo(view, parseInt(input.value));
}

function openReplace() {
  openSearchPanel(view);
  view.dom.querySelector('.cm-search [name="replace"]')?.focus();
}

// ---- Commands and menus: name, key, what it does. Keys follow Notepad++. ----

const proper = s => s.toLowerCase().replace(/(^|[^\p{L}\p{N}'])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
const lines = tool => () => changeLines(view, l => lineTools[tool](l, settings.tabSize));
const edit = command => () => { command(view); view.focus(); };
const zoom = by => () => set("size", by ? Math.max(8, Math.min(40, settings.size + by)) : 14);
const step = by => () => activate(tabs[(tabs.indexOf(active) + by + tabs.length) % tabs.length]);
const check = (label, on, run) => ({ label, on, run });
const mark = key => v => () => { active[key] = v; active.forced = true; showTabs(); showStatus(); remember(); };
const line = "-";

const menus = {
  File: () => [
    ["New", "Ctrl+N", newTab], ["Open...", "Ctrl+O", async () => { for (const p of await invoke("ask_open", { folder: active.path ? folderOf(active.path) : folder })) await openPath(p); }],
    ["Open folder...", "", openFolder], ["Open closed file again", "Ctrl+Shift+T", () => closed.length && openPath(closed.pop())], line,
    ["Save", "Ctrl+S", () => saveTab(active)], ["Save as...", "Ctrl+Alt+S", () => saveTab(active, { as: true })], ["Save all", "Ctrl+Shift+S", saveAll],
    ["Read again from disk", "", () => askReload(active)], ["Show in Explorer", "", () => showInExplorer(active)], line,
    ["Close", "Ctrl+W", () => closeTab(active)], ["Close all others", "", () => closeMany(tabs.filter(t => t !== active))], ["Close all", "", () => closeMany([...tabs])],
    ["Next tab", "Ctrl+Tab", step(1)], ["Previous tab", "Ctrl+Shift+Tab", step(-1)],
    ...(recent.length ? [line, "Recent files", ...recent.map(p => [p, "", () => openPath(p)])] : []), line, ["Exit", "Alt+F4", close],
  ],
  Edit: () => [
    ["Undo", "Ctrl+Z", edit(undo)], ["Redo", "Ctrl+Y", edit(redo)], line,
    ["Cut line", "Ctrl+L", () => { view.dispatch({ selection: { anchor: view.state.selection.main.head } }); view.focus(); document.execCommand("cut"); }], ["Duplicate line", "Ctrl+D", edit(copyLineDown)], ["Delete line", "Ctrl+Shift+L", edit(deleteLine)], ["Move line up", "Ctrl+Shift+Up", edit(moveLineUp)], ["Move line down", "Ctrl+Shift+Down", edit(moveLineDown)],
    ["Comment on or off", "Ctrl+Q", edit(toggleComment)], ["Block comment", "Ctrl+Shift+Q", edit(toggleBlockComment)], ["Also select next match", "Ctrl+Alt+D", edit(selectNextOccurrence)], line,
    "Selected lines, or all", ["Join", "Ctrl+J", lines("join")], ["Sort A to Z", "", lines("sortUp")], ["Sort Z to A", "", lines("sortDown")], ["Sort by number", "", lines("sortNumbers")],
    ["Remove repeated lines", "", lines("unique")], ["Remove empty lines", "", lines("noEmpty")], ["Remove spaces at line ends", "", lines("trim")], ["Tabs to spaces", "", lines("toSpaces")], ["Spaces at line starts to tabs", "", lines("toTabs")], line,
    "Selected letters", ["UPPER CASE", "Ctrl+Shift+U", () => changeCase(view, s => s.toUpperCase())], ["lower case", "Ctrl+U", () => changeCase(view, s => s.toLowerCase())], ["First Letter Big", "", () => changeCase(view, proper)], line,
    ["Insert date and time", "", () => active.locked || view.dispatch(view.state.replaceSelection(new Date().toLocaleString()))],
  ],
  Search: () => [
    ["Find...", "Ctrl+F", () => openSearchPanel(view)], ["Replace...", "Ctrl+H", openReplace], ["Find next", "F3", edit(findNext)], ["Find previous", "Shift+F3", edit(findPrevious)], ["Find in files...", "Ctrl+Shift+F", openFind], line,
    ["Go to line...", "Ctrl+G", askLine], ["Go to matching bracket", "Ctrl+B", edit(cursorMatchingBracket)], line,
    ["Bookmark on or off", "Ctrl+F2", edit(bookmarks.toggle)], ["Next bookmark", "F2", edit(bookmarks.next)], ["Previous bookmark", "Shift+F2", edit(bookmarks.previous)], ["Remove all bookmarks", "", edit(bookmarks.clear)], line,
    ["Compare with...", "", compareWith],
  ],
  View: () => [
    check("Wrap long lines", settings.wrap, () => set("wrap", !settings.wrap)), check("Show spaces and tabs", settings.whitespace, () => set("whitespace", !settings.whitespace)), line,
    ["Bigger", "Ctrl++", zoom(1)], ["Smaller", "Ctrl+-", zoom(-1)], ["Normal size", "Ctrl+0", zoom(0)], line, ["Fold all", "Alt+0", edit(foldAll)], ["Unfold all", "Alt+Shift+0", edit(unfoldAll)], line,
    "Tab key", ...[2, 4, 8].map(n => check(`${n} wide`, settings.tabSize === n, () => set("tabSize", n))), check("Write spaces instead of tabs", settings.spaces, () => set("spaces", !settings.spaces)), line,
    "Theme", ...[["liquid", "Liquid glass"], ["dark", "Dark"], ["light", "Light"]].map(([k, l]) => check(l, settings.theme === k, () => set("theme", k))),
  ],
  Encoding: () => [
    "Line endings", ...EOLS.map(([k, l]) => check(l, active.eol === k, mark("eol")(k))), line, "Save as", ...ENCODINGS.map(([k, l]) => check(l, active.encoding === k, mark("encoding")(k))), line,
    "Read again as", ...ENCODINGS.map(([k, l]) => [l, "", () => askReload(active, k)]),
  ],
  Language: () => [check("Plain text", !active.language, () => setLanguage(active, "")), ...languages.map(l => check(l.name, active.language === l.name, () => setLanguage(active, l.name)))],
};

const keys = new Map();
active = { state: createState({ text: "", settings, onUpdate() {} }), locked: "" }; // Only for reading the keys below.
for (const items of Object.values(menus)) for (const i of items()) if (Array.isArray(i) && i[1]) keys.set(i[1], i[2]);
const editing = new Set(menus.Edit().filter(i => Array.isArray(i) && i[1]).map(i => i[1]));
active = null;

let popup = null;
function closeMenu() { popup?.remove(); popup = null; for (const b of $("#menu").children) b.ariaExpanded = "false"; }
function openMenu(button) {
  closeMenu();
  if (!active) return; // Still starting.
  if (button.textContent === "Edit") closeCompare(); // Its tools would change a text that is not in view.
  button.ariaExpanded = "true";
  const box = button.getBoundingClientRect(), up = box.top > innerHeight / 2;
  showPopup(menus[button.textContent](), box.left, up ? box.top - 4 : box.bottom + 4, up);
}
function showPopup(items, left, y, up = y > innerHeight / 2) {
  popup = make("div", { className: "popup", role: "menu" });
  for (const item of items) {
    if (item === line) popup.append(make("hr"));
    else if (typeof item === "string") popup.append(make("h3", { textContent: item }));
    else {
      const [label, key, run] = Array.isArray(item) ? item : [item.label, "", item.run];
      const b = make("button", { role: "menuitem", tabIndex: -1, onclick: () => { closeMenu(); view.focus(); run(); } }, make("i", { textContent: item.on ? "✓" : "" }), make("span", { textContent: label }), make("kbd", { textContent: key }));
      popup.append(b);
    }
  }
  document.body.append(popup);
  popup.style.left = `${Math.max(4, Math.min(left, innerWidth - popup.offsetWidth - 8))}px`;
  if (up) popup.style.bottom = `${innerHeight - y}px`; else popup.style.top = `${y}px`;
  popup.querySelector("button").focus();
}
for (const name of Object.keys(menus)) {
  const b = make("button", { textContent: name, ariaExpanded: "false", ariaHasPopup: "menu" });
  b.onclick = () => (b.ariaExpanded === "true" ? closeMenu() : openMenu(b));
  b.onpointerenter = () => { if (popup) openMenu(b); };
  $("#menu").append(b);
}
const menuButton = name => [...$("#menu").children].find(b => b.textContent === name);
statusParts.place.onclick = askLine;
for (const [part, menu] of [["language", "Language"], ["eol", "Encoding"], ["encoding", "Encoding"]]) statusParts[part].onclick = () => openMenu(menuButton(menu));

addEventListener("pointerdown", e => { if (popup && !e.target.closest(".popup, #menu, #status")) closeMenu(); });
// Stored at once when the window is left: a click on Start to shut down must not lose what was just typed.
addEventListener("blur", () => { closeMenu(); if (timer && restored) backUp(); });

const reserved = new Set(["F5", "Ctrl+R", "Ctrl+Shift+R", "Ctrl+P", "F7", "Ctrl+Shift+G", "F1"]); // The browser below would reload, print or the like.
addEventListener("keydown", e => {
  if (popup) {
    const all = [...popup.querySelectorAll("button")], at = all.indexOf(document.activeElement), top = [...$("#menu").children], here = top.findIndex(b => b.ariaExpanded === "true");
    const move = { ArrowDown: () => all[(at + 1) % all.length].focus(), ArrowUp: () => all.at(at - 1).focus(), ArrowRight: () => openMenu(top[(here + 1) % top.length]), ArrowLeft: () => openMenu(top.at(here - 1)), Escape: () => { closeMenu(); view.focus(); } }[e.key];
    if (move) { e.preventDefault(); e.stopPropagation(); move(); }
    return;
  }
  if (!active) { e.preventDefault(); return; }
  if (e.isComposing || e.getModifierState("AltGraph")) return; // AltGr writes characters on many keyboards and looks like Ctrl+Alt.
  if (e.key === "Escape" && merge) { closeCompare(); view.focus(); return; }
  // Alt with the number pad types a character by its code.
  const digit = (e.altKey ? /^Digit(\d)$/ : /^(?:Digit|Numpad)(\d)$/).exec(e.code)?.[1];
  const name = digit ?? ({ ArrowUp: "Up", ArrowDown: "Down", "=": "+", _: "-" }[e.key] ?? (e.key.length === 1 ? e.key.toUpperCase() : e.key));
  const plus = name === "+" || name === "-"; // Shift is needed for + on some keyboards.
  const key = `${e.ctrlKey ? "Ctrl+" : ""}${e.altKey ? "Alt+" : ""}${e.shiftKey && !plus ? "Shift+" : ""}${name}`;
  if ($("#ask").open) { if (reserved.has(key)) e.preventDefault(); return; }
  const run = keys.get(key);
  if (editing.has(key) && (merge || e.target.matches("input"))) return;
  if (run) { e.preventDefault(); e.stopPropagation(); if (key !== "Alt+F4") run(); else close(); }
  else if (reserved.has(key)) e.preventDefault();
}, true);
addEventListener("wheel", e => { if (e.ctrlKey) { e.preventDefault(); zoom(e.deltaY < 0 ? 1 : -1)(); } }, { passive: false });
addEventListener("contextmenu", e => { if (!e.target.closest(".cm-content, input")) e.preventDefault(); });
$("#tabs").addEventListener("wheel", e => { if (!e.ctrlKey) $("#tabs").scrollLeft += e.deltaY; }, { passive: true });
$("#tabs").addEventListener("dblclick", e => { if (e.target === $("#tabs")) newTab(); });

// ---- Start ----

await listen("closing", close);
try { await restore(); }
catch (e) { newTab(); tell("The tabs of the last time could not be read", `Nothing was deleted. Save your work as files this time.\n${words(e)}`); }
starting = false;
await listen("open-files", takeFiles);
await listen("tauri://drag-drop", async e => { for (const path of e.payload.paths) await openPath(path); });
await takeFiles();
addEventListener("focus", lookForChanges);
(async function watch() { await lookForChanges().catch(() => {}); setTimeout(watch, 3000); })();
document.documentElement.dataset.ready = "yes";
