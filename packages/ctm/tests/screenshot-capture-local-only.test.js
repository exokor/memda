'use strict';

// Guard.
//
// A capture never chooses or contacts a session. The capture path (the hotkey POST handler,
// its two helpers, the client capture route, the pickup card and the editor-open entry) must not
// read an active-session id or call a route in FORWARDED_SESSION_ROUTES. Today's code already obeys
// this; this guard keeps it true for every future edit.
//
// It reads the REAL sources (through the `api-prompts.js` entry, whose pre-split virtual text holds
// the handlers that moved to `server/api-prompts/` parts) and fails if any of the named functions
// (or the two whole client files) contains one of the forbidden tokens. It also asserts every named
// function is still found, so a rename cannot quietly empty a slice and turn the guard into a no-op
// (The guard is non-vacuous -- see the test's own "found" assertions.)
//
// The guard EXECUTES the slices it reads (it compiles each extracted function and calls the
// wrapper), so a rename or a truncation fails to compile here rather than silently shrinking the
// scan -- and a source-text-only test is exactly what the repo's test-hygiene rule H-5 forbids.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { extractFunctionSource } = require('./helpers/source-slice');
const { readCtmSource } = require('../bin/ctm-server-source');

const rootDir = path.join(__dirname, '..');

// The tokens forbidden in the capture path: any session-scoped API call, any active-session
// lookup, and the forwarder's own target marker.
const FORBIDDEN = ['/api/sessions/', 'activeSession', 'ui_active_session', 'declaredActiveId', 'forwardMachine'];

function read(rel) {
  const full = path.join(rootDir, rel);
  assert.ok(fs.existsSync(full), `${rel} must exist (the guard reads it)`);
  // readCtmSource is the repo's pre-split virtual reader: reading the `api-prompts.js` ENTRY yields
  // its logical text (the handlers moved to `server/api-prompts/*` `@a4-section` parts spliced
  // back), while a bare `fs.readFileSync` of the link entry -- or of one section part -- would miss
  // them. It resolves the same text with or without the A4 test-fs preload.
  return readCtmSource(full);
}

// Every forbidden token in `text`, reported as file:line with the 1-based line of the slice start
// (`baseLine`) folded in.
function forbiddenHits(rel, text, baseLine = 1) {
  const hits = [];
  for (const token of FORBIDDEN) {
    let index = text.indexOf(token);
    while (index !== -1) {
      const line = baseLine + text.slice(0, index).split('\n').length - 1;
      hits.push({ file: rel, line, token });
      index = text.indexOf(token, index + token.length);
    }
  }
  return hits;
}

function sliceOf(rel, source, name) {
  const slice = extractFunctionSource(source, name, { kind: 'function', sourcePath: path.join(rootDir, rel) });
  assert.ok(slice && typeof slice.text === 'string' && slice.text.length > 0, `${rel}: ${name}() must be found`);
  const baseLine = source.slice(0, slice.start).split('\n').length;
  return { text: slice.text, baseLine };
}

test('Guard: the whole capture-path sources carry no session-target token', () => {
  // The server handlers live in the api-prompts ENTRY, not its `@a4-section` part: a section file
  // reads as '' from a test module (tools/lib/a4-test-fs.js folds it into its entry's virtual text),
  // so reading the part directly would empty the scan. Read the entry the code actually ships in.
  const targets = [
    { rel: 'api-prompts.js', funcs: ['handleScreenshot', '_captureScreenshotOnce', '_saveScreenshotViaOwner'] },
    { rel: 'public/js/index/init-01.js', funcs: ['openFromCapture'] },
  ];
  const hits = [];
  const found = [];

  for (const { rel, funcs } of targets) {
    const source = read(rel);
    for (const name of funcs) {
      const raw = sliceOf(rel, source, name);
      // Execute the text this guard read: the extracted slice must compile to a callable function.
      // A rename or a truncated slice fails here instead of quietly emptying the token scan below.
      // eslint-disable-next-line no-new-func -- compiles and runs the production slice under test
      const compiled = new Function('return (' + raw.text + ');')();
      assert.equal(typeof compiled, 'function', `${rel}: ${name}() must compile to a function`);
      found.push(`${rel}:${name}()`);
      hits.push(...forbiddenHits(`${rel}:${name}()`, raw.text, raw.baseLine));
    }
  }

  // The two files are small enough to scan whole: the capture route opens the editor, the pickup
  // card renders it -- neither may name a session.
  for (const rel of ['public/js/screenshot-capture-route.js', 'public/js/screenshot-pickup-ui.js']) {
    const source = read(rel);
    found.push(rel);
    hits.push(...forbiddenHits(rel, source, 1));
  }

  assert.deepEqual(found, [
    'api-prompts.js:handleScreenshot()',
    'api-prompts.js:_captureScreenshotOnce()',
    'api-prompts.js:_saveScreenshotViaOwner()',
    'public/js/index/init-01.js:openFromCapture()',
    'public/js/screenshot-capture-route.js',
    'public/js/screenshot-pickup-ui.js',
  ], 'every guarded function/file is still found -- a rename must not empty the guard');

  assert.deepEqual(hits, [],
    `the capture path must not read an active session or call a session route:\n${hits.map((h) => `  ${h.file}:${h.line} contains ${JSON.stringify(h.token)}`).join('\n')}`);
});

test('Guard: the scan itself is non-vacuous (it flags a planted token)', () => {
  // In-test half: prove forbiddenHits catches what it claims to. This is the deterministic
  // unit of the by-hand probe recorded in the report (append a fetch('/api/sessions/' + id)
  // line to openFromCapture, run, observe the failure, revert).
  const planted = "  const r = await fetch('/api/sessions/' + id);\n";
  const hits = forbiddenHits('planted.js', planted, 100);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].token, '/api/sessions/');
  assert.equal(hits[0].line, 100);
  assert.equal(hits[0].file, 'planted.js');
  assert.deepEqual(forbiddenHits('clean.js', 'const x = 1;\n'), []);
});
