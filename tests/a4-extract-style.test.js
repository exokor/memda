'use strict';

// tools/a4-extract-style.js: verbatim extraction of a page's single inline <style> block into a
// stylesheet; the page's virtual text (tools/lib/a4-virtual.js) expands the marker back so the
// original page text is what tests, pins and lints read. The <link> sits exactly where the block was.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const realFs = require('node:fs');
// Fixtures here are split files that must be read PHYSICALLY; a Buffer read bypasses the A4 test fs
// hook (tools/lib/a4-test-fs.js) that hermetic runners preload and that would return the virtual text.
const fs = Object.assign(Object.create(realFs), {
  readFileSync(file, opts) {
    const buf = realFs.readFileSync(file);
    const enc = typeof opts === 'string' ? opts : opts && opts.encoding;
    return enc ? buf.toString(enc) : buf;
  },
});
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readVirtualSource, readLintSource } = require('../tools/lib/a4-virtual');
const { binScript } = require('../packages/shared/repo-root.js');

const BIN = binScript('a4-extract-style.js', __dirname);
const SPLIT_SECTION = binScript('split-section.js', __dirname);
const PAGE = `<!doctype html>
<html><head>
<link rel="stylesheet" href="/css/a.css">
<style>
body { margin: 0; }
  .x { color: red; }

/* comment with </b> and <b> */
</style>
<link rel="stylesheet" href="/css/b.css">
</head><body>hi</body></html>
`;

let dir;
before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a4-style-')); });
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function run(args) { return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' }); }

test('extracts the style block verbatim, keeps cascade position, virtual text is the original page', () => {
  const page = path.join(dir, 'public', 'p.html');
  fs.mkdirSync(path.dirname(page), { recursive: true });
  fs.writeFileSync(page, PAGE);
  const css = path.join(dir, 'public', 'css', 'p.css');
  const r = run([page, '--css', css, '--href', '/css/p.css']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(css, 'utf8'), 'body { margin: 0; }\n  .x { color: red; }\n\n/* comment with </b> and <b> */\n');
  const next = fs.readFileSync(page, 'utf8');
  assert.equal(next, `<!doctype html>
<html><head>
<link rel="stylesheet" href="/css/a.css">
<link rel="stylesheet" href="/css/p.css"><!-- @a4-style css/p.css -->
<link rel="stylesheet" href="/css/b.css">
</head><body>hi</body></html>
`);
  assert.equal(readVirtualSource(page), PAGE);
  assert.equal(readLintSource(page), PAGE);
  assert.equal(readVirtualSource(page, { withSections: true }).text, PAGE);
  // V line 6 is `  .x { color: red; }`: `where` maps it into the stylesheet
  const w = spawnSync(process.execPath, [SPLIT_SECTION, 'where', page, '6'], { encoding: 'utf8' });
  assert.match(w.stdout, /css[\\/]p\.css:2/);
});

test('refuses a page without exactly one bare <style> block', () => {
  const page = path.join(dir, 'two.html');
  fs.writeFileSync(page, '<style>\na{}\n</style>\n<style>\nb{}\n</style>\n');
  const r = run([page, '--css', path.join(dir, 'two.css'), '--href', '/two.css']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /exactly one/);
  assert.equal(fs.existsSync(path.join(dir, 'two.css')), false);
});

test('a script-split page keeps its style marker through rebuild --check and rebuild', () => {
  const root = path.join(dir, 'pkg2');
  const pub = path.join(root, 'public');
  fs.mkdirSync(pub, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"x"}\n');
  const page = path.join(pub, 'q.html');
  const original = `<html><head>
<style>
a { color: red; }
</style>
</head><body>
<script>
function one() { return 1; }
function two() { return one() + 1; }
function three() { return two() + 1; }
var out = three();
</script>
</body></html>
`;
  fs.writeFileSync(page, original);
  const cli = (args) => spawnSync(process.execPath, [SPLIT_SECTION, ...args], { encoding: 'utf8', cwd: root });
  const a = cli(['apply', page, '--from', '7', '--to', '9', '--out', path.join(pub, 'js', 'q', '01-fns.js')]);
  assert.equal(a.status, 0, a.stderr + a.stdout);
  const css = path.join(pub, 'css', 'q.css');
  const e = run([page, '--css', css, '--href', '/css/q.css']);
  assert.equal(e.status, 0, e.stderr);
  assert.equal(readVirtualSource(page), original);
  assert.equal(cli(['rebuild', page, '--check']).status, 0);
  assert.equal(cli(['rebuild', page]).status, 0);
  assert.match(fs.readFileSync(page, 'utf8'), /<!-- @a4-style css\/q\.css -->/);
  assert.equal(readVirtualSource(page), original);
});
