// Regression: at cold boot CTM must NOT stat a session worktree that lives on a Dropbox/NFS/
// external volume — that fs.existsSync is what fires the macOS "network volume" TCC prompt on
// every restart. _startupTaskRestoreCwd should skip the stat for non-local paths (trust the
// stored path; the real check happens later on activation) while still statting local paths.
//
// We extract the REAL _startupTaskRestoreCwd from server.js (source slice) and drive it with a
// spy fs + a controlled macCaps so the assertion is deterministic on any machine.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function slice(startAnchor, endAnchor) {
  const start = src.indexOf(startAnchor);
  const end = src.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor} .. ${endAnchor}`);
  return src.slice(start, end);
}

const body = slice('function _startupTaskRestoreCwd(task)', '\nfunction _createDeferredRestoreSession');

function load({ worktreePath, exists = true }) {
  const calls = { existsSync: [] };
  const fakeFs = {
    existsSync: (p) => { calls.existsSync.push(p); return exists; },
  };
  // Deterministic classifier: CloudStorage (Dropbox/iCloud), /Volumes, and NFS-style paths
  // are non-local. Independent of the host's real mount table.
  const fakeMacCaps = {
    isPathOnNonLocalVolume: (p) => {
      const s = String(p || '');
      return s.includes('/Library/CloudStorage/') || s.startsWith('/Volumes/') || s.includes('/OrbStack/');
    },
  };
  const resolveSessionWorkspaceBinding = () => ({ worktreePath });
  const _sessionWorkspaceIdentity = () => ({});
  const dbModule = {};
  const hostedWorkspaceBindings = {
    resolveWorkspaceForPath: () => null,
    remapMissingCwd: () => ({ ok: false, reason: 'original_exists' }),
  };
  // eslint-disable-next-line no-new-func — evaluating our OWN trusted server.js slice (no interpolation)
  const fn = new Function(
    'resolveSessionWorkspaceBinding', '_sessionWorkspaceIdentity', 'fs', 'path', 'macCaps', 'console',
    'dbModule', 'hostedWorkspaceBindings',
    body + '\n; return _startupTaskRestoreCwd;',
  )(
    resolveSessionWorkspaceBinding,
    _sessionWorkspaceIdentity,
    fakeFs,
    path,
    fakeMacCaps,
    console,
    dbModule,
    hostedWorkspaceBindings,
  );
  return { fn, calls };
}

test('non-local (Dropbox) worktree: returns it WITHOUT statting (no TCC prompt)', () => {
  const wt = '/Users/example/Library/CloudStorage/Dropbox/work/claude/task-manager';
  const { fn, calls } = load({ worktreePath: wt });
  const out = fn({ session_id: 's1', cwd: '/Users/example/fallback' });
  assert.equal(out, wt);
  assert.equal(calls.existsSync.length, 0, 'must not stat a CloudStorage path at boot');
});

test('NFS (OrbStack) worktree: returns it WITHOUT statting', () => {
  const wt = '/Users/example/OrbStack/project';
  const { fn, calls } = load({ worktreePath: wt });
  const out = fn({ session_id: 's2', cwd: '/Users/example/fallback' });
  assert.equal(out, wt);
  assert.equal(calls.existsSync.length, 0);
});

test('local worktree that exists: statted, returned', () => {
  const wt = '/Users/example/ws/project';
  const { fn, calls } = load({ worktreePath: wt, exists: true });
  const out = fn({ session_id: 's3', cwd: '/Users/example/fallback' });
  assert.equal(out, wt);
  assert.deepEqual(calls.existsSync, [wt], 'local path is statted exactly once');
});

test('local worktree that is missing: statted, falls back to task.cwd', () => {
  const wt = '/Users/example/ws/gone';
  const { fn, calls } = load({ worktreePath: wt, exists: false });
  const out = fn({ session_id: 's4', cwd: '/Users/example/fallback' });
  assert.equal(out, '/Users/example/fallback');
  assert.deepEqual(calls.existsSync, [wt]);
});

test('existing cwd inside the worktree is preserved for provider resume identity', () => {
  const wt = '/Users/example-tester/ws/project';
  const cwd = '/Users/example-tester/ws/project/example-project';
  const { fn, calls } = load({ worktreePath: wt, exists: true });
  const out = fn({ session_id: 's5', cwd });
  assert.equal(out, cwd);
  assert.equal(calls.existsSync.length, 0, 'valid nested cwd does not need a worktree fallback stat');
});

test('no session_id: returns fallback, no binding resolution', () => {
  const { fn, calls } = load({ worktreePath: '/whatever' });
  const out = fn({ cwd: '/Users/example/fallback' });
  assert.equal(out, '/Users/example/fallback');
  assert.equal(calls.existsSync.length, 0);
});
