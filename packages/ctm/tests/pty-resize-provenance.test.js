'use strict';
// Every PTY resize
// leaves a `pty-resize-applied` record, so an incident timeline can name the
// site that changed the grid. These two sites resized the PTY without one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const projectRoot = path.resolve(__dirname, '..');

function sliceAfter(src, needle, len) {
  const at = src.indexOf(needle);
  assert.ok(at >= 0, `found: ${needle}`);
  return src.slice(at, at + len);
}

test('the boot-adopt restore resize records pty-resize-applied (site restore-task-adopt)', () => {
  const src = fs.readFileSync(path.join(projectRoot, 'server', 'parts', '53-restore-task.js'), 'utf8');
  const block = sliceAfter(src, 'adapter.resize(restoreSnapshotGrid.cols, restoreSnapshotGrid.rows);', 600);
  assert.match(block, /recordSessionDiagnostic\(id, 'pty-resize-applied', S\.buildPtyResizeAppliedDetail\(\{ site: 'restore-task-adopt'/);
});

test('the host-handoff repaint nudge records pty-resize-applied (site host-handoff-nudge)', () => {
  const src = fs.readFileSync(path.join(projectRoot, 'lib', 'host-handoff.js'), 'utf8');
  const block = sliceAfter(src, 'proc.resize(useCols, useRows);', 300);
  assert.match(block, /diagnostic\(sessionId, 'pty-resize-applied', \{ site: 'host-handoff-nudge', cols: useCols, rows: useRows, intent: phase \}\)/);
});
