#!/usr/bin/env node
/**
 * Build the extension into build/ (load this folder with "Load unpacked").
 *
 * Each entry point is bundled into one classic script (content scripts and the service worker
 * can't be ES modules that import other files without a bundler). Everything else in src/
 * that isn't TypeScript (manifest, HTML, CSS) and icons/ is copied as it is.
 *
 * Usage: npm run build
 */
import fs from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const ROOT = path.join(import.meta.dirname, "..");
const SRC = path.join(ROOT, "src");
const OUT = path.join(ROOT, "build");

/** Entry points, relative to src/. `globalName` exposes the entry's exports (used by tests). */
const ENTRIES = [
  { in: "background/service-worker.ts" },
  { in: "content/fastbound.ts" },
  { in: "content/nics.ts", globalName: "XRT" },
  { in: "content/nics-sametab.ts" },
  { in: "popup/popup.ts" },
  { in: "options/options.ts" },
];

fs.rmSync(OUT, { recursive: true, force: true });

for (const entry of ENTRIES) {
  await build({
    entryPoints: [path.join(SRC, entry.in)],
    outfile: path.join(OUT, entry.in.replace(/\.ts$/, ".js")),
    bundle: true,
    format: "iife",
    globalName: entry.globalName,
    target: "chrome111",
    charset: "utf8",
    legalComments: "none",
    logLevel: "warning",
  });
}

/** Copy static files (anything that isn't TypeScript). */
function copyStatic(from, to) {
  for (const item of fs.readdirSync(from, { withFileTypes: true })) {
    if (item.name.startsWith(".")) continue;
    const src = path.join(from, item.name);
    const dst = path.join(to, item.name);
    if (item.isDirectory()) copyStatic(src, dst);
    else if (!item.name.endsWith(".ts")) {
      fs.mkdirSync(to, { recursive: true });
      fs.copyFileSync(src, dst);
    }
  }
}
copyStatic(SRC, OUT);
copyStatic(path.join(ROOT, "icons"), path.join(OUT, "icons"));

console.log(`build: ${path.relative(ROOT, OUT)}${path.sep} (${ENTRIES.length} bundles)`);
