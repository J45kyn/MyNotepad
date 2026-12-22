// Puts the page together in dist. Languages are loaded only when a file needs them.
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { build } from "esbuild";

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist");
for (const file of ["index.html", "style.css"]) cpSync(`ui/${file}`, `dist/${file}`);
await build({ entryPoints: ["ui/app.js"], outdir: "dist", bundle: true, splitting: true, format: "esm", target: "chrome120", minify: true, legalComments: "linked" });
