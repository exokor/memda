'use strict';
// _restoreMirrorToPtyGridAfterSerialize — after attach/snapshot serialize at a client/seed
// grid, the mirror must return to the authoritative PTY grid. A restored session's attach can serialize
// at the seed's grid while the PTY re-spawns at a different one, so the mirror sits at foreign rows
// through the next resume repaint and interleaved ghost rows are baked into mirror scrollback.
// handleReflow/handleReconcile already restore; attach and snapshot were the remaining serialize paths
// that stranded the mirror at foreign dims.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-attach-geometry.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/")
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'session-attach.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\.\//g, "require('./lib/");
// 'snapshot' moved verbatim out of server.js's switch into
// lib/ws/state-sync.js -- the snapshot half of the structural pins below now lives there.
const STATE_SYNC_SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ws', 'state-sync.js'), 'utf8');

function extractFunction(name) {
  const start = SRC.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `server.js must define ${name}`);
  const end = SRC.indexOf('\nfunction ', start + 1);
  return SRC.slice(start, end);
}

function makeHelper() {
  const posted = [];
  const diagnostics = [];
  const ctx = {
    headlessWorker: { postMessage: (m) => posted.push(m) },
    recordSessionDiagnostic: (id, event, details) => diagnostics.push({ id, event, details }),
  };
  vm.createContext(ctx);
  vm.runInContext(extractFunction('_restoreMirrorToPtyGridAfterSerialize'), ctx);
  const call = (session, sessionId, grid, source) => vm.runInContext(
    `_restoreMirrorToPtyGridAfterSerialize(__session, __sessionId, __grid, __source)`,
    Object.assign(ctx, { __session: session, __sessionId: sessionId, __grid: grid, __source: source }),
  );
  // Objects constructed inside the vm realm have foreign prototypes — JSON-normalize
  // before deepStrictEqual.
  const plain = (v) => JSON.parse(JSON.stringify(v));
  return { call, posted, diagnostics, plain };
}

test('differing grid → mirror restored to the PTY grid + diagnostic recorded', () => {
  const { call, posted, diagnostics, plain } = makeHelper();
  // The repro: seed/client 189x43, PTY 189x41.
  const ok = call({ _ptyCols: 189, _ptyRows: 41 }, 's1', { cols: 189, rows: 43 }, 'attach');
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(plain(posted), [{ type: 'resize', sessionId: 's1', cols: 189, rows: 41 }]);
  assert.strictEqual(diagnostics.length, 1);
  assert.strictEqual(diagnostics[0].event, 'mirror-restored-pty-grid');
  assert.deepStrictEqual(plain(diagnostics[0].details), {
    source: 'attach', cols: 189, rows: 43, ptyCols: 189, ptyRows: 41,
  });
});

test('grid already at the PTY grid → no-op (steady state costs nothing)', () => {
  const { call, posted, diagnostics } = makeHelper();
  const ok = call({ _ptyCols: 189, _ptyRows: 43 }, 's1', { cols: 189, rows: 43 }, 'snapshot');
  assert.strictEqual(ok, false);
  assert.deepStrictEqual(posted, []);
  assert.deepStrictEqual(diagnostics, []);
});

test('fail-safe: missing session / grid / non-positive dims → no-op', () => {
  const { call, posted } = makeHelper();
  assert.strictEqual(call(null, 's1', { cols: 189, rows: 43 }, 'attach'), false);
  assert.strictEqual(call({ _ptyCols: 189, _ptyRows: 41 }, 's1', null, 'attach'), false);
  assert.strictEqual(call({ _ptyCols: 0, _ptyRows: 0 }, 's1', { cols: 189, rows: 43 }, 'attach'), false);
  assert.strictEqual(call({ _ptyCols: 189, _ptyRows: 41 }, 's1', { cols: 0, rows: 0 }, 'attach'), false);
  assert.strictEqual(call({ _ptyCols: NaN, _ptyRows: 41 }, 's1', { cols: 189, rows: 43 }, 'attach'), false);
  assert.deepStrictEqual(posted, []);
});

// ── Structural pins: every serialize path that moves the mirror restores the PTY grid ──────
test('structural pin: attach and snapshot serializes restore the mirror to the PTY grid', () => {
  assert.ok(SRC.includes("_restoreMirrorToPtyGridAfterSerialize(session, _attachId, _attachGrid, 'attach')"),
    'attach must restore the mirror to the PTY grid after its serialize');
  assert.ok(STATE_SYNC_SRC.includes("_restoreMirrorToPtyGridAfterSerialize(_snapSession, _sid, _snapGrid, 'snapshot')"),
    'snapshot must restore the mirror to the PTY grid after its serialize');
  // The restore is posted AFTER the serialize request (FIFO: resize→serialize→restore), so
  // the serialize still runs at the requested grid.
  const attachSerialize = SRC.indexOf("{ type: 'serialize', sessionId: _attachId");
  const attachRestore = SRC.indexOf("_restoreMirrorToPtyGridAfterSerialize(session, _attachId");
  assert.ok(attachSerialize >= 0 && attachRestore > attachSerialize,
    'attach restore must be posted after the serialize request');
  const snapSerialize = STATE_SYNC_SRC.indexOf("{ type: 'serialize', sessionId: _sid");
  const snapRestore = STATE_SYNC_SRC.indexOf('_restoreMirrorToPtyGridAfterSerialize(_snapSession, _sid');
  assert.ok(snapSerialize >= 0 && snapRestore > snapSerialize,
    'snapshot restore must be posted after the serialize request');
});

test('structural pin: every snapshot-at-dims projection restores the live PTY grid', () => {
  const body = extractFunction('_serializeSessionSnapshotAtDims');
  const serialize = body.indexOf("headlessWorker.postMessage({ type: 'serialize'");
  const restore = body.indexOf('_restoreMirrorToPtyGridAfterSerialize(session, sessionId, { cols, rows }, source)');
  assert.ok(serialize >= 0, 'snapshot-at-dims must serialize the requested projection');
  assert.ok(restore > serialize,
    'snapshot-at-dims must FIFO-restore the PTY grid after every projection serialize');

});
