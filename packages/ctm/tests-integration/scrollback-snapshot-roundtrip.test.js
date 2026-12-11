'use strict';

// Integration test for the scrollback snapshot model's core data path, exercised
// against the REAL headless-xterm service + the REAL snapshot store (no server, no
// PTY, no DB). Proves the cycle the server wires:
//   feed PTY output -> serialize headless buffer -> write snapshot file
//   -> (restart) read file -> feed serialized blob into a fresh terminal
//      -> the reconstituted terminal serializes to the SAME content.
// i.e. a graceful-restart repaint reproduces the terminal — the whole point.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { bindHeadlessTerminalService } = require('../lib/headless-term-service');
const { createScrollbackSnapshotStore } = require('../lib/scrollback-snapshot-store');
const { waitFor } = require('../../../tools/wait-for');

function makeService() {
  const replies = [];
  let dispatch;
  bindHeadlessTerminalService({
    postMessage: (m) => replies.push(m),
    onMessage: (fn) => { dispatch = fn; },
  });
  return { replies, send: (m) => dispatch(m) };
}

async function waitForReply(replies, type, requestId) {
  return waitFor(() => replies.find((r) => r.type === type && r.requestId === requestId), {
    label: `${type} reply (requestId ${requestId})`,
  });
}

test('serialize -> store -> read -> reconstitute reproduces the terminal (graceful-restart repaint)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sbsnap-rt-'));
  const store = createScrollbackSnapshotStore({ dir });
  const sid = 'roundtrip-1';
  try {
    // --- "before restart": a live session produces terminal output ---
    const svc = makeService();
    svc.send({ type: 'create', sessionId: sid, cols: 80, rows: 24 });
    for (let i = 0; i < 50; i++) {
      svc.send({ type: 'feed', sessionId: sid, data: `\x1b[3${(i % 7) + 1}mline ${i} some output here\x1b[0m\r\n` });
    }
    // Serialize the headless buffer (what the shutdown/periodic snapshot does).
    svc.send({ type: 'serialize', sessionId: sid, requestId: 1, scrollback: 300 });
    const snap = await waitForReply(svc.replies, 'serialized', 1);
    assert.ok(snap.data && snap.data.length > 0, 'serialized blob is non-empty');

    // Persist it to the snapshot file (the shutdown hand-off). The recorded-seam
    // identity rule: server.js's _snapshotSessionScrollbackToFile derives
    // archiveSeamRow from this exact same 'serialized' response as
    // `archiveNextAbsRow - 1` -- reproduce that derivation here so the round-trip
    // covers the real write shape, not just the pre-existing fields.
    const archiveSeamRow = Number.isFinite(snap.archiveNextAbsRow) ? snap.archiveNextAbsRow - 1 : null;
    const ok = store.write(sid, {
      data: snap.data, cols: snap.cols, rows: snap.rows, fp: snap.fp, agentSessionId: 'agent-x', ts: 1,
      archiveSeamRow,
    });
    assert.equal(ok, true);
    svc.send({ type: 'destroy', sessionId: sid }); // session/terminal gone, as on shutdown

    // --- "after restart": fresh process, fresh terminal, read the file & repaint ---
    const rec = store.read(sid);
    assert.ok(rec && rec.data === snap.data, 'snapshot read back intact');
    assert.equal(rec.archiveSeamRow, archiveSeamRow,
      'the recorded seam row survives the write/read cycle unchanged -- this is the exact value the restore-time hydration probe (server.js\'s _probeHydrationAlignment, via _readScrollbackSnapshotForRestoreAsync) reads to decide by index identity');

    const svc2 = makeService();
    svc2.send({ type: 'create', sessionId: sid, cols: 80, rows: 24 });
    // Feed the serialized blob into the fresh terminal (what restore hydration does).
    svc2.send({ type: 'feed', sessionId: sid, data: rec.data });
    // Re-serialize the reconstituted terminal; its fingerprint must match the original.
    svc2.send({ type: 'serialize', sessionId: sid, requestId: 9, scrollback: 300 });
    const restored = await waitForReply(svc2.replies, 'serialized', 9);
    assert.equal(restored.fp, snap.fp, 'reconstituted terminal fingerprint matches the original (repaint fidelity)');
    svc2.send({ type: 'destroy', sessionId: sid });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('empty session serializes to a small blob and round-trips without error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sbsnap-rt2-'));
  const store = createScrollbackSnapshotStore({ dir });
  const sid = 'roundtrip-empty';
  try {
    const svc = makeService();
    svc.send({ type: 'create', sessionId: sid, cols: 80, rows: 24 });
    svc.send({ type: 'serialize', sessionId: sid, requestId: 1, scrollback: 300 });
    const snap = await waitForReply(svc.replies, 'serialized', 1);
    store.write(sid, { data: snap.data, cols: snap.cols, rows: snap.rows, fp: snap.fp, ts: 1 });
    const rec = store.read(sid);
    assert.ok(rec, 'empty-session snapshot still round-trips');
    // The recorded-seam-identity fix: an empty/never-archived session has no
    // archiveNextAbsRow to derive a seam from -- the write above never set archiveSeamRow
    // (undefined input), so it must round-trip as null, never undefined or a stray 0.
    assert.equal(rec.archiveSeamRow, null);
    svc.send({ type: 'destroy', sessionId: sid });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The recorded-seam-identity fix: the same cycle as the first test above, but with a
// REAL archive attached and enough rows fed to force genuine archiving -- so
// archiveNextAbsRow (and therefore archiveSeamRow) is a real, non-null, positive number,
// not just the null default. Confirms the full derivation server.js's
// _snapshotSessionScrollbackToFile performs (`archiveNextAbsRow - 1`) round-trips through
// the store, and that the restore-time hydration probe would find the recorded row IS the
// archive's own current lastRow (the exact identity check decideAlignment's index path
// relies on).
test('archiveSeamRow round-trips as a real, non-null row index when the archive genuinely has history', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sbsnap-rt3-'));
  const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sbsnap-rt3-archive-'));
  const store = createScrollbackSnapshotStore({ dir });
  const { createScrollbackArchive } = require('../lib/scrollback-archive-store');
  const svcModule = require('../lib/headless-term-service');
  const archive = createScrollbackArchive({ dir: archiveDir, flushMs: 0 });
  svcModule._setScrollbackArchiveForTests(archive);
  const sid = 'roundtrip-seam';
  try {
    const svc = makeService();
    svc.send({ type: 'create', sessionId: sid, cols: 20, rows: 5 });
    const entry = svcModule.getOrCreate(sid);
    await entry.captureHandle.ready;
    // Overflow a small mirror so real archiving happens (same technique as the topup
    // integration tests).
    let data = '';
    for (let i = 0; i < 2600; i += 1) data += `ROW${i}\r\n`;
    svc.send({ type: 'feed', sessionId: sid, data });
    svc.send({ type: 'flush-archive', sessionId: sid, requestId: 2 });
    await waitForReply(svc.replies, 'archive-flushed', 2);

    svc.send({ type: 'serialize', sessionId: sid, requestId: 1, scrollback: 2600 });
    const snap = await waitForReply(svc.replies, 'serialized', 1);
    assert.equal(typeof snap.archiveNextAbsRow, 'number', 'the burst was big enough that real archiving happened');
    assert.ok(snap.archiveNextAbsRow > 0);

    const archiveSeamRow = snap.archiveNextAbsRow - 1;
    store.write(sid, { data: snap.data, cols: snap.cols, rows: snap.rows, fp: snap.fp, ts: 1, archiveSeamRow });
    const rec = store.read(sid);
    assert.equal(rec.archiveSeamRow, archiveSeamRow);
    assert.ok(Number.isFinite(rec.archiveSeamRow) && rec.archiveSeamRow > 0);

    // The identity a real restore-time probe would check: recordedSeamRow === archive's
    // current bounds().lastRow. True here because nothing has archived since the
    // serialize above.
    const bounds = await archive.bounds(sid);
    assert.equal(rec.archiveSeamRow, bounds.lastRow,
      'the recorded seam row must equal the archive\'s own current lastRow -- this IS the index identity decideAlignment checks');

    svc.send({ type: 'destroy', sessionId: sid });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(archiveDir, { recursive: true, force: true });
  }
});
