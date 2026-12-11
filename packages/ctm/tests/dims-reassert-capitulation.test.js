'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { terminalGridOverflowDecision } = require('../public/js/state-sync-client');

const html = readDashboardClientSource(path.join(__dirname, '..'));
// Moved index.html's <style> block to public/css/app.css; the CSS-rule
// lookup below must search both.
const appCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
const cssSource = html + '\n' + appCss;

test('capitulation suppresses resize echo and restores the prior suppression state', () => {
  const start = html.indexOf("if (bounded.action === 'capitulate')");
  const end = html.indexOf('_maybeRecordStateSyncDimsSkipDiagnostic', start);
  const body = html.slice(start, end);
  // Capitulation adopts the mirror grid through _adoptTerminalGrid, which owns the
  // resize-echo suppression around its resize.
  assert.match(body, /_adoptTerminalGrid\(s, mCols, mRows, 'dims-reassert-capitulation'\)/);
  assert.match(body, /classList\?\.toggle\('term-grid-overflow'/);
  const pStart = html.indexOf('function _adoptTerminalGrid(');
  const primitive = html.slice(pStart, html.indexOf('\n}\n', pStart));
  assert.match(primitive, /const wasSuppressed = !!s\._suppressResize/);
  assert.match(primitive, /s\._suppressResize = true/);
  assert.match(primitive, /finally\s*\{\s*s\._suppressResize = wasSuppressed/);
});

test('overflow decision bottom-anchors only a taller mirror grid', () => {
  assert.equal(terminalGridOverflowDecision({ mirrorRows: 46, cellHeight: 18, containerHeight: 700 }), true);
  assert.equal(terminalGridOverflowDecision({ mirrorRows: 36, cellHeight: 18, containerHeight: 700 }), false);
  assert.equal(terminalGridOverflowDecision({ mirrorRows: 46, cellHeight: 0, containerHeight: 700 }), false);
  assert.match(cssSource, /\.term-container\.term-grid-overflow \.xterm\s*\{\s*margin-top:\s*auto/);
});

test('heartbeat dimensions reassertion is disabled for secondary viewers', () => {
  const start = html.indexOf('function onHeartbeat(msg)');
  const end = html.indexOf('const RECONCILE_INFLIGHT_MS', start);
  const body = html.slice(start, end);
  // The window is a proximity proxy for "the secondary guard still covers the reassert send".
  // A later review widened the real gap by one clause (the sender now asks
  // _reassertAlreadyClaimed before calling the chokepoint), so the bound is raised to match the
  // shape rather than the exact byte count of one particular revision.
  assert.match(body, /s\._viewerRole !== 'secondary'[\s\S]{0,500}?_sendTerminalResizeIfChanged/);
  assert.match(body, /_reassertAlreadyClaimed\([\s\S]{0,200}?_sendTerminalResizeIfChanged/,
    'and the reassert is deduped on the claim it already has out, not on the resize dedupe baseline');
});
