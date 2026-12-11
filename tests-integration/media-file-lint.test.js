'use strict';
// @test-inputs: ../tools/media-file-lint.js ../tools/git-test-env.js

// Integration tier for tools/media-file-lint.js. Every fixture is a real, index-backed git repo in
// a temp dir (the lint enumerates with `git ls-files` / `git diff --cached`), so extension,
// signature and content-hash judgements are exercised end to end. No real HOME is read and every
// git spawn goes through tools/git-test-env.js. Every planted value is a generic magic number or
// plain English, so this file names no private term and ships no real image.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root');
const { sanitizedGitEnv } = require('../tools/git-test-env');

const LINT = binScript('media-file-lint.js', __dirname);

const tmpRoots = [];
after(() => { for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true }); });

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
}

/** A real index-backed fixture repo; files are written and staged (a commit is added only when asked). */
function makeRepo(files, { commit = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'media-file-')));
  tmpRoots.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  writeFiles(root, files);
  git(root, ['add', '-A']);
  if (commit) git(root, ['commit', '-q', '-m', 'seed']);
  return root;
}

function runLint(root, args = []) {
  const result = spawnSync(process.execPath, [LINT, '--root', root, ...args], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function jsonLine(stdout) {
  return JSON.parse(stdout.trim().split('\n').pop());
}

// Generic media byte strings -- built here, never copied from a real capture.
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const pngBytes = (junk = 'JUNK') => Buffer.concat([PNG_HEADER, Buffer.from(junk)]);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ---------------------------------------------------------------------------------------------

test('a staged .png (PNG header plus junk) is refused with media-extension', (t) => {
  const root = makeRepo({ 'docs/shot.png': pngBytes() });
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^docs\/shot\.png media-file media-extension$/m);
  assert.match(run.stderr, /screenshots and recordings never go in the source/);
});

test('a PNG signature under a text name is refused with media-signature', (t) => {
  const root = makeRepo({ 'notes.txt': pngBytes('not really text') });
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^notes\.txt media-file media-signature$/m);
});

test('.mov and .heic files are refused by extension', (t) => {
  const root = makeRepo({ 'a/clip.mov': 'x'.repeat(64), 'b/photo.heic': 'y'.repeat(64) });
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^a\/clip\.mov media-file media-extension$/m);
  assert.match(run.stdout, /^b\/photo\.heic media-file media-extension$/m);
});

test('an allowlisted icon with a matching hash passes', (t) => {
  const bytes = pngBytes('icon-bytes');
  const root = makeRepo({
    'app/icon.png': bytes,
    'lint/media-files.allow.json': JSON.stringify({
      files: [{ path: 'app/icon.png', sha256: sha256(bytes), reason: 'app icon shipped by the CTM web app' }],
    }),
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.doesNotMatch(run.stdout, /app\/icon\.png/);
  assert.match(run.stdout, /\[media-file\] clean: \d+ file\(s\)/);
});

test('an allowlisted path whose bytes changed is refused with media-hash-changed', (t) => {
  const original = pngBytes('original');
  const root = makeRepo({
    'app/icon.png': pngBytes('swapped-for-a-screenshot'),
    'lint/media-files.allow.json': JSON.stringify({
      files: [{ path: 'app/icon.png', sha256: sha256(original), reason: 'app icon shipped by the CTM web app' }],
    }),
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^app\/icon\.png media-file media-hash-changed$/m);
});

test('a deleted media file is not judged', (t) => {
  const root = makeRepo({ 'docs/old.png': pngBytes() }, { commit: true });
  git(root, ['rm', '-q', 'docs/old.png']);
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('a plain text file passes and the run is clean', (t) => {
  const root = makeRepo({ 'README.md': '# hello\n\nplain text, no capture here.\n' });
  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /\[media-file\] clean: 1 file\(s\)/);
});

test('a malformed allowlist is a could-not-judge failure (exit 2)', (t) => {
  const root = makeRepo({ 'ok.txt': 'plain\n', 'lint/media-files.allow.json': '{ not json' });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /could not judge/);
});

test('an allowlist reason under 15 characters is a could-not-judge failure (exit 2)', (t) => {
  const bytes = pngBytes('icon');
  const root = makeRepo({
    'app/icon.png': bytes,
    'lint/media-files.allow.json': JSON.stringify({
      files: [{ path: 'app/icon.png', sha256: sha256(bytes), reason: 'too short' }],
    }),
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /reason/);
});

test('--tree on a repo with an unlisted jpg exits 1', (t) => {
  const root = makeRepo({ 'docs/pic.jpg': Buffer.from('nope') }, { commit: true });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^docs\/pic\.jpg media-file media-extension$/m);
});

test('--json puts verdict, findings and per-rule counts on the last line', (t) => {
  const root = makeRepo({ 'docs/pic.jpg': Buffer.from('nope') }, { commit: true });
  const run = runLint(root, ['--tree', '--json']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const summary = jsonLine(run.stdout);
  assert.equal(summary.verdict, 'findings');
  assert.equal(summary.counts.byRule['media-extension'], 1);
  assert.equal(summary.findings[0].path, 'docs/pic.jpg');
});

// ---------------------------------------------------------------------------------------------
// Signatures beyond the example list (probed shapes)
// ---------------------------------------------------------------------------------------------

test('probed signatures fire whatever the name: gif, webp, tiff, matroska, iso-bmff', (t) => {
  const isoBmff = (brand) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from(`ftyp${brand}`), Buffer.alloc(8)]);
  const root = makeRepo({
    'a/one.dat': Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(16)]),
    'b/two.dat': Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]),
    'c/three.dat': Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0x00]), Buffer.alloc(12)]),
    'd/four.dat': Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(12)]),
    'e/five.dat': isoBmff('heic'),
    'f/six.dat': isoBmff('mp42'),
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  for (const rel of ['a/one.dat', 'b/two.dat', 'c/three.dat', 'd/four.dat', 'e/five.dat', 'f/six.dat']) {
    assert.match(run.stdout, new RegExp(`^${rel.replace(/[/.]/g, '\\$&')} media-file media-signature$`, 'm'), rel);
  }
});

test('a bare BM prefix under a text name is NOT refused (too weak without a .bmp extension)', (t) => {
  const root = makeRepo({ 'notes.txt': Buffer.from('BM but not a bitmap\n') });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('a .bmp file is refused by extension', (t) => {
  const root = makeRepo({ 'art.bmp': Buffer.from('BM not really\n') });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^art\.bmp media-file media-extension$/m);
});

// ---------------------------------------------------------------------------------------------
// Modes: explicit paths and --rev
// ---------------------------------------------------------------------------------------------

test('explicit paths judge exactly those files', (t) => {
  const root = makeRepo({ 'docs/pic.jpg': Buffer.from('nope'), 'ok.txt': 'plain\n' }, { commit: true });
  const only = runLint(root, ['ok.txt']);
  assert.equal(only.status, 0, only.stdout + only.stderr);
  const both = runLint(root, ['ok.txt', 'docs/pic.jpg']);
  assert.equal(both.status, 1, both.stdout + both.stderr);
  assert.match(both.stdout, /^docs\/pic\.jpg media-file media-extension$/m);
});

test('--rev judges the named commit, not the working tree', (t) => {
  const root = makeRepo({ 'ok.txt': 'plain\n' }, { commit: true });
  fs.writeFileSync(path.join(root, 'ok.txt'), pngBytes('now a capture'));
  const working = runLint(root, ['--tree']);
  assert.equal(working.status, 1, working.stdout + working.stderr); // working tree is dirty
  const atHead = runLint(root, ['--tree', '--rev', 'HEAD']);
  assert.equal(atHead.status, 0, atHead.stdout + atHead.stderr); // the committed tree is clean
});

test('a bad --rev is a could-not-judge failure (exit 2)', (t) => {
  const root = makeRepo({ 'ok.txt': 'plain\n' }, { commit: true });
  const run = runLint(root, ['--tree', '--rev', 'no-such-ref-zzz']);
  assert.equal(run.status, 2, run.stdout + run.stderr);
});
