'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {
  classifyInboundGrid,
  mayDrivePtyResize,
  mayHoldGeometryFocus,
} = require('../lib/terminal-grid-provenance');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* ws attach/geometry handlers */
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/") /* apiAttachSession */;

function applyInboundResize(pty, message, diagnostics, flag = true) {
  const verdict = classifyInboundGrid(message);
  const gate = mayDrivePtyResize(verdict);
  if (flag && !gate.allow) {
    diagnostics.push({ event: 'unmeasured-resize-rejected', source: verdict.source, reason: gate.reason });
    return false;
  }
  pty.resize(verdict.cols, verdict.rows);
  return true;
}

test('incident: an unfitted 80x24 client cannot move a 218x48 PTY', () => {
  const calls = [];
  const diagnostics = [];
  const pty = { cols: 218, rows: 48, resize(cols, rows) { calls.push({ cols, rows }); this.cols = cols; this.rows = rows; } };
  assert.equal(applyInboundResize(pty, {
    cols: 80,
    rows: 24,
    gridSource: 'default',
    emitSite: 'xterm-resize',
  }, diagnostics), false);
  assert.deepEqual({ cols: pty.cols, rows: pty.rows }, { cols: 218, rows: 48 });
  assert.equal(calls.length, 0);
  assert.deepEqual(diagnostics, [{
    event: 'unmeasured-resize-rejected',
    source: 'default',
    reason: 'unmeasured',
  }]);
});

test('measured 80x24 remains legal and the flag-off path preserves legacy acceptance', () => {
  for (const row of [
    { message: { cols: 80, rows: 24, gridSource: 'measured' }, flag: true },
    { message: { cols: 80, rows: 24, gridSource: 'default' }, flag: false },
  ]) {
    const pty = { cols: 218, rows: 48, resize(cols, rows) { this.cols = cols; this.rows = rows; } };
    assert.equal(applyInboundResize(pty, row.message, [], row.flag), true);
    assert.deepEqual({ cols: pty.cols, rows: pty.rows }, { cols: 80, rows: 24 });
  }
});

test('hostile unmeasured traffic cannot acquire authority or produce unbounded diagnostic keys', () => {
  const diagnostics = new Map();
  const pty = { cols: 218, rows: 48, resize(cols, rows) { this.cols = cols; this.rows = rows; } };
  for (let i = 0; i < 12_000; i += 1) {
    const message = i % 2
      ? { cols: 218, rows: 48, gridSource: 'measured' }
      : { cols: 80, rows: 24, gridSource: 'default' };
    const rows = [];
    applyInboundResize(pty, message, rows);
    for (const row of rows) diagnostics.set(`${row.event}:${row.source}:${row.reason}`, row);
  }
  assert.deepEqual({ cols: pty.cols, rows: pty.rows }, { cols: 218, rows: 48 });
  assert.equal(diagnostics.size, 1);
});

test('multi-viewer arbitration excludes only unmeasured geometry candidates', () => {
  const viewers = [
    { cols: 218, rows: 48, source: 'measured' },
    { cols: 100, rows: 30, source: 'measured' },
    { cols: 80, rows: 24, source: 'default' },
  ];
  assert.deepEqual(viewers.filter(mayHoldGeometryFocus).map(v => v.cols), [218, 100]);
  assert.equal(viewers.length, 3, 'rendering candidates are not filtered with geometry candidates');
});

test('server gate ordering and diagnostic aliases are pinned', () => {
  const start = server.indexOf('function handleResize(ws, msg)');
  const end = server.indexOf('// Reconcile:', start);
  const body = server.slice(start, end);
  assert.ok(body.indexOf('activationOwnsGrid') < body.indexOf('classifyInboundGrid'));
  const classification = body.indexOf('classifyInboundGrid');
  const acceptedViewerRecord = body.indexOf('_recordViewerDims', classification);
  assert.ok(classification >= 0 && classification < acceptedViewerRecord,
    'the ordinary accepted resize records viewer dimensions only after provenance classification');
  assert.match(body, /unmeasured-resize-rejected/);
  assert.match(body, /restored-headless-unmeasured-resize-skip/);
  assert.match(body, /geometry-provenance/);
  assert.match(body, /emitSite/);
});
