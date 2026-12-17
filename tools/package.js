#!/usr/bin/env node
/**
 * Build the Chrome Web Store upload: dist/xring-tools-<version>.zip
 *
 * Includes ONLY manifest.json, icons/ and src/. Never reference/ (buyer data and FastBound's
 * code), tests, docs, tools or node_modules.
 *
 * Checks before writing:
 *   - every file the manifest points to is in the package;
 *   - every <script src> / <link href> in packaged HTML resolves;
 *   - every packaged .js parses (node --check);
 *   - the version hasn't been packaged before (the Web Store needs a higher version for
 *     every upload). Use --force to overwrite an existing zip of the same version.
 *
 * Usage: npm run package          (runs the tests first)
 *        node tools/package.js [--force]
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const INCLUDE = ["manifest.json", "icons", "src"];
const force = process.argv.includes("--force");

function fail(msg) {
  console.error(`package: ${msg}`);
  process.exit(1);
}

/** All files under the INCLUDE roots, as forward-slash paths relative to ROOT. */
function collect() {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(ROOT, rel);
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(abs).sort()) {
        if (name.startsWith(".")) continue; // .DS_Store, editor droppings
        walk(rel ? `${rel}/${name}` : name);
      }
    } else {
      out.push(rel);
    }
  };
  for (const r of INCLUDE) {
    if (!fs.existsSync(path.join(ROOT, r))) fail(`missing ${r}`);
    walk(r);
  }
  return out;
}

/** Paths the manifest references. */
function manifestRefs(m) {
  const refs = [];
  const add = (p) => p && refs.push(p);
  add(m.background && m.background.service_worker);
  if (m.action) {
    add(m.action.default_popup);
    Object.values(m.action.default_icon || {}).forEach(add);
  }
  Object.values(m.icons || {}).forEach(add);
  for (const cs of m.content_scripts || []) [...(cs.js || []), ...(cs.css || [])].forEach(add);
  add(m.options_page);
  add(m.options_ui && m.options_ui.page);
  return refs;
}

function check(files, m) {
  const have = new Set(files);
  const problems = [];

  for (const ref of manifestRefs(m)) if (!have.has(ref)) problems.push(`manifest → ${ref} not in package`);

  // The service worker's importScripts paths are relative to its own location.
  const swPath = m.background && m.background.service_worker;
  if (swPath) {
    const sw = fs.readFileSync(path.join(ROOT, swPath), "utf8");
    const m2 = /importScripts\(([^)]*)\)/.exec(sw);
    if (m2) {
      for (const [, p] of m2[1].matchAll(/["']([^"']+)["']/g)) {
        const rel = path.posix.normalize(path.posix.join(path.posix.dirname(swPath), p));
        if (!have.has(rel)) problems.push(`${swPath} importScripts → ${rel} not in package`);
      }
    }
  }

  for (const f of files.filter((f) => f.endsWith(".html"))) {
    const html = fs.readFileSync(path.join(ROOT, f), "utf8");
    for (const [, p] of html.matchAll(/(?:src|href)="([^"#:]+)"/g)) {
      const rel = path.posix.normalize(path.posix.join(path.posix.dirname(f), p));
      if (!have.has(rel)) problems.push(`${f} → ${rel} not in package`);
    }
  }

  for (const f of files.filter((f) => f.endsWith(".js"))) {
    try {
      execFileSync(process.execPath, ["--check", path.join(ROOT, f)], { stdio: "pipe" });
    } catch (e) {
      problems.push(`${f}: syntax error\n${String(e.stderr || e.message).trim()}`);
    }
  }

  if (problems.length) fail(`checks failed:\n  ${problems.join("\n  ")}`);
}

// ---------------------------------------------------------------------------
// Minimal zip writer (deflate, forward-slash names, no extra fields)
// ---------------------------------------------------------------------------

function dosDateTime(d) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

function zip(entries) {
  const { time, date } = dosDateTime(new Date());
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const comp = zlib.deflateRawSync(data, { level: 9 });
    const crc = zlib.crc32(data) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    // extra len, comment len, disk no, internal attrs, external attrs = 0
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + comp.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

// ---------------------------------------------------------------------------

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
if (!/^\d+(\.\d+){0,3}$/.test(manifest.version || "")) fail(`bad manifest version "${manifest.version}"`);

const files = collect();
check(files, manifest);

fs.mkdirSync(DIST, { recursive: true });
const out = path.join(DIST, `xring-tools-${manifest.version}.zip`);
if (fs.existsSync(out) && !force) {
  fail(`${path.relative(ROOT, out)} already exists. Bump "version" in manifest.json (the Web Store requires a higher version for every upload), or use --force to rebuild it.`);
}

const buf = zip(files.map((name) => ({ name, data: fs.readFileSync(path.join(ROOT, name)) })));
fs.writeFileSync(out, buf);
console.log(`package: ${path.relative(ROOT, out)} (${files.length} files, ${(buf.length / 1024).toFixed(1)} KB)`);
for (const f of files) console.log(`  ${f}`);
