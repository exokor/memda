'use strict';
// @test-inputs: ../public/js/message-renderer.js

// The phone composer writes `[Image #N: "<path>"]` into the
// prompt text (public/m/app.js:11690). lib/prompt-image-path-refs.js is the server-side reader the
// owner uses to record a manifest for such a prompt; its grammar must stay IDENTICAL to the
// renderer's own token regex (public/js/message-renderer.js:229), or the recorded refs and the
// rendered cards would disagree about what the prompt said.
//
// The reader is ASYNC and probes with lstat (never stat): it runs on the server's main thread, and a
// symlink inside the images dir must not pass containment just because it resolves to a real file.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readLogicalSource } = require('./helpers/source-slice.js');

const { extractHostImagePathRefs, IMAGE_PATH_TOKEN_RE } = require('../lib/prompt-image-path-refs');

const RENDERER_SOURCE = readLogicalSource(path.join(__dirname, '..', 'public', 'js', 'message-renderer.js'));

// Lift the renderer's token regex LITERAL out of its source (no reimplementation, no eval): the
// `text.replace(/…/gi, …)` call site is the one grammar both sides must share.
function rendererTokenRegex() {
  const found = /text\.replace\((\/\\\[\(Image #\\d\+\)[\s\S]*?\/gi), /.exec(RENDERER_SOURCE);
  assert.ok(found, 'the renderer token regex must still be a text.replace(/…/gi) literal');
  const literal = found[1];
  const close = literal.lastIndexOf('/');
  return new RegExp(literal.slice(1, close), literal.slice(close + 1));
}

// The value the token carries, whichever alternate matched (the renderer wraps its alternation in
// an extra group, so the indices differ between the two regexes — the LAST defined group is the
// path on both).
function capturePath(re, token) {
  re.lastIndex = 0;
  const match = re.exec(token);
  if (!match) return null;
  let value;
  for (let index = 2; index < match.length; index += 1) {
    if (match[index] !== undefined) value = match[index];
  }
  return value === undefined ? null : value;
}

// Async stand-in for `fs.promises.lstat`; `symlinks` models the threat — a name INSIDE the
// images dir that resolves to a real file outside it (`isFile` is false under lstat).
function lstatStub({ files = [], dirs = [], symlinks = [], missing = [] } = {}) {
  const fileSet = new Set(files);
  const dirSet = new Set(dirs);
  const symlinkSet = new Set(symlinks);
  const missingSet = new Set(missing);
  const calls = [];
  const lstat = async (candidate) => {
    calls.push(candidate);
    if (missingSet.has(candidate)) return null;
    if (symlinkSet.has(candidate)) return { isFile: () => false, isSymbolicLink: () => true };
    if (dirSet.has(candidate)) return { isFile: () => false, isSymbolicLink: () => false };
    return { isFile: () => fileSet.has(candidate), isSymbolicLink: () => false };
  };
  lstat.calls = calls;
  return lstat;
}

const IMAGES_DIR = '/D/images';

test('a double-quoted in-store token yields the normalized label and the resolved path', async () => {
  const lstat = lstatStub({ files: [path.join(IMAGES_DIR, 'abc.png')] });
  assert.deepEqual(
    await extractHostImagePathRefs('x\n\n[Image #1: "' + path.join(IMAGES_DIR, 'abc.png') + '"]', { imagesDir: IMAGES_DIR, lstat }),
    [{ label: '[Image #1]', path: path.join(IMAGES_DIR, 'abc.png') }],
  );
});

test('paths outside the images dir, directories and missing files are all ignored', async () => {
  const lstat = lstatStub({
    files: [path.join(IMAGES_DIR, 'ok.png')],
    dirs: [path.join(IMAGES_DIR, 'adir.png')],
    symlinks: [path.join(IMAGES_DIR, 'link.png')],
  });
  const text = [
    '[Image #1: "' + path.join(IMAGES_DIR, '..', 'x.png') + '"]',      // images/../x.png
    '[Image #2: "' + path.join(IMAGES_DIR, 'sub', 'x.png') + '"]',     // one level too deep
    '[Image #3: "/D/other/x.png"]',                                    // a different tree
    '[Image #4: "' + path.join(IMAGES_DIR, 'missing.png') + '"]',      // absent
    '[Image #5: "' + path.join(IMAGES_DIR, 'adir.png') + '"]',         // not a regular file
    '[Image #6: "relative.png"]',                                      // relative to the process cwd
    '[Image #7: "' + path.join(IMAGES_DIR, 'link.png') + '"]',         // a symlink in the store
    '[Image #8: "' + path.join(IMAGES_DIR, 'ok.png') + '"]',           // the one that counts
  ].join('\n');
  assert.deepEqual(
    await extractHostImagePathRefs(text, { imagesDir: IMAGES_DIR, lstat }),
    [{ label: '[Image #8]', path: path.join(IMAGES_DIR, 'ok.png') }],
  );
  for (const candidate of lstat.calls) {
    assert.equal(path.dirname(candidate), IMAGES_DIR, 'the reader never probes outside the images dir');
  }
});

test('a repeated path is de-duplicated, in token order', async () => {
  const file = path.join(IMAGES_DIR, 'dup.png');
  const lstat = lstatStub({ files: [file] });
  const refs = await extractHostImagePathRefs(
    `[Image #1: "${file}"] and [Image #2: "${file}"] then [Image #2: "${file}"]`,
    { imagesDir: IMAGES_DIR, lstat },
  );
  assert.deepEqual(refs, [{ label: '[Image #1]', path: file }]);
});

test('the server grammar and the renderer grammar capture the same path for every form', () => {
  const rendererRe = rendererTokenRegex();
  const tokens = [
    '[Image #1: "/D/images/abc.png"]',
    "[Image #2: '/D/images/a b.png']",
    '[Image #3: /D/images/bare.png]',
    '[Image #4: "/D/images/esc\\"aped.png"]',
    "[Image #5: '/D/images/esc\\'aped.png']",
    '[Image #6: "/D/images/with space.png"]',
    '[Image #7: /D/images/bare with spaces.png]',
    '[Image #8: ""]',
    '[Image #9: "/D/images/deep/nested/é.png"]',
  ];
  assert.ok(tokens.length >= 8, 'the parity table covers at least eight token forms');
  for (const token of tokens) {
    assert.equal(
      capturePath(IMAGE_PATH_TOKEN_RE, token),
      capturePath(rendererRe, token),
      `both grammars must capture the same path for ${token}`,
    );
  }
});

test('every token form extracts identically (escapes unescaped, quotes and bare alike)', async () => {
  const files = [
    path.join(IMAGES_DIR, 'abc.png'),
    path.join(IMAGES_DIR, 'a b.png'),
    path.join(IMAGES_DIR, 'bare.png'),
    path.join(IMAGES_DIR, 'esc"aped.png'),
    "esc'aped.png",
    path.join(IMAGES_DIR, 'bare with spaces.png'),
    path.join(IMAGES_DIR, 'é.png'),
  ];
  const lstat = lstatStub({ files });
  const text = [
    `[Image #1: "${files[0]}"]`,
    `[Image #2: '${files[1]}']`,
    `[Image #3: ${files[2]}]`,
    `[Image #4: "${files[3].replace(/"/g, '\\"')}"]`,
    `[Image #5: "/D/images/${files[4]}"]`,
    `[Image #6: ${files[6]}]`,
    '[Image #7: ""]',
  ].join('\n');
  const refs = await extractHostImagePathRefs(text, { imagesDir: IMAGES_DIR, lstat });
  assert.deepEqual(refs.map((ref) => ref.label), ['[Image #1]', '[Image #2]', '[Image #3]', '[Image #4]', '[Image #6]']);
  assert.equal(refs[3].path, files[3], 'a \\" escape is unescaped back to a real quote');
});

test('(parser half): text with no image token yields nothing and never probes', async () => {
  const lstat = lstatStub({ files: [path.join(IMAGES_DIR, 'abc.png')] });
  assert.deepEqual(await extractHostImagePathRefs('plain prompt [Image] with no token', { imagesDir: IMAGES_DIR, lstat }), []);
  assert.deepEqual(await extractHostImagePathRefs('', { imagesDir: IMAGES_DIR, lstat }), []);
  assert.deepEqual(await extractHostImagePathRefs(null, { imagesDir: IMAGES_DIR, lstat }), []);
  assert.deepEqual(lstat.calls, []);
});

test('a symlink inside the images dir pointing outside it is dropped (lstat, never stat)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-img-path-refs-'));
  const dir = path.join(tmpDir, 'images');
  fs.mkdirSync(dir, { recursive: true });
  const real = path.join(dir, 'real.png');
  const outside = path.join(tmpDir, 'outside.png');
  const link = path.join(dir, 'link.png');
  fs.writeFileSync(real, 'x');
  fs.writeFileSync(outside, 'x');
  fs.symlinkSync(outside, link);
  try {
    // The real defaults (fs.promises.lstat), real files: `link.png` resolves to a real file but is
    // not itself a regular file, so containment refuses it. `stat()` here would have accepted it.
    const refs = await extractHostImagePathRefs(
      `[Image #1: "${real}"]\n\n[Image #2: "${link}"]`,
      { imagesDir: dir },
    );
    assert.deepEqual(refs, [{ label: '[Image #1]', path: real }], 'only the real file survives');
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'the fixture really is a symlink');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('abuse: a 10 000-token prompt stays bounded and probes only inside the images dir', async () => {
  const files = Array.from({ length: 10_000 }, (_, index) => path.join(IMAGES_DIR, `t${index}.png`));
  const lstat = lstatStub({ files });
  const text = files.map((file, index) => `[Image #${index + 1}: "${file}"]`).join(' ');
  const refs = await extractHostImagePathRefs(text, { imagesDir: IMAGES_DIR, lstat });
  assert.ok(refs.length <= 10_000, 'never more refs than tokens (a past-cap prompt degrades to none)');
  for (const candidate of lstat.calls) assert.equal(path.dirname(candidate), IMAGES_DIR);
});

test('abuse: a below-cap many-token prompt extracts every distinct file, in token order', async () => {
  const files = Array.from({ length: 2_000 }, (_, index) => path.join(IMAGES_DIR, `u${index}.png`));
  const lstat = lstatStub({ files });
  const text = files.map((file, index) => `[Image #${index + 1}: "${file}"]`).join(' ');
  const refs = await extractHostImagePathRefs(text, { imagesDir: IMAGES_DIR, lstat });
  assert.equal(refs.length, 2_000);
  assert.equal(refs[0].path, files[0]);
  assert.equal(refs[1_999].path, files[1_999]);
});

test('abuse: a 50 MB string is skipped whole instead of being flattened (boundedMatch)', async () => {
  const lstat = lstatStub({ files: [path.join(IMAGES_DIR, 'abc.png')] });
  const huge = `x\n\n[Image #1: "${path.join(IMAGES_DIR, 'abc.png')}"]\n` + 'y'.repeat(50 * 1024 * 1024);
  assert.deepEqual(await extractHostImagePathRefs(huge, { imagesDir: IMAGES_DIR, lstat }), []);
  assert.deepEqual(lstat.calls, []);
});
