#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createResolver } = require('./lib/package-lock-resolve');

const ROOT = path.join(__dirname, '..');
const VERSION = '6.0.0';
const INTEGRITY = 'sha512-TQwDdQGtwwDt+2cgKDLn0IRaSxYu1tSUjgKarSDkUM0ZNiSRXFpjxEsvc/Zgc5kq5omJ+V0a8/kIM2WD3sMOYg==';
// Layout-agnostic lockfile + installed-package resolution; see bin/lib/package-lock-resolve.js.
const resolver = createResolver(ROOT);
const outputs = {
  'public/js/vendor/xterm-6.0.0-ctm.js': 'lib/xterm.js',
  'public/js/vendor/xterm.js.map': 'lib/xterm.js.map',
  'public/css/vendor/xterm-6.0.0-ctm.css': 'css/xterm.css',
  'public/js/vendor/xterm-6.0.0.LICENSE': 'LICENSE',
};

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function writeIfChanged(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file) && fs.readFileSync(file).equals(data)) return false;
  fs.writeFileSync(file, data);
  return true;
}

function main() {
  const packageRoot = resolver.installed('@xterm/xterm');
  const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  if (pkg.version !== VERSION) throw new Error('expected @xterm/xterm ' + VERSION + ', found ' + pkg.version);
  const lock = resolver.read();
  const lockRow = resolver.row(lock, '@xterm/xterm');
  if (!lockRow || lockRow.version !== VERSION || lockRow.integrity !== INTEGRITY) {
    throw new Error('package-lock does not bind the approved @xterm/xterm artifact');
  }
  const manifest = { version: VERSION, integrity: INTEGRITY, files: {} };
  let changed = 0;
  for (const [target, source] of Object.entries(outputs)) {
    const data = fs.readFileSync(path.join(packageRoot, source));
    changed += writeIfChanged(path.join(ROOT, target), data) ? 1 : 0;
    manifest.files[target] = { sha256: sha256(data), bytes: data.length };
  }
  const manifestData = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  changed += writeIfChanged(
    path.join(ROOT, 'public', 'js', 'vendor', 'xterm-6.0.0-ctm.json'),
    manifestData,
  ) ? 1 : 0;
  console.log('[vendor-xterm] ' + (changed ? 'updated ' + changed + ' artifact(s)' : 'artifacts already current'));
}

main();
