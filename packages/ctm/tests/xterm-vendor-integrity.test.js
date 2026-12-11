'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
const manifestPath = path.join(root, 'public', 'js', 'vendor', 'xterm-6.0.0-ctm.json');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('browser xterm is an exact locally generated 6.0.0 artifact with license and hashes', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.devDependencies['@xterm/xterm'], '6.0.0');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.version, '6.0.0');
  assert.equal(
    manifest.integrity,
    'sha512-TQwDdQGtwwDt+2cgKDLn0IRaSxYu1tSUjgKarSDkUM0ZNiSRXFpjxEsvc/Zgc5kq5omJ+V0a8/kIM2WD3sMOYg==',
  );
  for (const relative of [
    'public/js/vendor/xterm-6.0.0-ctm.js',
    'public/js/vendor/xterm.js.map',
    'public/css/vendor/xterm-6.0.0-ctm.css',
    'public/js/vendor/xterm-6.0.0.LICENSE',
  ]) {
    const file = path.join(root, relative);
    assert.ok(fs.existsSync(file), relative + ' missing');
    assert.equal(sha256(file), manifest.files[relative].sha256);
  }
});

test('dashboard loads local xterm core and patch before terminal construction', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  assert.doesNotMatch(html, /cdn\.jsdelivr\.net\/npm\/@xterm\/xterm/);
  const core = html.indexOf('js/vendor/xterm-6.0.0-ctm.js');
  const patch = html.indexOf('js/xterm-ctm-patches.js');
  const fit = html.indexOf('/js/vendor/addon-fit-0.11.0.js');
  assert.ok(core >= 0);
  assert.ok(patch > core);
  assert.ok(fit > patch);
});
