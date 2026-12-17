// tools/package.js: what goes into the Web Store zip, and what stops it being built.
// Works on made-up build folders in a temp directory; never touches build/ or dist/.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";

const TOOL = path.join(import.meta.dirname, "..", "tools", "package.js");

const MANIFEST = {
  manifest_version: 3,
  name: "Fixture",
  version: "1.2.3",
  icons: { 16: "icons/icon16.png" },
  action: { default_popup: "popup/popup.html", default_icon: { 16: "icons/icon16.png" } },
  background: { service_worker: "background/service-worker.js" },
  content_scripts: [{ matches: ["https://example.com/*"], js: ["content/page.js"] }],
  options_ui: { page: "options/options.html" },
};

const FILES = {
  "manifest.json": JSON.stringify(MANIFEST),
  "icons/icon16.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]),
  "background/service-worker.js": '"use strict";\nconsole.log("sw");\n',
  "content/page.js": "(() => { const café = 1; return café; })();\n",
  "popup/popup.html": '<!doctype html><link rel="stylesheet" href="popup.css"><script src="popup.js"></script>',
  "popup/popup.css": "body { margin: 0; }",
  "popup/popup.js": "void 0;",
  "options/options.html": '<!doctype html><script src="options.js"></script><a href="https://example.com/x">x</a>',
  "options/options.js": "void 0;",
};

/** A temp folder with a build/ made of FILES, changed by `change(files)`. */
function fixture(t, change = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xrt-package-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = { ...FILES };
  change(files);
  for (const [name, data] of Object.entries(files)) {
    const file = path.join(dir, "build", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
  const out = path.join(dir, "dist");
  const run = (...args) => {
    const res = spawnSync(process.execPath, [TOOL, "--build", path.join(dir, "build"), "--out", out, ...args], { encoding: "utf8" });
    return { code: res.status, text: res.stdout + res.stderr };
  };
  return { dir, out, files, run, zip: path.join(out, "xring-tools-1.2.3.zip") };
}

/** Read a zip the plain way: end record → central directory → each entry, inflated and CRC-checked. */
function unzip(file) {
  const buf = fs.readFileSync(file);
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, "end of central directory");
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const entries = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(at), 0x02014b50, "central header");
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const compressed = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLen);

    assert.equal(buf.readUInt32LE(local), 0x04034b50, "local header");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + compressed);
    const data = method === 8 ? zlib.inflateRawSync(raw) : raw;
    assert.equal(data.length, size, name);
    assert.equal(zlib.crc32(data) >>> 0, crc, `${name} crc`);
    entries[name] = data;
    at += 46 + nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return entries;
}

test("a good build is zipped: every file, forward-slash names, contents intact", (t) => {
  const f = fixture(t);
  const res = f.run();
  assert.equal(res.code, 0, res.text);
  assert.match(res.text, /xring-tools-1\.2\.3\.zip \(9 files/);

  const entries = unzip(f.zip);
  assert.deepEqual(Object.keys(entries).sort(), Object.keys(FILES).sort());
  for (const [name, data] of Object.entries(FILES)) assert.deepEqual(entries[name], Buffer.from(data), name);
});

test("only build/ goes in: hidden files are left out, and nothing from outside it", (t) => {
  const f = fixture(t, (files) => {
    files[".DS_Store"] = "x";
    files["popup/.cache"] = "x";
  });
  fs.writeFileSync(path.join(f.dir, "secret.txt"), "not in build/");
  assert.equal(f.run().code, 0);
  assert.deepEqual(Object.keys(unzip(f.zip)).sort(), Object.keys(FILES).sort());
});

test("an existing zip of the same version is not overwritten without --force", (t) => {
  const f = fixture(t);
  assert.equal(f.run().code, 0);
  const first = fs.readFileSync(f.zip);

  fs.writeFileSync(path.join(f.dir, "build", "popup", "popup.js"), "void 1;");
  const again = f.run();
  assert.equal(again.code, 1);
  assert.match(again.text, /already exists\. Bump "version"/);
  assert.deepEqual(fs.readFileSync(f.zip), first);

  assert.equal(f.run("--force").code, 0);
  assert.equal(unzip(f.zip)["popup/popup.js"].toString(), "void 1;");
});

const BROKEN = [
  ["no build", (files) => delete files["manifest.json"], /missing or incomplete\. Run: pnpm build/],
  ["a bad version", (files) => (files["manifest.json"] = JSON.stringify({ ...MANIFEST, version: "1.0-beta" })), /bad manifest version "1\.0-beta"/],
  ["a missing service worker", (files) => delete files["background/service-worker.js"], /manifest → background\/service-worker\.js not in package/],
  ["a missing content script", (files) => delete files["content/page.js"], /manifest → content\/page\.js not in package/],
  ["a missing icon", (files) => delete files["icons/icon16.png"], /manifest → icons\/icon16\.png not in package/],
  ["a missing options page", (files) => delete files["options/options.html"], /manifest → options\/options\.html not in package/],
  ["a script the popup page points to", (files) => delete files["popup/popup.js"], /popup\/popup\.html → popup\/popup\.js not in package/],
  ["a stylesheet the popup page points to", (files) => delete files["popup/popup.css"], /popup\/popup\.html → popup\/popup\.css not in package/],
  ["TypeScript source", (files) => (files["content/page.ts"] = "export {};"), /content\/page\.ts: TypeScript source in the package/],
  ["a script that does not parse", (files) => (files["content/page.js"] = "function ("), /content\/page\.js: syntax error/],
];

for (const [what, change, message] of BROKEN) {
  test(`refuses to package: ${what}`, (t) => {
    const f = fixture(t, change);
    const res = f.run();
    assert.equal(res.code, 1, res.text);
    assert.match(res.text, message);
    assert.ok(!fs.existsSync(f.zip), "no zip written");
  });
}

test("the real build passes the same checks", { skip: !fs.existsSync(path.join(import.meta.dirname, "..", "build", "manifest.json")) }, (t) => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "xrt-package-real-"));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const res = spawnSync(process.execPath, [TOOL, "--out", out], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stdout + res.stderr);

  const [zip] = fs.readdirSync(out);
  const names = Object.keys(unzip(path.join(out, zip)));
  assert.ok(names.includes("manifest.json") && names.includes("background/service-worker.js"));
  // Nothing but the extension itself: no sources, tests, docs, captures or tooling.
  const stray = names.filter((n) => /\.(ts|map|md)$|^(src|tests|docs|tools|reference|node_modules)\//.test(n));
  assert.deepEqual(stray, []);
});
