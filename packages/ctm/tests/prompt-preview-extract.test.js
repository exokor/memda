'use strict';

// the client FALLBACK preview for prompt navigation, _extractPromptPreview in public/index.html.
//
// Source-slice test (pattern: tests/composer-keystroke-hygiene.test.js): the function is extracted from
// the served client source and run with the REAL public/js/pasted-content.js and
// public/js/core/message-origin.js beside it, so the page's two globals resolve exactly as they do in
// the browser. Ids and texts are invented — no real session id or prompt text appears here.

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('../../../tools/source-slice');

const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const root = path.join(__dirname, '..');
// The composed served source: index.html plus every public/js/index/** block it now emits, so a later
// split of the legacy blob keeps this slice valid (the same read composer-keystroke-hygiene.test.js makes).
const indexSource = readDashboardClientSource(root);
const rawIndexSource = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');

/** The exact bytes of a top-level `function <name>(...) { ... }` (comment/string aware). */
function functionSource(source, name) {
  return extractFunctionSource(source, name, { kind: 'function' }).text;
}

const PastedContent = require('../public/js/pasted-content.js');
const { messageOrigin } = require('../public/js/core/message-origin.js');

const extractPromptPreview = new Function(
  'MR', 'PastedContent', 'messageOrigin',
  `${functionSource(indexSource, '_extractPromptPreview')}\nreturn _extractPromptPreview;`,
)(undefined, PastedContent, messageOrigin);

/** `\n\n<pasted_content id="hhhh">\n<body>\n</pasted_content id="hhhh">\n` — Claude Code's wrapper. */
const wrapped = (body) => `\n\n<pasted_content id="0b1c">\n${body}\n</pasted_content id="0b1c">\n`;

test('an owner paste previews its first body line', () => {
  assert.equal(extractPromptPreview(wrapped('reproduce the flake\nthen fix it')), 'reproduce the flake');
  assert.equal(extractPromptPreview(wrapped('one line only')), 'one line only');
  // The paste wrapper is never shown, and neither is the typed tail after the block.
  const preview = extractPromptPreview('look:\n' + wrapped('the body line'));
  assert.ok(!String(preview).includes('pasted_content'), String(preview));
});

test('a wrapped CTM delivery previews null (it is not the owner\'s prompt)', () => {
  assert.equal(extractPromptPreview(wrapped('[program merge] 2 updates\n- lane a: green\n- lane b: queued')), null);
  assert.equal(extractPromptPreview(wrapped('[session asks] 1 message\n\n── 1/1 · ask from "abcdef01" ──')), null);
  assert.equal(extractPromptPreview(wrapped('Another Claude session sent a message: hi')), null);
  assert.equal(extractPromptPreview(wrapped('<agent-message from="cafebabe">done</agent-message>')), null);
  // The same rows unwrapped are refused too.
  assert.equal(extractPromptPreview('[program merge] 2 updates - lane a: green'), null);
});

test('a bare skill echo previews "/name" (today it returned null)', () => {
  assert.equal(extractPromptPreview('<command-message>x</command-message>'), '/x');
  assert.equal(extractPromptPreview('<command-message>/design-doc</command-message>'), '/design-doc');
  assert.equal(extractPromptPreview('\n<command-message>review</command-message>\n'), '/review');
  // Nothing to show: an empty echo is not a preview.
  assert.equal(extractPromptPreview('<command-message></command-message>'), null);
});

test('a skill with args still shows "/name args", and ordinary prompts pass through', () => {
  assert.equal(
    extractPromptPreview('<command-message>design-doc</command-message><command-args>deep dive the paste wrapper</command-args>'),
    '/design-doc deep dive the paste wrapper',
  );
  assert.equal(extractPromptPreview('fix the flaky test'), 'fix the flaky test');
  assert.equal(extractPromptPreview(''), null);
});

test('the slice is the SHIPPED source — the function reads both page globals', () => {
  // A guard for the extraction itself: the served function must name the two collaborators.
  const source = functionSource(indexSource, '_extractPromptPreview');
  assert.match(source, /PastedContent\.previewText/, 'the paste recogniser is the first read');
  assert.match(source, /messageOrigin\(/, 'the predicate decides owner vs session');
  assert.equal(rawIndexSource.includes('function _extractPromptPreview(text) {'), true, 'the function lives in public/index.html');
});
