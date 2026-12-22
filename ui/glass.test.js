// node --test ui : text must stay readable when a white desktop shines through the glass, and in the other themes.
import assert from "node:assert";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("style.css", import.meta.url), "utf8");
const rust = readFileSync(new URL("../src-tauri/src/windows_ui.rs", import.meta.url), "utf8");

function read(color) {
  const hex = color.match(/^#(..)(..)(..)$/);
  if (hex) return [...hex.slice(1).map(h => parseInt(h, 16)), 1];
  const [r, g, b, a = 1] = color.match(/[\d.]+/g).map(Number);
  return [r, g, b, a];
}
const over = (top, below) => [0, 1, 2].map(i => top[i] * top[3] + below[i] * (1 - top[3]));
const light = c => c.slice(0, 3).map(v => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => { const [x, y] = [light(a), light(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

for (const theme of ["liquid", "dark", "light"]) test(`${theme}: all text is readable`, () => {
  const block = css.match(new RegExp(`data-theme="${theme}"\\] \\{([^}]*)\\}`))[1];
  const v = Object.fromEntries([...block.matchAll(/--([\w-]+): ([^;]+);/g)].map(m => [m[1], m[2]]));
  let ground = [255, 255, 255];
  if (theme === "liquid") {
    const [, a, b, g, r] = rust.match(/TINT: u32 = 0x(..)(..)_(..)(..)/).map(h => parseInt(h, 16));
    ground = over([r, g, b, a / 255], ground);
  }
  const page = over(read(v.page), ground), paper = over(read(v.paper), page), row = over(read(v.row), paper);
  const places = { panel: over(read(v.panel), page), paper, row, raised: over(read(v.raised), page), selected: over(read(v.selection), paper) };
  for (const [place, color] of Object.entries(places)) for (const name of ["text", "dim"]) {
    if (place === "selected" && name === "dim") continue;
    const c = contrast(read(v[name]), color);
    assert(c >= 4.5, `${name} on ${place}: ${c.toFixed(2)}`);
  }
  for (const name of Object.keys(v).filter(n => n.startsWith("c-"))) {
    const c = contrast(read(v[name]), row);
    assert(c >= 4.5, `${name}: ${c.toFixed(2)}`);
  }
});
