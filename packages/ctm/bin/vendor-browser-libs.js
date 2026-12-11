#!/usr/bin/env node
'use strict';

// Vendors the desktop page's browser libraries from exact-pinned npm packages into
// public/js/vendor/. Modeled on bin/vendor-xterm.js:
// each package's installed version and its package-lock.json row (version + integrity) are
// verified before any file is copied, and a sidecar <name>-<version>.json records the
// sha256 + bytes of every written file. Vendored files are never edited by hand.
// npm script: "vendor:browser-libs": "node bin/vendor-browser-libs.js"

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createResolver } = require('./lib/package-lock-resolve');

const ROOT = path.join(__dirname, '..');
// Layout-agnostic lockfile + installed-package resolution (tools' per-project lockfile, or
// the export's one hoisted npm-workspace lockfile): see bin/lib/package-lock-resolve.js.
const resolver = createResolver(ROOT);

// Each entry: npm package dir under node_modules, exact version, files to copy
// (target <- source, source relative to the package root), sidecar path.
const LIBS = [
  { pkg: 'marked-browser', realName: 'marked', version: '15.0.12',
    files: { 'public/js/vendor/marked-15.0.12.min.js': 'marked.min.js',
             'public/js/vendor/marked-15.0.12.LICENSE.md': 'LICENSE.md' },
    sidecar: 'public/js/vendor/marked-15.0.12.json' },
  { pkg: '@highlightjs/cdn-assets', version: '11.9.0',
    files: { 'public/js/vendor/highlight-11.9.0.min.js': 'highlight.min.js',
             'public/js/vendor/highlight-11.9.0.LICENSE': 'LICENSE' },
    sidecar: 'public/js/vendor/highlight-11.9.0.json' },
  { pkg: '@xterm/addon-fit', version: '0.11.0',
    files: { 'public/js/vendor/addon-fit-0.11.0.js': 'lib/addon-fit.js',
             'public/js/vendor/addon-fit-0.11.0.LICENSE': 'LICENSE' },
    sidecar: 'public/js/vendor/addon-fit-0.11.0.json' },
  { pkg: '@xterm/addon-search', version: '0.16.0',
    files: { 'public/js/vendor/addon-search-0.16.0.js': 'lib/addon-search.js',
             'public/js/vendor/addon-search-0.16.0.LICENSE': 'LICENSE' },
    sidecar: 'public/js/vendor/addon-search-0.16.0.json' },
  { pkg: 'html2canvas', version: '1.4.1',
    files: { 'public/js/vendor/html2canvas-1.4.1.min.js': 'dist/html2canvas.min.js',
             'public/js/vendor/html2canvas-1.4.1.LICENSE': 'LICENSE' },
    sidecar: 'public/js/vendor/html2canvas-1.4.1.json' },
];

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function writeIfChanged(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file) && fs.readFileSync(file).equals(data)) return false;
  fs.writeFileSync(file, data);
  return true;
}

function fail(message) {
  throw new Error(message);
}

// Verify one lib against node_modules and the lockfile; returns { lib, packageRoot, integrity }.
function verifyLib(lib, lock) {
  const packageRoot = resolver.installed(lib.pkg);
  const expectedName = lib.realName || lib.pkg;
  let installed;
  try {
    installed = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  } catch (error) {
    fail(lib.pkg + ': not installed (' + (error.code || error.message) + '); run npm ci');
  }
  if (installed.name !== expectedName) {
    fail(lib.pkg + ': expected package name ' + expectedName + ', found ' + installed.name);
  }
  if (installed.version !== lib.version) {
    fail(lib.pkg + ': expected version ' + lib.version + ', installed ' + installed.version);
  }
  const lockRow = resolver.row(lock, lib.pkg);
  if (!lockRow) fail(lib.pkg + ': no package-lock.json row');
  if (lockRow.version !== lib.version) {
    fail(lib.pkg + ': package-lock.json binds ' + lockRow.version + ', expected ' + lib.version);
  }
  if (typeof lockRow.integrity !== 'string' || !lockRow.integrity) {
    fail(lib.pkg + ': package-lock.json row has no integrity');
  }
  return { lib, packageRoot, integrity: lockRow.integrity };
}

function vendorAll(libs) {
  const lock = resolver.read();
  // Verify every lib before writing anything, so a mismatch never leaves a half-updated tree.
  const verified = libs.map((lib) => verifyLib(lib, lock));
  let changed = 0;
  for (const { lib, packageRoot, integrity } of verified) {
    const manifest = { package: lib.realName || lib.pkg, version: lib.version, integrity, files: {} };
    for (const [target, source] of Object.entries(lib.files)) {
      const sourcePath = path.join(packageRoot, source);
      if (!fs.existsSync(sourcePath)) fail(lib.pkg + ': missing source file ' + source);
      const data = fs.readFileSync(sourcePath);
      changed += writeIfChanged(path.join(ROOT, target), data) ? 1 : 0;
      manifest.files[target] = { sha256: sha256(data), bytes: data.length };
    }
    const manifestData = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    changed += writeIfChanged(path.join(ROOT, lib.sidecar), manifestData) ? 1 : 0;
  }
  return changed;
}

function main(libs = LIBS) {
  let changed;
  try {
    changed = vendorAll(libs);
  } catch (error) {
    console.error('[vendor-browser-libs] ' + error.message);
    process.exitCode = 1;
    return;
  }
  console.log('[vendor-browser-libs] ' + (changed ? 'updated ' + changed + ' artifact(s)' : 'artifacts already current'));
}

if (require.main === module) main();

module.exports = { LIBS, verifyLib, main };
