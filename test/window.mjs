// node test/window.mjs [folder for pictures]   Drives the real program with its own settings folder, without taking the focus.
// Needs the finished program: src-tauri/target/release/MyNotepad.exe
import assert from "node:assert";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const exe = path.resolve(import.meta.dirname, "../src-tauri/target/release/MyNotepad.exe");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "mynotepad-"));
const shots = process.argv[2];
const PORT = 9444;
const pause = ms => new Promise(r => setTimeout(r, ms));
const file = (name, content) => { const p = path.join(root, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); return p; };
let app, send, problems = [];

async function start(...files) {
  app = spawn(exe, files, { env: { ...process.env, MYNOTEPAD_DATA: path.join(root, "data"), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT} --disable-features=CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows --disable-renderer-backgrounding` } });
  app.over = new Promise(r => app.on("exit", r));
  let page;
  for (let i = 0; i < 60 && !page; i++) { await pause(250); page = await fetch(`http://127.0.0.1:${PORT}/json`).then(r => r.json()).then(l => l.find(p => p.type === "page"), () => null); }
  const ws = new WebSocket(page.webSocketDebuggerUrl), waiting = new Map();
  await new Promise(r => { ws.onopen = r; });
  let id = 0;
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    waiting.get(m.id)?.(m); waiting.delete(m.id);
    if (m.method === "Runtime.exceptionThrown") problems.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
    if (m.method === "Log.entryAdded" && m.params.entry.level === "error") problems.push(m.params.entry.text);
  };
  ws.onclose = () => { for (const done of waiting.values()) done({}); };
  send = (method, params = {}) => new Promise(r => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  await send("Runtime.enable"); await send("Log.enable"); await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await until(`document.documentElement?.dataset.ready === "yes"`);
}
async function js(expression) {
  const { result } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result?.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description);
  return result?.result.value;
}
async function until(expression, what = expression) {
  for (let i = 0; i < 60; i++) { if (await js(`!!(${expression})`)) return; await pause(100); }
  throw new Error(`never happened: ${what}`);
}
const codes = { Control: 17, Shift: 16, Alt: 18, Enter: 13, Escape: 27, Tab: 9, Home: 36, End: 35, ArrowDown: 40, ArrowUp: 38, F2: 113, F3: 114, F5: 116, "+": 187, "-": 189 };
async function key(combination) {
  const parts = combination.replace(/\+\+$/, "+plus").split("+").map(p => (p === "plus" ? "+" : p)), name = parts.pop();
  const modifiers = (parts.includes("Alt") ? 1 : 0) | (parts.includes("Ctrl") ? 2 : 0) | (parts.includes("Shift") ? 8 : 0);
  const code = /^[A-Z]$/.test(name) ? `Key${name}` : /^\d$/.test(name) ? `Digit${name}` : name;
  const event = { key: /^[A-Z]$/.test(name) && !parts.includes("Shift") ? name.toLowerCase() : name, code, modifiers, windowsVirtualKeyCode: codes[name] ?? name.charCodeAt(0) };
  // Right after a start the browser sometimes drops a made-up key press before it reaches the page: send it again then.
  const seen = () => js(`window.__keys ??= (addEventListener("keydown", () => window.__keys++, true), 0)`), before = await seen();
  for (let i = 0; i < 4 && (i === 0 || (await seen()) === before); i++) {
    await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...event });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
    await pause(i ? 300 : 40);
  }
}
const type = text => send("Input.insertText", { text });
const text = () => js(`document.querySelector("#editor .cm-content").cmTile?.view?.state.doc.toString() ?? document.querySelector("#editor .cm-content").innerText`);
const tabNames = () => js(`[...document.querySelectorAll(".tab span")].map(e => e.textContent).join("|")`);
const current = () => js(`document.querySelector('.tab[aria-selected="true"] span').textContent`);
const dirtyNow = () => js(`document.querySelector('.tab[aria-selected="true"]').classList.contains("dirty")`);
const status = () => js(`document.querySelector("#status").innerText`);
const answer = label => js(`[...document.querySelectorAll("#ask .buttons button")].find(b => b.textContent === ${JSON.stringify(label)}).click()`);
const menu = (name, item) => js(`(() => { [...document.querySelector("#menu").children].find(b => b.textContent === ${JSON.stringify(name)}).click(); const i = [...document.querySelectorAll(".popup button")].find(b => b.querySelector("span").textContent === ${JSON.stringify(item)}); if (!i) throw new Error("no " + ${JSON.stringify(item)}); i.click(); })()`);
async function shot(name) {
  if (!shots) return;
  const { result } = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(result.data, "base64"));
}
async function step(name, run) {
  try { await run(); console.log("ok    " + name); }
  catch (e) { process.exitCode = 1; console.log(`WRONG ${name}: ${e.message}`); await shot("wrong-" + name.replace(/\W+/g, "-")); }
}

const code = file("code.js", "// hello\r\nfunction add(a, b) {\r\n  return a + b; // sum\r\n}\r\nconst text = \"two words\";\r\n");
const western = file("western.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
const batch = file("run.bat", "@echo off\r\nrem note\r\nset NAME=x\r\necho %NAME%\r\n");
const binary = file("picture.bin", Buffer.from([0x89, 0x50, 0, 0, 1, 2, 0, 255, 0, 0, 9]));
file("tree/a.txt", "one needle\n\u{1F600} second needle here\n"); file("tree/sub/b.txt", "NEEDLE\n");

try {
  await start(code);
  await step("opens the file from the command line with colors", async () => {
    assert.equal(await tabNames(), "code.js");
    await until(`document.querySelector("#editor .cm-line span") && document.querySelector("#status").innerText.includes("JavaScript")`);
    assert.match(await status(), /Windows \(CR LF\)[\s\S]*UTF-8/);
    const color = await js(`getComputedStyle(document.querySelector("#editor .cm-line span")).color`);
    assert.equal(color, "rgb(170, 180, 197)", "the comment has its color");
    await shot("1-code");
  });
  await step("typing marks the tab, saving keeps line endings", async () => {
    await js(`document.querySelector("#editor .cm-content").focus()`);
    assert.equal(await dirtyNow(), false);
    await key("Ctrl+Home"); await type("/* new */ ");
    assert.equal(await dirtyNow(), true);
    await key("Ctrl+S"); await until(`!document.querySelector(".tab.dirty")`);
    const saved = fs.readFileSync(code, "utf8");
    assert(saved.startsWith("/* new */ // hello\r\nfunction"), saved.slice(0, 40));
    assert(!/[^\r]\n/.test(saved));
  });
  await step("keys of Notepad++", async () => {
    await key("Ctrl+N"); assert.equal(await current(), "new 1");
    await type("b\nc\na\nb"); await key("Ctrl+D"); assert.equal(await text(), "b\nc\na\nb\nb");
    await menu("Edit", "Sort A to Z"); assert.equal(await text(), "a\nb\nb\nb\nc");
    await menu("Edit", "Remove repeated lines"); assert.equal(await text(), "a\nb\nc");
    await key("Ctrl+End"); await key("Ctrl+Shift+ArrowUp"); assert.equal(await text(), "a\nc\nb");
    await key("Ctrl+Shift+L"); assert.equal(await text(), "a\nb");
    await key("Ctrl+A"); await key("Ctrl+Shift+U"); assert.equal(await text(), "A\nB");
    await key("Ctrl+J"); assert.equal(await text(), "A B");
    await key("Ctrl+Z"); assert.equal(await text(), "A\nB");
    const before = await js(`performance.timeOrigin`); await key("F5"); await key("Ctrl+R"); await pause(300); assert.equal(await js(`performance.timeOrigin`), before, "F5 must not reload");
  });
  await step("find, replace, go to line, bookmarks", async () => {
    await key("Ctrl+F"); await until(`document.querySelector('.cm-search [name="search"]')`);
    await js(`(() => { const i = document.querySelector('.cm-search [name="search"]'); i.value = "B"; i.dispatchEvent(new Event("change", { bubbles: true })); i.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true })); })()`);
    await key("F3"); assert.match(await status(), /Line 2, column 2, 1 selected/);
    await shot("2-find");
    await js(`document.querySelector('.cm-search [name="search"]').focus()`); await key("Ctrl+D"); await key("Ctrl+Shift+L"); assert.equal(await text(), "A\nB", "keys in the search field leave the text alone");
    await key("Escape"); await until(`!document.querySelector(".cm-search")`);
    await key("Ctrl+G"); await until(`document.querySelector("#ask").open`); await js(`document.querySelector("#ask input").value = "1"`); await answer("Go");
    await until(`document.querySelector("#status").innerText.includes("Line 1,")`);
    await key("Ctrl+F2"); await until(`document.querySelector(".mark")`); await key("Ctrl+End"); await key("F2"); assert.match(await status(), /Line 1,/);
  });
  await step("zoom, wrap, spaces and themes", async () => {
    await key("Ctrl++"); assert.equal(await js(`getComputedStyle(document.querySelector("#editor .cm-editor")).fontSize`), "15px"); await key("Ctrl+0");
    await menu("View", "Wrap long lines"); await until(`document.querySelector("#editor .cm-lineWrapping")`); await menu("View", "Wrap long lines");
    for (const theme of ["Light", "Dark", "Liquid glass"]) { await menu("View", theme); await pause(150); await shot("3-" + theme); }
    assert.equal(await js(`document.documentElement.dataset.theme`), "liquid");
    await js(`[...document.querySelector("#menu").children][1].click()`); await shot("4-menu"); await key("Escape");
  });
  await step("find in files opens the hit", async () => {
    await key("Ctrl+Shift+F");
    await js(`(() => { const f = document.querySelector("#find"); f.text.value = "needle"; f.folder.value = ${JSON.stringify(path.join(root, "tree"))}; f.requestSubmit(); })()`);
    await until(`document.querySelectorAll("#hits button").length === 3`);
    await shot("5-find-in-files");
    await js(`[...document.querySelectorAll("#hits button")].find(b => b.textContent.includes("second")).click()`);
    await until(`document.querySelector("#status").innerText.includes("Line 2, column 17, 6 selected")`, "the hit is selected");
    await js(`document.querySelector("#find").elements.close.click()`);
  });
  await step("notices a change by another program", async () => {
    fs.writeFileSync(path.join(root, "tree/a.txt"), "other text\n");
    await until(`document.querySelector("#editor .cm-content").innerText.startsWith("other text")`);
    await type("mine "); fs.writeFileSync(path.join(root, "tree/a.txt"), "third text\n");
    await key("Ctrl+S"); await until(`document.querySelector("#ask").open`); assert.equal(fs.readFileSync(path.join(root, "tree/a.txt"), "utf8"), "third text\n");
    await answer("Save mine"); await until(`!document.querySelector('.tab[aria-selected="true"].dirty')`);
    assert.match(fs.readFileSync(path.join(root, "tree/a.txt"), "utf8"), /mine/);
    await key("Ctrl+Z"); await key("Ctrl+Y"); // Undo still works after the text was read again.
  });
  await step("closing a changed tab asks first", async () => {
    await type("x"); await key("Ctrl+W"); await until(`document.querySelector("#ask").open`); await shot("6-question"); await answer("Cancel"); assert.equal(await current(), "a.txt");
    await key("Ctrl+W"); await until(`document.querySelector("#ask").open`); await answer("Don't save"); await until(`![...document.querySelectorAll(".tab span")].some(e => e.textContent === "a.txt")`);
    await key("Ctrl+Shift+T"); await until(`document.querySelector('.tab[aria-selected="true"] span').textContent === "a.txt"`);
  });
  const names = await tabNames();
  await js(`window.__TAURI__.core.invoke("stay_open")`);
  await step("closing the window keeps unsaved text", async () => {
    await js(`[...document.querySelectorAll(".tab")].find(e => e.textContent.startsWith("new 1")).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`);
    await js(`document.querySelector("#editor .cm-content").focus()`); await key("Ctrl+End"); await type(" unsaved é\u{1F600}");
    void menu("File", "Exit"); await Promise.race([app.over, pause(8000).then(() => { throw new Error("it did not close"); })]);
    await start(western, batch, binary);
    assert.equal(await tabNames(), names + "|western.txt|run.bat|picture.bin");
    await js(`[...document.querySelectorAll(".tab")].find(e => e.textContent.startsWith("new 1")).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`);
    assert.equal(await text(), "A\nB unsaved é\u{1F600}"); assert.equal(await dirtyNow(), true);
  });
  await step("encodings, batch colors, files that are not text", async () => {
    const go = name => js(`[...document.querySelectorAll(".tab")].find(e => e.textContent.startsWith("${name}")).dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))`);
    await go("western"); assert.equal(await text(), "café\n"); assert.match(await status(), /Windows-1252/);
    await menu("Encoding", "UTF-8"); await key("Ctrl+S"); await until(`!document.querySelector('.tab[aria-selected="true"].dirty')`);
    assert.equal(fs.readFileSync(western, "utf8"), "café\n");
    await go("run"); await until(`document.querySelector("#status").innerText.includes("Batch") && document.querySelector("#editor .cm-line span")`); await shot("7-batch");
    await go("picture"); await until(`!document.querySelector("#banner").hidden`); await key("Ctrl+S"); await until(`document.querySelector("#ask").open`); await answer("OK");
    assert.equal(fs.readFileSync(binary).length, 11);
  });
  await step("survives being killed", async () => {
    await key("Ctrl+N"); await type("typed just before the crash"); await pause(2600);
    app.kill(); await app.over; await pause(500); await start();
    assert.equal(await text(), "typed just before the crash");
  });
  await step("leaving the window stores the text at once", async () => {
    await type(" and left"); await js(`window.dispatchEvent(new Event("blur"))`); await pause(400);
    app.kill(); await app.over; await pause(500); await start();
    assert.equal(await text(), "typed just before the crash and left");
  });
  await step("right-click on a tab", async () => {
    await key("Ctrl+N");
    const count = () => js(`document.querySelectorAll(".tab").length`), before = await count();
    await js(`document.querySelector(".tab").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 40 }))`);
    await shot("8-tab-menu");
    await js(`[...document.querySelectorAll(".popup button span")].find(e => e.textContent === "Close").click()`);
    await pause(200);
    if (await js(`document.querySelector("#ask").open`)) await answer("Don't save");
    await until(`document.querySelectorAll(".tab").length === ${before - 1}`);
  });
  await step("the window comes back where it was", async () => {
    void menu("File", "Exit"); await app.over;
    const stored = path.join(root, "data", "window.json"), place = JSON.parse(fs.readFileSync(stored, "utf8"));
    fs.writeFileSync(stored, JSON.stringify({ ...place, x: 100, y: 100, width: 900, height: 600, maximized: false }));
    await start();
    assert.equal(await js(`Math.round(innerWidth * devicePixelRatio)`), 900);
  });
  await step("a large file opens and scrolls", async () => {
    const big = file("big.log", "a line of a log file with some words in it 0123456789\n".repeat(1_500_000)), begin = Date.now();
    void menu("File", "Exit"); await app.over; await start(big);
    await until(`document.querySelector("#status").innerText.includes("1,500,001 lines")`);
    const opened = Date.now() - begin; await key("Ctrl+End"); const typed = Date.now(); await type("x"); await js("1");
    console.log(`      80 MB: open after ${opened} ms, one key ${Date.now() - typed} ms`);
    await key("Ctrl+Z");
  });
  await step("no errors in the page", () => assert.deepEqual(problems, []));
} finally {
  app.kill(); await app.over; await pause(800);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 400 });
}
