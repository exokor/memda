'use strict';
// state-sync — extractGrid (worker mirror → row-serialized grid) + round-trip parity.
// Automated fidelity check (no browser): a grid extracted from one term, turned into a cell-diff
// KEYFRAME and applied to a FRESH term, must reproduce identical per-row text AND carry styling.
const { test } = require('node:test');
const assert = require('node:assert');
const { Terminal } = require('@xterm/headless');
const svc = require('../lib/headless-term-service');
const { MAX_TERMINAL_BOOTSTRAP_BYTES } = require('../lib/terminal-bootstrap');
const { computeAnsiPatch } = require('../lib/state-sync/cell-diff');
const { FRAME_PROTOCOL_V2, projectFrameForProtocol } = require('../lib/state-sync/frame-protocol');

const write = (term, d) => new Promise((r) => term.write(d, r));

test('projectDrawableCursor maps every xterm-permitted cursor to a drawable cell', () => {
  for (let rows = 1; rows <= 12; rows += 1) {
    for (let cols = 1; cols <= 20; cols += 1) {
      for (let cursorX = 0; cursorX <= cols; cursorX += 1) {
        for (let cursorY = 0; cursorY < rows; cursorY += 1) {
          const projected = svc.projectDrawableCursor({
            cursorX,
            cursorY,
            baseY: 40,
            start: 40,
            rows,
            cols,
            visible: true,
          });
          assert.ok(projected.cursor.row >= 1 && projected.cursor.row <= rows);
          assert.ok(projected.cursor.col >= 1 && projected.cursor.col <= cols);
          assert.equal(projected.normalized.wrapPending, cursorX === cols);
          assert.equal(projected.normalized.col, cursorX === cols);
        }
      }
    }
  }
});

test('extractGrid projects a real xterm wrap-pending cursor into a valid v2 frame', async () => {
  const id = 'grid-extract-wrap-pending';
  const cols = 8;
  const workerMessages = [];
  svc.bindHeadlessTerminalService({ postMessage: (message) => workerMessages.push(message) });
  const entry = svc.getOrCreate(id, cols, 3);
  await write(entry.term, '12345678');
  assert.equal(entry.term.buffer.active.cursorX, cols, 'fixture reaches xterm logical after-last-cell position');

  const grid = svc.extractGrid(id, { scrollbackRows: 0 });
  assert.equal(grid.cursor.col, cols);
  assert.equal(grid.cursorProjection.wrapPending, true);
  assert.equal(grid.cursorProjection.col, true);
  assert.equal(grid.cursorProjection.sourceCol, cols + 1);
  assert.equal(grid.cursorProjection.targetCol, cols);
  assert.deepEqual(workerMessages.filter((message) => message.type === 'terminal-cursor-normalized'), [{
    type: 'terminal-cursor-normalized',
    sessionId: id,
    axis: 'col',
    reason: 'wrap-pending',
    sourceValue: cols + 1,
    targetValue: cols,
    rows: grid.rows,
    cols,
  }]);
  svc.extractGrid(id, { scrollbackRows: 0 });
  assert.equal(workerMessages.filter((message) => message.type === 'terminal-cursor-normalized').length, 1,
    'normalization diagnostics are sampled per session and axis');

  assert.doesNotThrow(() => projectFrameForProtocol({
    type: 'frame', id, seq: 1, baseSeq: 0, gridRevision: 1, baseGridRevision: 0,
    ansiPatch: '\x1b[1;1H12345678', kind: 'keyframe',
    surface: { id: 'live', epoch: 1, top: 1, rows: grid.rows, cols: grid.cols },
    changedRows: Array.from({ length: grid.rows }, (_, index) => index + 1),
    rowDigests: { algorithm: 'sha256-cell-v1', values: grid.rowDigests },
    cursor: grid.cursor,
  }, FRAME_PROTOCOL_V2));
});

test('extractGrid: viewport + bounded scrollback, newest row last', async () => {
  const id = 'grid-extract-1';
  const entry = svc.getOrCreate(id, 20, 5);
  await write(entry.term, Array.from({ length: 12 }, (_, i) => `row ${i}`).join('\r\n'));
  const g = svc.extractGrid(id, { scrollbackRows: 3 });
  assert.strictEqual(g.cols, 20);
  assert.ok(g.rows >= 5 && g.rows <= 8, `viewport(5)+≤3 scrollback, got ${g.rows}`);
  assert.strictEqual(g.rowAnsi.length, g.rows);
  assert.strictEqual(g.rowDigests.length, g.rows, 'every authoritative row has a cell-v1 digest');
  assert.ok(g.rowDigests.every((digest) => /^[0-9a-f]{64}$/.test(digest)), 'digests are lowercase SHA-256');
  assert.equal(g.digestAlgorithm, 'sha256-cell-v1');
  assert.ok(['normal', 'alternate'].includes(g.bufferType), 'active buffer identity is retained');
  assert.ok(g.rowAnsi[g.rows - 1].includes('row 11'), 'last row is the newest line');
});

test('extractGrid with no scrollback returns exactly the viewport rows', async () => {
  const id = 'grid-extract-vp';
  const entry = svc.getOrCreate(id, 20, 4);
  await write(entry.term, ['a', 'b', 'c', 'd'].join('\r\n'));
  const g = svc.extractGrid(id, { scrollbackRows: 0 });
  assert.strictEqual(g.rows, 4);
});

// The measured root cause -- once the mirror's own xterm scrollback
// (MIRROR_FOREGROUND_ROWS) is full, `buf.baseY` stalls, so the bare buffer-relative
// `start` extractGrid used to return as `baseRow` stops increasing forever, freezing
// frame-emitter.js's scroll-out delta at 0. baseRow must instead be mirror-lifetime-
// ABSOLUTE (start + rawTrimTotal) so it keeps climbing past that point, and an RIS
// (which rebuilds the mirror's buffer from scratch) must DROP it -- the emitter already
// treats a decreasing baseRow as a clear.
test('extractGrid baseRow keeps increasing once the mirror scrollback fills, and drops on an RIS', async () => {
  const { MIRROR_FOREGROUND_ROWS } = require('../lib/terminal-snapshot-options');
  const id = 'grid-extract-baserow-absolute';
  const entry = svc.getOrCreate(id, 20, 5);
  const burst = (n, tag) => Array.from({ length: n }, (_, i) => `${tag}${i}`).join('\r\n') + '\r\n';

  // Fill the mirror's own scrollback well past capacity -- baseY (and the old bare
  // `start`) is now pinned at its cap.
  await write(entry.term, burst(MIRROR_FOREGROUND_ROWS + 500, 'a'));
  const g1 = svc.extractGrid(id, { scrollbackRows: 50 });
  assert.ok(g1.baseRow > 0, 'baseRow should be well past 0 once the mirror scrollback is full');

  // More output after the cap is hit: the OLD implementation would report the exact
  // same baseRow forever from here on (the measured bug). The fixed one must not.
  await write(entry.term, burst(500, 'b'));
  const g2 = svc.extractGrid(id, { scrollbackRows: 50 });
  assert.ok(g2.baseRow > g1.baseRow,
    `baseRow must keep strictly increasing past the mirror scrollback cap: g1=${g1.baseRow} g2=${g2.baseRow}`);

  // RIS: the mirror's buffer is rebuilt from scratch (baseY -> 0), so baseRow must DROP
  // -- frame-emitter.js's surfaceIdentityChanged treats that as a clear.
  await svc.handleMessage({ type: 'reset', sessionId: id });
  const g3 = svc.extractGrid(id, { scrollbackRows: 50 });
  assert.ok(g3.baseRow < g2.baseRow, 'an RIS must drop baseRow below its pre-reset value');

  // And growth must RESUME post-reset (proves the trim hook re-subscribed rather than
  // silently freezing forever the first time any session RIS-resets).
  await write(entry.term, burst(MIRROR_FOREGROUND_ROWS + 500, 'c'));
  const g4a = svc.extractGrid(id, { scrollbackRows: 50 });
  await write(entry.term, burst(500, 'd'));
  const g4b = svc.extractGrid(id, { scrollbackRows: 50 });
  assert.ok(g4b.baseRow > g4a.baseRow,
    'after an RIS, baseRow must resume increasing once the NEW mirror scrollback fills again (rehook)');
});

// extractScrolledOutRowsAbs converts a mirror-lifetime-ABSOLUTE row
// range to the mirror's CURRENT buffer indices, returning only the still-resident tail
// (possibly empty) once earlier rows have genuinely left the mirror -- never null for a
// partially-available range (frame-emitter.js folds the shortfall into elided instead).
test('extractScrolledOutRowsAbs resolves absolute rows to buffer indices and elides what already left the mirror', () => {
  const { extractScrolledOutRowsAbs } = require('../lib/state-sync/mirror-raw-trim-tracker');
  const serializeRow = (line, cols) => Array.from({ length: cols }, (_, x) => line.getCell(x).getChars() || ' ').join('');
  const term = new Terminal({ cols: 4, rows: 2, scrollback: 10, allowProposedApi: true });
  const entry = { term, rawTrimTotal: 7, captureDisabled: true };
  // Buffer holds 12 rows (10 scrollback + 2 viewport); mirror-lifetime absolute row `r`
  // lives at buffer index `r - rawTrimTotal` (7 here).
  return write(term, Array.from({ length: 12 }, (_, i) => String(i).padEnd(4, ' ')).join('\r\n')).then(() => {
    // Fully resident: absolute [7, 10) -> buffer indices [0, 3).
    const full = extractScrolledOutRowsAbs(entry, 7, 3, serializeRow);
    assert.strictEqual(full.length, 3, 'fully-resident absolute range returns every row');
    // Partially evicted: absolute [4, 8) -> buffer indices [-3, 1) -- only index 0 exists.
    const partial = extractScrolledOutRowsAbs(entry, 4, 4, serializeRow);
    assert.strictEqual(partial.length, 1, 'only the still-resident tail is returned, never null, for a partially-evicted range');
    // Fully evicted: absolute [0, 4) -> buffer indices [-7, -3) -- none exist.
    const gone = extractScrolledOutRowsAbs(entry, 0, 4, serializeRow);
    assert.deepStrictEqual(gone, [], 'a fully-evicted absolute range returns an empty array, not null, so the caller marks it elided');
    // Invalid calls stay null (unchanged contract).
    assert.strictEqual(extractScrolledOutRowsAbs(null, 0, 1, serializeRow), null);
    assert.strictEqual(extractScrolledOutRowsAbs(entry, 0, 0, serializeRow), null);
    try { term.dispose(); } catch { /* expected: disposable throwaway terminal */ }
  });
});

test('extractGridFromTerm is byte-for-byte grid-parity with the session-id wrapper', async () => {
  const id = 'grid-extract-wrapper-parity';
  const entry = svc.getOrCreate(id, 20, 4);
  await write(entry.term, '\x1b[38;2;1;2;3mhello\x1b[0m\r\n🙂 tail');
  const wrapped = svc.extractGrid(id, { scrollbackRows: 0 });
  const direct = svc.extractGridFromTerm(entry.term, { scrollbackRows: 0 });
  assert.deepStrictEqual(direct, wrapped);
});

test('extractGridFromTerm reads hidden cursor truth from its passed replay terminal', async () => {
  const term = new Terminal({ cols: 12, rows: 3, allowProposedApi: true });
  await write(term, 'hidden replay cursor\x1b[?25l');
  assert.equal(term._core.coreService.isCursorHidden, true, 'fixture hides the replay cursor');
  const grid = svc.extractGridFromTerm(term, { scrollbackRows: 0 });
  assert.equal(grid.cursor.visible, false,
    'a disposable replay has no session entry; visibility must come from its own xterm core');
  term.dispose();
});

// truncateBootstrapAnsi now keeps the
// TAIL (the live viewport + newest scrollback), not the head -- a base bootstrap can now carry
// the mirror's own scrollback, and the OLDEST SCROLLBACK rows are the ones dropped on an
// oversized payload, never the viewport. The cap also moved 256 KiB -> 1 MiB. This fixture
// models the real shape the fix targets: many short FILLER scrollback rows (so the mirror's own
// 2000-row cap, not raw byte count, bounds how much survives) followed by a small viewport whose
// LAST line carries the marker -- truncation must eat only into the old filler rows, never into
// the viewport that holds the marker.
test('an oversized bootstrap replays only its bounded ANSI prefix and keeps the final marker (the newest/tail content)', async () => {
  const id = `grid-bootstrap-overcap-${Date.now()}`;
  const messages = [];
  const bound = svc.bindHeadlessTerminalService({ postMessage: message => messages.push(message) });
  const entry = svc.getOrCreate(id, 600, 30);
  const marker = 'FINAL_BOOTSTRAP_MARKER_ONCE';
  // 2,100 filler rows > the mirror's 2000-row MIRROR_FOREGROUND_ROWS cap (the oldest ~100 are
  // simply never retained, same as any live session), each padded to comfortably fill a 600-col
  // row, so ~2,030 retained rows x ~600 bytes clears the 1 MiB cap by a wide margin.
  const filler = Array.from({ length: 2_100 }, (_, i) => `ROW_${i}_`.padEnd(590, 'S')).join('\r\n');
  await write(entry.term, filler + '\r\n' + marker);

  await bound.handleMessage({
    type: 'serialize-bootstrap', sessionId: id, requestId: 'overcap', scrollback: 2000,
    clientId: 'client-overcap', socketGeneration: 1,
  });
  const serialized = messages.find(message => message.type === 'serialized' && message.requestId === 'overcap');
  assert.ok(serialized?.bootstrap, 'the bounded base must reserve a bootstrap cursor');
  assert.ok(Buffer.byteLength(serialized.data, 'utf8') < MAX_TERMINAL_BOOTSTRAP_BYTES,
    'the worker must return a bounded ANSI payload, not an over-cap response');
  assert.ok(serialized.data.length < filler.length, 'truncation actually occurred for this oversized input');
  assert.equal(serialized.data.includes(marker), true,
    'tail-keeping truncation preserves the newest content (the viewport, where the marker lives) -- only the oldest scrollback rows are dropped');

  // Because tail-keeping truncation preserves the viewport exactly, the served base can already
  // match the live grid bit for bit -- unlike the old head-keeping contract, ACK/flush is not
  // guaranteed to release a catch-up frame here (there may be nothing left to catch up on). The
  // reservation/ACK/flush lifecycle must still complete cleanly either way, and the live mirror
  // itself (ground truth, independent of what got sent) must still hold the marker exactly once.
  await bound.handleMessage({
    type: 'terminal-bootstrap-ack', sessionId: id, requestId: 'overcap',
    clientId: 'client-overcap', socketGeneration: 1, baseSeq: serialized.bootstrap.baseSeq,
  });
  await bound.handleMessage({
    type: 'terminal-bootstrap-flush', sessionId: id, requestId: 'overcap',
    clientId: 'client-overcap', socketGeneration: 1,
  });
  const frame = messages.find(message => message.type === 'frame' && message.id === id);
  const flushed = messages.find(message => message.type === 'terminal-bootstrap-flushed' && message.requestId === 'overcap');
  assert.ok(flushed, 'worker always returns a bootstrap flush receipt, even when no frame was needed');
  assert.equal(flushed.accepted, true);
  assert.equal(flushed.throughSeq, frame ? frame.seq : serialized.bootstrap.baseSeq);
  if (frame) {
    assert.equal(frame.seq, serialized.bootstrap.baseSeq + 1);
    assert.equal(frame.baseSeq, serialized.bootstrap.baseSeq);
  }
  const liveLines = [];
  for (let i = 0; i < entry.term.buffer.active.length; i += 1) {
    const line = entry.term.buffer.active.getLine(i);
    liveLines.push(line ? line.translateToString(true) : '');
  }
  const liveText = liveLines.join('\n');
  assert.equal(liveText.split(marker).length - 1, 1, 'the live mirror itself still holds the marker exactly once');
});

// Fixture sized well past the raised 1 MiB cap (see the oversized-bootstrap test above)
// so truncation still triggers and the injected replay-parser failure still forces the
// fallback-to-empty-base path. The cap is on SERIALIZED bytes, so a per-cell SGR change makes
// each cell cost ~11 bytes and a 300x400 viewport (120k cells) crosses 1 MiB -- the previous
// 1800x700 plain-'y' fixture needed 1.26M cells for the same bytes and spent 4-6.5 s of CPU in
// the row serializer alone (state-sync-cell-codec normalizeTuple/encodeCanonicalRow), which on a
// load-150 host outran the 38 s no-output stall window and got the file ledgered as an exit-hang
// five times (..17). Same truncation path, ~10x fewer cells.
test('an injected replay parser failure sends one bounded empty base and releases the complete live tail', async () => {
  const id = `grid-bootstrap-replay-failure-${Date.now()}`;
  const messages = [];
  const bound = svc.bindHeadlessTerminalService({ postMessage: message => messages.push(message) });
  const entry = svc.getOrCreate(id, 300, 400);
  const marker = 'REPLAY_FAILURE_FINAL_MARKER';
  entry._bootstrapReplayTerminalFactory = () => { throw new Error('injected replay parser failure'); };
  let filler = '';
  for (let i = 0; i < 300 * 400 - marker.length - 1; i += 1) {
    filler += `\x1b[38;5;${(i % 200) + 16}m${i % 2 ? 'y' : 'z'}`;
  }
  await write(entry.term, filler + '\x1b[0m' + marker);

  await bound.handleMessage({
    type: 'serialize-bootstrap', sessionId: id, requestId: 'replay-failure', scrollback: 0,
    clientId: 'client-replay-failure', socketGeneration: 1,
  });
  const serialized = messages.find(message => message.type === 'serialized' && message.requestId === 'replay-failure');
  assert.ok(serialized?.bootstrap, 'replay failure must not silently abandon the bootstrap');
  assert.equal(serialized.data, '', 'the fallback base is truthful about having no replayed bytes');

  await bound.handleMessage({
    type: 'terminal-bootstrap-ack', sessionId: id, requestId: 'replay-failure',
    clientId: 'client-replay-failure', socketGeneration: 1, baseSeq: serialized.bootstrap.baseSeq,
  });
  await bound.handleMessage({
    type: 'terminal-bootstrap-flush', sessionId: id, requestId: 'replay-failure',
    clientId: 'client-replay-failure', socketGeneration: 1,
  });
  const frame = messages.find(message => message.type === 'frame' && message.id === id);
  assert.ok(frame, 'the live terminal must catch up after the empty fallback baseline');
  assert.equal(frame.ansiPatch.split(marker).length - 1, 1);
});

test('extractGrid reads cursor visibility from the real xterm 6 core service', async () => {
  const id = 'grid-extract-cursor-visibility';
  const entry = svc.getOrCreate(id, 20, 4);
  await write(entry.term, 'visible');
  assert.strictEqual(svc.extractGrid(id).cursor.visible, true);
  await write(entry.term, '\x1b[?25l');
  assert.strictEqual(entry.term._core.coreService.isCursorHidden, true, 'fixture exercises pinned xterm internals');
  assert.strictEqual(svc.extractGrid(id).cursor.visible, false, 'hidden cursor is authoritative');
  await write(entry.term, '\x1b[?25h');
  assert.strictEqual(svc.extractGrid(id).cursor.visible, true);
});

test('LIVE sync is viewport-only — a scrollback-inclusive grid clamps on a viewport-sized client', async () => {
  // ROOT-CAUSE regression (the "unusable, can't type in Claude/Codex" bug): the worker fed extractGrid
  // the LIVE scrollback window (was 500 rows), the cell-diff positions EVERY row by absolute CUP
  // (\x1b[r;1H), and the client xterm is only VIEWPORT-height tall. xterm clamps CUP targets past the
  // viewport height to the bottom row, so scrollback + viewport smash together into garble and the
  // composer cursor lands at the wrong place. The plain-PTY e2e missed it because that session had
  // ≤ viewport rows total (no scrollback ⇒ grid == viewport). The live window MUST be viewport-only.
  assert.strictEqual(svc.STATE_SYNC_SCROLLBACK_ROWS, 0, 'live sync must extract the viewport ONLY (mosh syncs the visible screen, not scrollback)');

  const id = 'grid-extract-live-vp';
  const VP = 5;
  const entry = svc.getOrCreate(id, 20, VP);
  await write(entry.term, Array.from({ length: 12 }, (_, i) => `row ${i}`).join('\r\n')); // 7 lines scroll off

  const o = entry.term.buffer.active;
  const serverVp = Array.from({ length: VP }, (_, r) => o.getLine(o.baseY + r).translateToString(true));

  // Extract exactly as the live worker does, keyframe it, apply to a VIEWPORT-SIZED client.
  const g = svc.extractGrid(id, { scrollbackRows: svc.STATE_SYNC_SCROLLBACK_ROWS });
  assert.strictEqual(g.rows, VP, 'live grid is exactly the viewport height');
  const client = new Terminal({ cols: 20, rows: VP, scrollback: 50, allowProposedApi: true });
  await write(client, computeAnsiPatch({ rowAnsi: [] }, g).ansi);
  const c = client.buffer.active;
  for (let r = 0; r < VP; r++) {
    assert.strictEqual(c.getLine(c.baseY + r).translateToString(true), serverVp[r], `viewport row ${r} parity`);
  }
  // The composer cursor maps into the visible viewport (never clamped past the bottom).
  assert.ok(g.cursor.row >= 1 && g.cursor.row <= VP, `cursor row must be inside the viewport, got ${g.cursor.row}`);
});

// emitClampRows — bottom-anchored frame emission. ROOT-CAUSE regression (the "running Claude composer
// renders blank" bug): when a primary rows-only SHRINK resize is HELD mid-stream (StreamResizePolicy
// flap-hold), the PTY/mirror stays TALLER than the already-shrunk client. A top-aligned full-height frame
// then positions the agent's bottom-pinned composer at rows past the client's last row, where xterm
// CUP-clamps every write onto the bottom row and the composer collapses to blank. Fix: while the shrink is
// held, the worker bottom-anchors the emitted grid to the held target height so the composer is always
// inside the frame and the (matching-height) client paints it 1:1. This is the inverse of orphanRowsToClear.
test('extractGrid: emitClampRows bottom-anchors to the LAST clampRows viewport rows (composer kept)', async () => {
  const id = 'grid-extract-clamp';
  const VP = 6;
  const entry = svc.getOrCreate(id, 20, VP);
  // 12 lines: 6 scroll off, viewport = "row 6".."row 11" ("row 11" stands in for the bottom composer).
  await write(entry.term, Array.from({ length: 12 }, (_, i) => `row ${i}`).join('\r\n'));

  // No clamp ⇒ full viewport (unchanged behavior).
  const full = svc.extractGrid(id, { scrollbackRows: 0 });
  assert.strictEqual(full.rows, VP, 'no clamp ⇒ full viewport');
  assert.ok(full.rowAnsi[0].includes('row 6'), 'full grid top is the first viewport row');

  // Client shrank to 4 rows while the PTY mirror is still 6 → clamp to 4, bottom-anchored.
  entry.emitClampRows = 4;
  const g = svc.extractGrid(id, { scrollbackRows: 0 });
  assert.strictEqual(g.rows, 4, 'clamp ⇒ exactly clampRows rows');
  assert.strictEqual(g.rowAnsi.length, 4);
  assert.ok(g.rowAnsi[0].includes('row 8'), `bottom-anchored: top is viewport row 3 ("row 8"), got "${g.rowAnsi[0]}"`);
  assert.ok(g.rowAnsi[3].includes('row 11'), 'bottom row (composer proxy "row 11") is kept');
  // baseRow advances by the trimmed top rows so cell-diff stays consistent frame-to-frame.
  assert.strictEqual(g.baseRow, full.baseRow + (VP - 4), 'baseRow shifts down by the trimmed top rows');

  // Round-trip onto a CLIENT of the clamped height: the composer row paints 1:1, never CUP-clamped.
  const client = new Terminal({ cols: 20, rows: 4, scrollback: 50, allowProposedApi: true });
  await write(client, computeAnsiPatch({ rowAnsi: [] }, g).ansi);
  const c = client.buffer.active;
  assert.strictEqual(c.getLine(c.baseY + 3).translateToString(true).trim(), 'row 11', 'composer row visible on the client');
  assert.strictEqual(c.getLine(c.baseY + 0).translateToString(true).trim(), 'row 8', 'top client row is the bottom-anchored start');
});

test('extractGrid: emitClampRows is inert when >= viewport or <= 0 (no trim)', async () => {
  const id = 'grid-extract-clamp-inert';
  const VP = 5;
  const entry = svc.getOrCreate(id, 20, VP);
  await write(entry.term, Array.from({ length: 9 }, (_, i) => `L${i}`).join('\r\n'));
  const base = svc.extractGrid(id, { scrollbackRows: 0 });

  entry.emitClampRows = VP;        // equal to viewport ⇒ inert (PTY caught up)
  assert.deepStrictEqual(svc.extractGrid(id, { scrollbackRows: 0 }).rowAnsi, base.rowAnsi, 'clamp==viewport ⇒ full grid');
  entry.emitClampRows = VP + 3;    // larger than viewport ⇒ inert
  assert.strictEqual(svc.extractGrid(id, { scrollbackRows: 0 }).rows, VP, 'clamp>viewport ⇒ full grid');
  entry.emitClampRows = 0;         // cleared ⇒ inert
  assert.strictEqual(svc.extractGrid(id, { scrollbackRows: 0 }).rows, VP, 'clamp 0 ⇒ full grid');
  entry.emitClampRows = -2;        // garbage ⇒ inert (fail-safe)
  assert.strictEqual(svc.extractGrid(id, { scrollbackRows: 0 }).rows, VP, 'negative clamp ⇒ full grid');
});

test('round-trip parity: extractGrid → keyframe → fresh term has identical text + carries SGR', async () => {
  const id = 'grid-extract-rt';
  const entry = svc.getOrCreate(id, 24, 4);
  await write(entry.term, '\x1b[31mERROR\x1b[0m here\r\nplain text\r\n\x1b[1;32m+ added line\x1b[0m\r\ntail');
  const g = svc.extractGrid(id, { scrollbackRows: 0 });
  assert.strictEqual(g.rows, 4);

  // Apply the keyframe (empty prev → g) to a fresh term of matching dims.
  const fresh = new Terminal({ cols: 24, rows: 4, scrollback: 50, allowProposedApi: true });
  const { ansi, changedRowCount } = computeAnsiPatch({ cols: 24, rows: 0, rowAnsi: [] }, g);
  assert.strictEqual(changedRowCount, 4, 'keyframe rewrites every row');
  await write(fresh, ansi);

  const o = entry.term.buffer.active;
  const f = fresh.buffer.active;
  for (let r = 0; r < 4; r++) {
    const a = o.getLine(o.baseY + r).translateToString(true);
    const b = f.getLine(f.baseY + r).translateToString(true);
    assert.strictEqual(b, a, `row ${r} text parity: "${b}" !== "${a}"`);
  }
  // Styling carried through the patch (red ERROR + bold-green added line).
  assert.ok(/\x1b\[[0-9;]*31[0-9;]*m/.test(ansi), 'red SGR carried');
  assert.ok(/\x1b\[[0-9;]*32[0-9;]*m/.test(ansi), 'green SGR carried');
});

test('round-trip parity: state-sync rows preserve palette and truecolor cell attrs', async () => {
  const id = 'grid-extract-color-attrs';
  const entry = svc.getOrCreate(id, 32, 3);
  await write(entry.term,
    '\x1b[38;5;214mIDX\x1b[0m default\r\n' +
    '\x1b[38;2;255;80;40mRGB\x1b[0m \x1b[48;5;52mBG \x1b[0m\r\n' +
    '\x1b[1;2;36mATTR\x1b[0m');
  const g = svc.extractGrid(id, { scrollbackRows: 0 });
  const rowBlob = g.rowAnsi.join('\n');
  assert.match(rowBlob, /\x1b\[[0-9;]*38;5;214[0-9;]*m/, 'indexed foreground carried in row ANSI');
  assert.match(rowBlob, /\x1b\[[0-9;]*38;2;255;80;40[0-9;]*m/, 'truecolor foreground carried in row ANSI');
  assert.match(rowBlob, /\x1b\[[0-9;]*48;5;52[0-9;]*m/, 'indexed background carried in row ANSI');

  const client = new Terminal({ cols: 32, rows: 3, scrollback: 50, allowProposedApi: true });
  await write(client, computeAnsiPatch({ rowAnsi: [] }, g).ansi);
  const b = client.buffer.active;
  const indexed = b.getLine(b.baseY + 0).getCell(0);
  const rgb = b.getLine(b.baseY + 1).getCell(0);
  const bg = b.getLine(b.baseY + 1).getCell(4);
  const attr = b.getLine(b.baseY + 2).getCell(0);
  assert.strictEqual(indexed.getFgColor(), 214);
  assert.notStrictEqual(indexed.getFgColorMode(), 0);
  assert.strictEqual(rgb.getFgColor(), (255 << 16) | (80 << 8) | 40);
  assert.notStrictEqual(rgb.getFgColorMode(), 0);
  assert.strictEqual(bg.getBgColor(), 52);
  assert.notStrictEqual(bg.getBgColorMode(), 0);
  assert.ok(attr.isBold(), 'bold carried');
  assert.ok(attr.isDim(), 'dim carried');
  assert.notStrictEqual(attr.getFgColorMode(), 0, 'ANSI foreground carried');
});

test('round-trip parity on an INCREMENTAL diff (one row changes)', async () => {
  const id = 'grid-extract-inc';
  const entry = svc.getOrCreate(id, 16, 3);
  await write(entry.term, 'one\r\ntwo\r\nthree');
  const g1 = svc.extractGrid(id, { scrollbackRows: 0 });

  // Build a "client" term at g1 (keyframe), then change one row on the server and apply the diff.
  const client = new Terminal({ cols: 16, rows: 3, scrollback: 50, allowProposedApi: true });
  await write(client, computeAnsiPatch({ rowAnsi: [] }, g1).ansi);

  await write(entry.term, '\x1b[2;1H\x1b[2KTWO-changed'); // server mutates row 2
  const g2 = svc.extractGrid(id, { scrollbackRows: 0 });
  const diff = computeAnsiPatch(g1, g2);
  assert.strictEqual(diff.changedRowCount, 1, 'only row 2 changed');
  await write(client, diff.ansi);

  const f = client.buffer.active;
  assert.strictEqual(f.getLine(f.baseY + 0).translateToString(true), 'one');
  assert.strictEqual(f.getLine(f.baseY + 1).translateToString(true), 'TWO-changed');
  assert.strictEqual(f.getLine(f.baseY + 2).translateToString(true), 'three');
});

// The server derives mouse tracking from its OWN PARSED MIRROR, never from
// a byte regex over the chunk. The mirror is fed the UNSTRIPPED stream, so `term.modes
// .mouseTrackingMode` is ground truth for a fresh session, a resumed session and -- decisively --
// an ADOPTED pty that entered its modes before this server process existed. A scan-based
// implementation cannot pass the adoption test below, which is the point of writing it.
test('extractGridFromTerm reports the mirror`s parsed mouse tracking and encoding', async () => {
  const id = 'grid-extract-mouse-modes';
  const entry = svc.getOrCreate(id, 20, 4);
  const bare = svc.extractGrid(id, { scrollbackRows: 0 });
  assert.strictEqual(bare.mouseTracking, 'none');
  assert.strictEqual(bare.mouseEncoding, 'x10', 'X10 is the documented fallback');

  await write(entry.term, '\x1b[?1000h\x1b[?1006h');
  const vt200 = svc.extractGrid(id, { scrollbackRows: 0 });
  assert.strictEqual(vt200.mouseTracking, 'vt200');
  assert.strictEqual(vt200.mouseEncoding, 'sgr', 'the app chose SGR (?1006h); it is honoured verbatim');

  await write(entry.term, '\x1b[?1003h');
  assert.strictEqual(svc.extractGrid(id, { scrollbackRows: 0 }).mouseTracking, 'any');

  await write(entry.term, '\x1b[?1016h');
  assert.strictEqual(svc.extractGrid(id, { scrollbackRows: 0 }).mouseEncoding, 'sgr-pixels');

  await write(entry.term, '\x1b[?1000l\x1b[?1003l');
  assert.strictEqual(svc.extractGrid(id, { scrollbackRows: 0 }).mouseTracking, 'none',
    'a disable is reported as faithfully as an enable');
});

test('modes set ONCE then hundreds of plain-text chunks still report the mode', async () => {
  const id = 'grid-extract-mouse-adopted';
  const entry = svc.getOrCreate(id, 20, 4);
  // All five mouse modes enabled in one startup DECSET burst, as a terminal emulator emits them.
  await write(entry.term, '\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h');
  for (let i = 0; i < 200; i += 1) {
    await write(entry.term, `plain chunk ${i} with no DECSET at all\r\n`);
    const grid = svc.extractGrid(id, { scrollbackRows: 0 });
    assert.strictEqual(grid.mouseTracking, 'any', `chunk ${i}`);
    assert.strictEqual(grid.mouseEncoding, 'sgr', `chunk ${i}`);
  }
});

test('all three return paths carry the fields, and a term with no modes does not throw', () => {
  // The !term guard.
  const noTerm = svc.extractGridFromTerm(null, {});
  assert.strictEqual(noTerm.mouseTracking, 'none');
  assert.strictEqual(noTerm.mouseEncoding, 'x10');

  // The !length || !viewportRows guard: a real-shaped term whose buffer reports nothing.
  const emptyBuffer = {
    cols: 20, rows: 0,
    buffer: { active: { type: 'normal', length: 0, baseY: 0 }, alternate: {} },
    modes: { mouseTrackingMode: 'drag' },
    _core: { coreMouseService: { activeEncoding: 'SGR' } },
  };
  const empty = svc.extractGridFromTerm(emptyBuffer, {});
  assert.strictEqual(empty.rows, 0, 'this is the early-return path');
  assert.strictEqual(empty.mouseTracking, 'drag', 'an early return still reports the truth it can read');
  assert.strictEqual(empty.mouseEncoding, 'sgr');

  // A terminal object with no `modes` and no `_core` must default, not throw, out of grid
  // extraction -- the reads are wrapped in the same try/catch shape as
  // _stateSyncSynchronizedOutputOpen.
  const bareObject = {
    cols: 20, rows: 0,
    buffer: { active: { type: 'normal', length: 0, baseY: 0 }, alternate: {} },
  };
  const defaulted = svc.extractGridFromTerm(bareObject, {});
  assert.strictEqual(defaulted.mouseTracking, 'none');
  assert.strictEqual(defaulted.mouseEncoding, 'x10');

  // And a term whose private accessors THROW (a future xterm layout change) must also default.
  const throwing = {
    cols: 20, rows: 0,
    buffer: { active: { type: 'normal', length: 0, baseY: 0 }, alternate: {} },
    get modes() { throw new Error('layout moved'); },
    get _core() { throw new Error('layout moved'); },
  };
  const survived = svc.extractGridFromTerm(throwing, {});
  assert.strictEqual(survived.mouseTracking, 'none');
  assert.strictEqual(survived.mouseEncoding, 'x10');
});

// End to end through the REAL worker: a pty whose mouse modes were entered BEFORE any browser
// attached (the adopted-pty / late-join case the `tui-mode` channel structurally cannot serve) must
// report the mode on its FIRST keyframe after attach. This drives the actual worker message handler
// (create -> data -> client-attached) and reads the frame the worker posts to the main process, so
// it covers the mint, the emitter's surface payload and the worker transport in one assertion.
test('a pty whose modes predate the attach reports surface.mouse on the FIRST keyframe', async () => {
  const id = 'grid-extract-mouse-first-keyframe';
  const frames = [];
  svc.bindHeadlessTerminalService({
    postMessage: (message) => { if (message && message.type === 'frame') frames.push(message); },
  });
  await svc.handleMessage({ type: 'create', sessionId: id, cols: 40, rows: 6 });
  const entry = svc.getOrCreate(id, 40, 6);
  // Modes first, and a redraw so the mirror has content -- no client is attached yet.
  await write(entry.term, '\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h');
  await write(entry.term, 'fullscreen agent transcript\r\n');

  frames.length = 0;
  await svc.handleMessage({ type: 'client-attached', sessionId: id, clientId: 'late-joiner', socketGeneration: 1 });

  const keyframe = frames.find((frame) => frame.keyframe === true);
  assert.ok(keyframe, 'attaching must mint a keyframe for the new viewer');
  assert.deepStrictEqual(keyframe.surface.mouse, { tracking: 'any', encoding: 'sgr' },
    'the late joiner learns the mouse mode from the frame it is already receiving');
  // And the frame the relay would hand a v2 client keeps it -- the surface rebuild names the field.
  const projected = projectFrameForProtocol({ ...keyframe, type: 'frame' }, FRAME_PROTOCOL_V2);
  assert.deepStrictEqual(projected.surface.mouse, { tracking: 'any', encoding: 'sgr' });
});

// The premise, verified rather than assumed. The adopted design asserts the mirror "receives the
// unstripped stream", which is true for a HOSTED pty (its embedded headless terminal is fed the raw
// bytes -- see the snapshot-strip comment in lib/headless-term-service.js) but was NOT true for a
// legacy in-process pty: both legacy feed sites handed the SHARED headless worker `cleanData`, the
// browser-bound copy with ?1000h/?1002h/?1003h/?1006h/?1015h already removed. A mirror that never
// sees an enable parses no mouse mode, so surface.mouse would have read 'none' forever on that path
// -- the carriage would be real and the value would be a lie.
//
// First half: prove the mirror genuinely depends on the enables (so the feed is load-bearing, not a
// formality). Second half: pin that each legacy feed site hands the worker the MIRROR copy.
test('a mirror fed the browser-stripped copy parses NO mouse mode -- the mirror feed must be the unstripped one', async () => {
  const raw = '\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006hagent transcript\r\n';
  const browserCopy = raw.replace(/\x1b\[\?100[0236]h|\x1b\[\?1015h/g, '');

  const stripped = svc.getOrCreate('grid-extract-mouse-feed-stripped', 40, 6);
  await write(stripped.term, browserCopy);
  const strippedGrid = svc.extractGrid('grid-extract-mouse-feed-stripped', { scrollbackRows: 0 });
  assert.strictEqual(strippedGrid.mouseTracking, 'none',
    'this is the bug: the browser-bound copy carries no enable, so the mirror parses no mouse');

  const unstripped = svc.getOrCreate('grid-extract-mouse-feed-raw', 40, 6);
  await write(unstripped.term, raw);
  const rawGrid = svc.extractGrid('grid-extract-mouse-feed-raw', { scrollbackRows: 0 });
  assert.strictEqual(rawGrid.mouseTracking, 'any');
  assert.strictEqual(rawGrid.mouseEncoding, 'sgr');
});

test('both legacy pty feed sites hand the headless worker the mirror copy, never the browser copy', () => {
  const fs = require('node:fs');
  const nodePath = require('node:path');
  const root = nodePath.join(__dirname, '..');
  const sites = [
    ['lib/session-create/response.js', 'runtime._enqueueHeadlessFeed('],
    // The legacy attach PTY feed site moved verbatim out of server.js into
    // lib/api/session-attach.js, whose server.js bindings now read as `_deps.<name>`; read the
    // module with the seam prefix stripped so the pinned call text is unchanged.
    ['lib/api/session-attach.js', 'if (!_sessionHostOwnsLiveHeadless(tabId)) enqueueHeadlessFeed2('],
  ];
  const readSite = (file) => fs.readFileSync(nodePath.join(root, file), 'utf8').replace(/\b_deps\./g, '');
  for (const [file, call] of sites) {
    const source = readSite(file);
    const index = source.indexOf(call);
    assert.ok(index > 0, `${file} must still feed the shared headless worker for legacy ptys`);
    const line = source.slice(index, source.indexOf('\n', index));
    assert.ok(!line.includes('cleanData'),
      `${file}: the mirror must not be fed the browser-stripped copy -- that is the ground truth (got: ${line.trim()})`);
    assert.match(line, /mirrorData/,
      `${file}: feed the mirror copy, which keeps the mouse-tracking enables the browser fan-out strips`);
  }
  // The browser-bound strip itself is preserved -- it now lives in the one
  // shared helper both sites call, and that helper is what keeps the browser copy byte-identical.
  for (const [file] of sites) {
    const source = readSite(file);
    assert.match(source, /splitMirrorAndBrowserChunks\(/,
      `${file}: both feeds come from the one shared split so the rule cannot drift between them`);
  }
  const sanitizer = fs.readFileSync(nodePath.join(root, 'lib/mirror-feed-sanitize.js'), 'utf8');
  assert.match(sanitizer, /\/\\x1b\\\[\\\?100\[0236\]h\|\\x1b\\\[\\\?1015h\/g/,
    'the mouse-enable strip on the browser fan-out stays exactly as it is');
});

// flushHeadlessFeed2's live-session guard resolves the session
// through the injected `getSession` accessor, never the raw `_deps.sessions` map. The census's
// `sessions.get(` / `sessions.has(` textual count is exactly what this pin keeps at zero for the
// guard: `!sessions.has(t) || sessions.get(t) !== session` is equivalent to
// `getSession(t) !== session`, because `session` here is always a live object.
test('the headless-feed guard reads its session through the injected getSession dep', () => {
  const fs = require('node:fs');
  const nodePath = require('node:path');
  const root = nodePath.join(__dirname, '..');
  const raw = fs.readFileSync(nodePath.join(root, 'lib/api/session-attach.js'), 'utf8');
  assert.match(raw, /_deps\.getSession\(tabId\) !== session/,
    'flushHeadlessFeed2 must guard against a replaced session via the injected getSession accessor');
  assert.doesNotMatch(raw, /_deps\.sessions\.(?:get|has)\(tabId\)/,
    'no raw sessions-map READ of tabId may survive in session-attach.js (the tab-scoped write stays)');
});

// ---- Frame-v2 wrapped-row fidelity ----

const { serializeRowState, serializeRow, wrapRowAnsi, stripWrapPrefix } = require('../lib/state-sync/row-serializer');
const { gridsEqual } = require('../lib/state-sync/frame-emitter');

function wrapFixtures(cols) {
  return [
    'A'.repeat(cols + 7),
    'C'.repeat(cols - 1) + '漢' + 'DD', // wide char forced to wrap: empty last cell on the predecessor
    'E'.repeat(cols - 2) + '漢' + 'FF', // wide glyph occupies the last two columns
    '\x1b[31m' + 'G'.repeat(cols + 3) + '\x1b[0m', // styled tail (palette)
    '\x1b[1;38;2;10;200;30m' + 'H'.repeat(cols + 2) + '\x1b[0m', // bold truecolor tail
    'I'.repeat(cols) + ' ', // continuation is only a space
    'J'.repeat(cols * 2 + 5), // 3-row wrap run
  ];
}

async function assertWrapOracle(mirror, client, grid, label) {
  const mb = mirror.buffer.active;
  const cb = client.buffer.active;
  for (let r = 0; r < grid.rows; r++) {
    const m = mb.getLine(mb.baseY + r);
    const c = cb.getLine(cb.baseY + r);
    assert.equal(c.translateToString(false), m.translateToString(false), `${label}: row ${r + 1} text`);
    if (r === 0) continue; // viewport row 1's wrap flag is the documented one-row loss
    assert.equal(c.isWrapped, m.isWrapped, `${label}: row ${r + 1} isWrapped`);
    assert.equal(serializeRowState(c, mirror.cols).digest, grid.rowDigests[r], `${label}: row ${r + 1} digest`);
  }
}

test('wrapped rows survive keyframe, diff and scroll paints with text, isWrapped and digests intact', async () => {
  for (const cols of [20, 33, 40]) {
    const rows = 20;
    const mirror = new Terminal({ cols, rows, allowProposedApi: true });
    const client = new Terminal({ cols, rows, allowProposedApi: true });
    const entry = {};
    try {
      for (const fixture of wrapFixtures(cols)) await write(mirror, fixture + '\r\n');
      const g1 = svc.extractGridFromTerm(mirror, { entry });
      assert.equal(g1.rowWrapped.length, g1.rows);
      assert.ok(g1.rowWrapped.some(Boolean), 'fixtures produce wrapped rows');
      assert.equal(g1.rowWrapped[0], false, 'viewport row 1 never carries a prefix');
      await write(client, computeAnsiPatch({ rowAnsi: [] }, g1, { keyframe: true }).ansi);
      await assertWrapOracle(mirror, client, g1, `cols ${cols} keyframe`);

      await write(mirror, 'K'.repeat(cols + 3) + '\r\n');
      const g2 = svc.extractGridFromTerm(mirror, { entry });
      await write(client, computeAnsiPatch(g1, g2).ansi);
      await assertWrapOracle(mirror, client, g2, `cols ${cols} diff`);

      let prev = g2;
      let scrolls = 0;
      for (let n = 0; n < 6; n++) { // scrolls the window; wrapped rows shift, one lands on row 1
        await write(mirror, 'L'.repeat(cols * 2 + n) + '\r\n');
        const next = svc.extractGridFromTerm(mirror, { entry });
        if (next.baseRow > prev.baseRow) scrolls += 1;
        await write(client, computeAnsiPatch(prev, next).ansi);
        await assertWrapOracle(mirror, client, next, `cols ${cols} scroll ${n}`);
        prev = next;
      }
      assert.ok(scrolls >= 3, 'the window scrolled with delta > 0');
    } finally { mirror.dispose(); client.dispose(); }
  }
});

test('stripWrapPrefix round-trips wrapRowAnsi and never eats a plain row', async () => {
  const term = new Terminal({ cols: 20, rows: 6, allowProposedApi: true });
  try {
    await write(term, 'C'.repeat(19) + '漢' + 'DD\r\n' + '\x1b[31m' + 'G'.repeat(23) + '\x1b[0m\r\n' + 'I'.repeat(20) + ' \r\n');
    const buf = term.buffer.active;
    for (let r = 1; r < 6; r++) {
      const line = buf.getLine(r);
      if (!line.isWrapped) continue;
      const body = serializeRow(line, 20);
      const wrapped = wrapRowAnsi(buf.getLine(r - 1), 20, body);
      assert.ok(wrapped.startsWith('\x1b[A\x1b['), `row ${r} carries a prefix`);
      assert.ok(!/\x1b\[\d+;\d+H/.test(wrapped), 'the prefix contains no CUP');
      assert.equal(stripWrapPrefix(wrapped), body, `row ${r} round-trips`);
    }
  } finally { term.dispose(); }
  for (const plain of ['', 'abc', '   x', '\x1b[31mred\x1b[0m', '\x1b]8;;http://x\x07link\x1b]8;;\x07', ' \b\x1b[X', '\x1b[0m\x1b[A\x1b[3G\x1b[X']) {
    assert.equal(stripWrapPrefix(plain), plain);
  }
  assert.equal(wrapRowAnsi(null, 20, 'abc'), 'abc');
});

test('gridsEqual and computeAnsiPatch treat a rowWrapped-only difference as a change', () => {
  const base = { cols: 20, rows: 2, rowAnsi: ['a', 'b'], rowDigests: ['d1', 'd2'], rowWrapped: [false, false] };
  const flipped = { ...base, rowWrapped: [false, true] };
  assert.equal(gridsEqual(base, flipped), false);
  assert.equal(gridsEqual(base, { ...base, rowWrapped: [false, false] }), true);
  const { rowWrapped, ...legacy } = base;
  assert.equal(gridsEqual(legacy, flipped), true, 'a grid without rowWrapped keeps the legacy comparison');
  const patch = computeAnsiPatch(base, flipped);
  assert.deepEqual(patch.changedRows, [2]);
  assert.deepEqual(computeAnsiPatch(legacy, flipped).changedRows, []);
});

test('scrolled-out and row-1 paints strip the wrap prefix so row 1 is never corrupted', () => {
  const prefixed = '\x1b[A\x1b[20GX\x1b[0mtail';
  const stream = computeAnsiPatch(
    { cols: 20, rows: 3, baseRow: 0, rowAnsi: ['a', 'b', 'c'] },
    { cols: 20, rows: 3, baseRow: 5, rowAnsi: ['d', 'e', 'f'] },
    { scrolledOutRows: [prefixed, 'p', 'q', 'r', 's'], scrolledOutElidedCount: 0 },
  );
  assert.ok(stream.ansi.includes('\x1b[1;1H\x1b[0m\x1b[2Ktail\x1b[3;1H\n'), 'burst row streamed without its prefix');
  assert.ok(!stream.ansi.includes('\x1b[A'));
  const pre = computeAnsiPatch(
    { cols: 20, rows: 3, baseRow: 0, rowAnsi: [prefixed, 'b', 'c'] },
    { cols: 20, rows: 3, baseRow: 1, rowAnsi: ['b', 'c', 'z'] },
    { scrolledOutRows: ['\x1b[A\x1b[20GY\x1b[0mfinal'] },
  );
  assert.ok(pre.ansi.includes('\x1b[1;1H\x1b[0m\x1b[2Kfinal'), 'preScroll row 1 is stripped');
  assert.ok(!pre.ansi.includes('\x1b[A'));
  const keep = computeAnsiPatch(
    { cols: 20, rows: 3, baseRow: 0, rowAnsi: ['a', 'b', 'c'] },
    { cols: 20, rows: 3, baseRow: 2, rowAnsi: ['c', 'd', 'e'] },
    { scrolledOutRows: ['a2', '\x1b[A\x1b[20GZ\x1b[0mkept'] },
  );
  assert.ok(keep.ansi.includes('\x1b[2;1H\x1b[0m\x1b[2K\x1b[A\x1b[20GZ\x1b[0mkept'), 'preScroll i > 0 keeps the prefix');
});

test('mouseModeSequences returns the DECSET enables that put a fresh mirror into {tracking, encoding}', async () => {
  const { mouseModeSequences, MOUSE_TRACKING_VALUES, MOUSE_ENCODING_VALUES } = require('../lib/state-sync/surface-mouse');
  assert.strictEqual(mouseModeSequences({ tracking: 'any', encoding: 'sgr' }), '\x1b[?1003h\x1b[?1006h');
  assert.strictEqual(mouseModeSequences({ tracking: 'drag', encoding: 'x10' }), '\x1b[?1002h');
  assert.strictEqual(mouseModeSequences({ tracking: 'none', encoding: 'sgr' }), '');
  for (const bad of [null, undefined, 'sgr', 7, [], {}, { tracking: 'bogus', encoding: 'sgr' }, { tracking: 'ANY', encoding: 'sgr' }]) {
    assert.strictEqual(mouseModeSequences(bad), '', JSON.stringify(bad));
  }
  assert.strictEqual(mouseModeSequences({ tracking: 'any', encoding: 'bogus' }), '\x1b[?1003h', 'an unknown encoding folds to x10 (no enable)');
  for (const tracking of MOUSE_TRACKING_VALUES) {
    for (const encoding of MOUSE_ENCODING_VALUES) {
      const term = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
      try {
        await write(term, mouseModeSequences({ tracking, encoding }));
        assert.strictEqual(term.modes.mouseTrackingMode, tracking, `${tracking}/${encoding}`);
        // This xterm build implements no ?1005 / ?1015 encoder (they stay X10), so only the encodings it parses are checked.
        if (tracking !== 'none' && ['x10', 'sgr', 'sgr-pixels'].includes(encoding)) {
          const { mouseEncodingOfTerm } = require('../lib/state-sync/surface-mouse');
          assert.strictEqual(mouseEncodingOfTerm(term), encoding, `${tracking}/${encoding} encoding`);
        }
      } finally { term.dispose(); }
    }
  }
});
