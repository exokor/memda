'use strict';

const { readDashboardClientSource } = require('../tests/helpers/dashboard-client-source');

// RED proof against a detached base worktree (the lint comes from the candidate tree):
//   git worktree add --detach /tmp/tray-red <base-sha>
//   node packages/ctm/bin/attachment-tray-geometry-lint.js --root /tmp/tray-red/packages/ctm
// The command must fail. The mutations below prove each pin fails independently at HEAD.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { requireGitObject, readSourceAtRevision } = require('../tests/helpers/git-history');

const { analyze } = require('../bin/attachment-tray-geometry-lint');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const clientSource = readDashboardClientSource(root);
// Moved index.html's <style> block to public/css/app.css; the tray CSS
// invariants (TRAY-3) live there now.
const css = fs.readFileSync(path.join(root, 'public', 'css', 'app.css'), 'utf8');
const classifier = fs.readFileSync(path.join(root, 'public', 'js', 'terminal-paste-classify.js'), 'utf8');

test('current source satisfies every attachment tray invariant', () => {
  assert.deepEqual(analyze({ html, clientSource, css, classifier }).failures, []);
});

function expectFailureCode(source, code) {
  assert.ok(
    analyze(source).failures.some(failure => failure.startsWith(`${code}:`)),
    `${code} must fail closed`
  );
}

// A placeholder base; no such commit exists in the public history, so this assertion skips
// unless a caller pins a real historical tree locally.
const BASE_SHA = 'deadbeef';

test('the base revision is red for every defect-class pin it predates', (t) => {
  if (!requireGitObject(BASE_SHA, t)) return;
  const baseHtml = readSourceAtRevision(path.join(root, '../..'), BASE_SHA, path.relative(path.join(root, '../..'), path.join(root, 'public', 'index.html')).split(path.sep).join('/'));
  const result = analyze({ html: baseHtml, classifier: '' });
  for (const code of ['TRAY-1', 'TRAY-2', 'TRAY-3', 'TRAY-5', 'TRAY-6', 'TRAY-7']) {
    assert.ok(result.failures.some(failure => failure.startsWith(`${code}:`)), `${code} is red at base`);
  }
});

test('each pin fails closed when its invariant or anchor is removed', () => {
  const mutations = [
    [{ html: `${html}\nterminal-attachment-strip`, css, classifier }, 'TRAY-1'],
    [{ html: html.replace('id="session-attachment-tray"', 'id="renamed-tray"'), css, classifier }, 'TRAY-2'],
    [{ html: html.replace('<div id="terminal-area">', '<div class="term-container"><div id="terminal-area">'), css, classifier }, 'TRAY-2'],
    [{ html, css: css.replace('height: var(--session-tray-height, 26px)', 'height: auto'), classifier }, 'TRAY-3'],
    [{ html: `${html}\n<script>const tray = document.getElementById('session-attachment-tray'); tray.style.display = 'none';</script>`, css, classifier }, 'TRAY-4'],
    [{ html: html.replace('function _terminalInputSubmitsComposer(data)', 'function renamedSubmit(data)'), css, classifier }, 'TRAY-5'],
    [{ html, css, classifier: classifier.replace('\\x1b\\[200~', 'missing-open-token') }, 'TRAY-6'],
    [{ html: `${html}\n'provider_token_absent'`, css, classifier }, 'TRAY-7'],
    [{ html: '', css: '', classifier: '' }, 'TRAY-0'],
  ];
  for (const [source, code] of mutations) expectFailureCode(source, code);
});
