// The typing area: CodeMirror with the keys and line tools of Notepad++.
import { autocompletion, closeBrackets, closeBracketsKeymap, completeAnyWord, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentOnInput, indentUnit, LanguageDescription, LanguageSupport,
  StreamLanguage, syntaxHighlighting,
} from "@codemirror/language";
import { languages as known } from "@codemirror/language-data";
import { closeSearchPanel, highlightSelectionMatches, search } from "@codemirror/search";
import { Compartment, Transaction, EditorSelection, EditorState, RangeSet, StateEffect, StateField, Text } from "@codemirror/state";
import {
  crosshairCursor, drawSelection, dropCursor, EditorView, gutter, GutterMarker, highlightActiveLine, highlightActiveLineGutter,
  highlightSpecialChars, highlightWhitespace, keymap, lineNumbers, rectangularSelection,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

// ---- Languages ----

const batchWords = /^(?:call|cd|chdir|choice|cls|copy|color|date|defined|del|dir|do|echo|else|endlocal|equ|errorlevel|exist|exit|for|geq|goto|gtr|if|in|leq|lss|md|mkdir|move|neq|not|nul|off|on|pause|popd|pushd|rd|reg|ren|rmdir|set|setlocal|shift|start|taskkill|timeout|title|type|xcopy|robocopy)$/i;
const batch = StreamLanguage.define({
  name: "batch",
  token(s) {
    if (s.sol()) s.eatSpace();
    if (s.match(/^(?:@?rem\b|::).*/i)) return "comment";
    if (s.match(/^%%?~?[\w*]+(?::[^%]*)?%?|^![\w]+!/)) return "propertyName";
    if (s.match(/^"[^"]*"?/)) return "string";
    if (s.match(/^:\w+/)) return "labelName";
    if (s.match(/^\d+\b/)) return "number";
    if (s.match(/^[A-Za-z_]\w*/)) return batchWords.test(s.current()) ? "keyword" : null;
    s.next();
    return null;
  },
  languageData: { commentTokens: { line: "REM " } },
});

export const languages = [
  ...known,
  LanguageDescription.of({ name: "Batch", extensions: ["bat", "cmd"], support: new LanguageSupport(batch) }),
].sort((a, b) => a.name.localeCompare(b.name));

// Endings that the list does not know.
const alike = { cfg: "a.ini", conf: "a.ini", config: "a.xml", csproj: "a.xml", meta: "a.xml", xaml: "a.xml", svg: "a.xml", mts: "a.ts", cts: "a.ts" };

export function languageFor(name) {
  const ending = name.split(".").pop().toLowerCase();
  return LanguageDescription.matchFilename(languages, alike[ending] ?? name)?.name ?? "";
}

// ---- Colors: the values are CSS variables, so a theme change needs nothing here ----

const colors = HighlightStyle.define([
  { tag: [t.comment, t.meta], color: "var(--c-comment)", fontStyle: "italic" },
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: "var(--c-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp, t.inserted], color: "var(--c-string)" },
  { tag: [t.number, t.bool, t.null, t.atom, t.constant(t.name)], color: "var(--c-number)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: "var(--c-function)" },
  { tag: [t.typeName, t.className, t.namespace, t.tagName], color: "var(--c-type)" },
  { tag: [t.propertyName, t.attributeName, t.special(t.variableName)], color: "var(--c-property)" },
  { tag: [t.heading, t.strong], fontWeight: "bold", color: "var(--c-type)" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.link, textDecoration: "underline", color: "var(--c-function)" },
  { tag: [t.invalid, t.deleted], color: "var(--c-bad)" },
]);

// ---- Bookmarks ----

const toggleMark = StateEffect.define({ map: (pos, change) => change.mapPos(pos) });
const clearMarks = StateEffect.define();
const dot = new (class extends GutterMarker {
  toDOM() { return Object.assign(document.createElement("span"), { className: "mark" }); }
})();
const marks = StateField.define({
  create: () => RangeSet.empty,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(clearMarks)) set = RangeSet.empty;
      if (!e.is(toggleMark)) continue;
      let had = false;
      set.between(e.value, e.value, () => { had = true; });
      set = had ? set.update({ filter: from => from !== e.value }) : set.update({ add: [dot.range(e.value)], sort: true });
    }
    return set;
  },
});

export function markedLines(state) {
  const lines = [];
  state.field(marks).between(0, state.doc.length, from => { lines.push(state.doc.lineAt(from).number); });
  return lines;
}

const mark = (view, pos) => view.dispatch({ effects: toggleMark.of(view.state.doc.lineAt(pos).from) });

function goToMark(direction) {
  return view => {
    const all = markedLines(view.state), here = view.state.doc.lineAt(view.state.selection.main.head).number;
    if (!all.length) return;
    const line = direction > 0 ? all.find(l => l > here) ?? all[0] : all.findLast(l => l < here) ?? all.at(-1);
    goTo(view, line);
  };
}

export const bookmarks = {
  toggle: view => mark(view, view.state.selection.main.head),
  next: goToMark(1),
  previous: goToMark(-1),
  clear: view => view.dispatch({ effects: clearMarks.of(null) }),
};

// ---- The state of one tab ----

const language = new Compartment(), look = new Compartment(), lock = new Compartment();
/** Above this size colors and word lists cost more than they give. */
const PLAIN_ABOVE = 5_000_000;

/** What the settings change. The same for every tab. */
function lookOf(s) {
  return [
    s.wrap ? EditorView.lineWrapping : [],
    s.whitespace ? highlightWhitespace() : [],
    EditorState.tabSize.of(s.tabSize),
    indentUnit.of(s.spaces ? " ".repeat(s.tabSize) : "\t"),
  ];
}

export const applyLook = settings => look.reconfigure(lookOf(settings));
export const applyLock = locked => lock.reconfigure(EditorState.readOnly.of(locked));

export async function languageEffect(name, doc) {
  const found = doc.length > PLAIN_ABOVE ? null : languages.find(l => l.name === name);
  return language.reconfigure(found ? await found.load() : []);
}

export function createState({ text, cursor = 0, bookmarked = [], locked = false, settings, onUpdate }) {
  const doc = typeof text === "string" ? Text.of(text.split(/\r\n?|\n/)) : text;
  const at = bookmarked.filter(l => l >= 1 && l <= doc.lines).map(l => dot.range(doc.line(l).from));
  return EditorState.create({
    doc,
    selection: { anchor: Math.min(cursor, doc.length) },
    extensions: [
      marks.init(() => RangeSet.of(at, true)),
      gutter({ class: "marks", markers: v => v.state.field(marks), domEventHandlers: { mousedown: (v, line) => { mark(v, line.from); return true; } } }),
      lineNumbers(), highlightActiveLineGutter(), foldGutter(), highlightSpecialChars(), history(), drawSelection(), dropCursor(),
      EditorState.allowMultipleSelections.of(true), indentOnInput(), syntaxHighlighting(colors), bracketMatching(), closeBrackets(),
      autocompletion(), doc.length > PLAIN_ABOVE ? [] : EditorState.languageData.of(() => [{ autocomplete: completeAnyWord }]),
      rectangularSelection(), crosshairCursor(), highlightActiveLine(), highlightSelectionMatches(), search({ top: true }),
      keymap.of([{ key: "Escape", run: closeSearchPanel, scope: "editor search-panel" }, ...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, indentWithTab]),
      language.of([]), look.of(lookOf(settings)), lock.of(EditorState.readOnly.of(locked)),
      EditorView.updateListener.of(onUpdate),
    ],
  });
}

// ---- Tools ----

export function goTo(view, line, from = 0, to = from) {
  const l = view.state.doc.line(Math.max(1, Math.min(line, view.state.doc.lines)));
  const range = EditorSelection.range(Math.min(l.from + from, l.to), Math.min(l.from + to, l.to));
  view.dispatch({ selection: range, effects: EditorView.scrollIntoView(range, { y: "center" }) });
  view.focus();
}

/** Changes the selected lines, or all lines when nothing is selected. `change` gets and returns a list of lines. */
export function changeLines(view, change) {
  const { state } = view, { main } = state.selection;
  if (state.readOnly) return;
  const first = main.empty ? state.doc.line(1) : state.doc.lineAt(main.from);
  let last = main.empty ? state.doc.line(state.doc.lines) : state.doc.lineAt(main.to);
  if (!main.empty && last.from === main.to && last.number > first.number) last = state.doc.line(last.number - 1); // Only its start is selected.
  const old = state.sliceDoc(first.from, last.to).split("\n");
  // The empty piece behind a last line end is not a line to sort.
  const tail = main.empty && old.length > 1 && old.at(-1) === "" ? old.splice(-1) : [];
  const now = [...change(old), ...tail].join("\n");
  if (now === state.sliceDoc(first.from, last.to)) return;
  view.dispatch({
    changes: { from: first.from, to: last.to, insert: now },
    selection: main.empty ? { anchor: first.from } : { anchor: first.from, head: first.from + now.length },
    userEvent: "input",
  });
}

const byName = new Intl.Collator(undefined, { numeric: false }).compare;
const number = line => { const m = line.match(/-?\d+(?:\.\d+)?/); return m ? Number(m[0]) : Infinity; };
export const lineTools = {
  sortUp: lines => [...lines].sort(byName),
  sortDown: lines => [...lines].sort((a, b) => byName(b, a)),
  sortNumbers: lines => [...lines].sort((a, b) => number(a) - number(b) || 0),
  unique: lines => [...new Set(lines)],
  noEmpty: lines => lines.filter(l => l.trim() !== ""),
  trim: lines => lines.map(l => l.trimEnd()),
  join: lines => [lines.map((l, i) => (i ? l.trim() : l.trimEnd())).filter((l, i) => i === 0 || l).join(" ")],
  toSpaces: (lines, size) => lines.map(l => { let n = 0, out = ""; for (const c of l) { const w = c === "\t" ? size - (n % size) : 1; out += c === "\t" ? " ".repeat(w) : c; n += w; } return out; }),
  toTabs: (lines, size) => lines.map(l => l.replace(/^[\t ]+/, s => "\t".repeat(width(s, size) / size) + " ".repeat(width(s, size) % size))),
};
function width(space, size) {
  let n = 0;
  for (const c of space) n += c === "\t" ? size - (n % size) : 1;
  return n;
}

/** Changes the letters of every selection. */
export function changeCase(view, change) {
  if (view.state.readOnly) return;
  view.dispatch(view.state.changeByRange(range => {
    const word = range.empty ? view.state.wordAt(range.head) ?? range : range;
    const insert = change(view.state.sliceDoc(word.from, word.to));
    return { changes: { from: word.from, to: word.to, insert }, range: EditorSelection.range(word.from, word.from + insert.length) };
  }), { userEvent: "input" });
}

export const notUndoable = Transaction.addToHistory.of(false);
export { EditorView, Text };
