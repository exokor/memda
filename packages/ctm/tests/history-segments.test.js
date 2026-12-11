'use strict';

// Unit + property
// coverage for the pure segment-map module (public/js/history-segments.js). No DOM, no
// server -- a plain node:test file, exactly like terminal-wheel.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const HistorySegments = require('../public/js/history-segments');
const {
  buildSegments, locate, seamAt, scrollbarModel,
  SEAM_TEXT, SEAM_STYLE, seamRow, CHIP_TEXT, CHIP_MS,
} = HistorySegments;

// ---- small seeded PRNG (mulberry32) -- no deps, deterministic across runs -------------
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- buildSegments ----------------------------------------------------------------

test('buildSegments: buffer-only session (no transcript, no archive, no appView)', () => {
  const { segments, total } = buildSegments({
    provider: 'shell', appOwnsWheel: false, transcriptRows: null, archiveBounds: null,
    bufferRows: 40, viewportRows: 24,
  });
  assert.deepEqual(segments.map((s) => s.kind), ['buffer']);
  assert.equal(segments[0].source, 'buffer');
  assert.equal(segments[0].rows, 40);
  assert.equal(total, 40);
});

test('buildSegments: transcriptRows null is absent, not zero', () => {
  const { segments } = buildSegments({ transcriptRows: null, archiveBounds: null, bufferRows: 5, viewportRows: 24 });
  assert.equal(segments.some((s) => s.kind === 'transcript'), false);
});

test('buildSegments: transcriptRows undefined is absent', () => {
  const { segments } = buildSegments({ archiveBounds: null, bufferRows: 5, viewportRows: 24 });
  assert.equal(segments.some((s) => s.kind === 'transcript'), false);
});

test('buildSegments: transcriptRows 0 is absent (unknown is absent, not zero; 0 is absent too)', () => {
  const { segments } = buildSegments({ transcriptRows: 0, archiveBounds: null, bufferRows: 5, viewportRows: 24 });
  assert.equal(segments.some((s) => s.kind === 'transcript'), false);
});

test('buildSegments: transcriptRows > 0 is present with that row count', () => {
  const { segments } = buildSegments({ transcriptRows: 120, archiveBounds: null, bufferRows: 5, viewportRows: 24 });
  const t = segments.find((s) => s.kind === 'transcript');
  assert.ok(t);
  assert.equal(t.rows, 120);
  assert.equal(t.source, 'transcript');
});

test('buildSegments: archiveBounds null is absent', () => {
  const { segments } = buildSegments({ archiveBounds: null, bufferRows: 5, viewportRows: 24 });
  assert.equal(segments.some((s) => s.kind === 'archive'), false);
});

test('buildSegments: archiveBounds lastRow < firstRow is absent', () => {
  const { segments } = buildSegments({ archiveBounds: { firstRow: 10, lastRow: 9 }, bufferRows: 5, viewportRows: 24 });
  assert.equal(segments.some((s) => s.kind === 'archive'), false);
});

test('buildSegments: archiveBounds firstRow === lastRow is a 1-row archive segment', () => {
  const { segments } = buildSegments({ archiveBounds: { firstRow: 10, lastRow: 10 }, bufferRows: 5, viewportRows: 24 });
  const a = segments.find((s) => s.kind === 'archive');
  assert.ok(a);
  assert.equal(a.rows, 1);
  assert.equal(a.firstAbsRow, 10);
});

test('buildSegments: archiveBounds with real span computes rows and firstAbsRow', () => {
  const { segments } = buildSegments({ archiveBounds: { firstRow: 100, lastRow: 349 }, bufferRows: 5, viewportRows: 24 });
  const a = segments.find((s) => s.kind === 'archive');
  assert.equal(a.rows, 250);
  assert.equal(a.firstAbsRow, 100);
  assert.equal(a.source, 'archive');
});

test('buildSegments: buffer is always present, even at 0 rows', () => {
  const { segments } = buildSegments({ archiveBounds: null, bufferRows: 0, viewportRows: 24 });
  const b = segments.find((s) => s.kind === 'buffer');
  assert.ok(b);
  assert.equal(b.rows, 0);
});

test('buildSegments: appView absent when appOwnsWheel is false', () => {
  const { segments } = buildSegments({ appOwnsWheel: false, bufferRows: 5, viewportRows: 24 });
  assert.equal(segments.some((s) => s.kind === 'appView'), false);
});

test('buildSegments: appView absent when appOwnsWheel is omitted', () => {
  const { segments } = buildSegments({ bufferRows: 5, viewportRows: 24 });
  assert.equal(segments.some((s) => s.kind === 'appView'), false);
});

test('buildSegments: appView present with viewportRows when appOwnsWheel is true', () => {
  const { segments } = buildSegments({ appOwnsWheel: true, bufferRows: 5, viewportRows: 24 });
  const a = segments.find((s) => s.kind === 'appView');
  assert.ok(a);
  assert.equal(a.rows, 24);
  assert.equal(a.source, 'app');
});

test('buildSegments: order is always transcript?, archive?, buffer, appView?', () => {
  const { segments } = buildSegments({
    appOwnsWheel: true, transcriptRows: 10, archiveBounds: { firstRow: 0, lastRow: 9 },
    bufferRows: 20, viewportRows: 24,
  });
  assert.deepEqual(segments.map((s) => s.kind), ['transcript', 'archive', 'buffer', 'appView']);
});

test('buildSegments: order with only archive + buffer (no transcript, no appView)', () => {
  const { segments } = buildSegments({ archiveBounds: { firstRow: 0, lastRow: 9 }, bufferRows: 20, viewportRows: 24 });
  assert.deepEqual(segments.map((s) => s.kind), ['archive', 'buffer']);
});

test('buildSegments: total is the sum of every present segment\'s rows', () => {
  const { total } = buildSegments({
    appOwnsWheel: true, transcriptRows: 10, archiveBounds: { firstRow: 0, lastRow: 9 },
    bufferRows: 20, viewportRows: 24,
  });
  assert.equal(total, 10 + 10 + 20 + 24);
});

// ---- locate -------------------------------------------------------------------------

test('locate: total 0 returns index -1, kind null, offset 0', () => {
  const { segments } = buildSegments({ bufferRows: 0, viewportRows: 24 });
  assert.deepEqual(locate(segments, 0), { index: -1, kind: null, offset: 0 });
  assert.deepEqual(locate(segments, 5), { index: -1, kind: null, offset: 0 });
});

test('locate: row inside a single buffer segment', () => {
  const { segments } = buildSegments({ bufferRows: 40, viewportRows: 24 });
  assert.deepEqual(locate(segments, 0), { index: 0, kind: 'buffer', offset: 0 });
  assert.deepEqual(locate(segments, 39), { index: 0, kind: 'buffer', offset: 39 });
});

test('locate: row is clamped into [0, total-1] for negative input', () => {
  const { segments } = buildSegments({ bufferRows: 10, viewportRows: 24 });
  assert.deepEqual(locate(segments, -5), { index: 0, kind: 'buffer', offset: 0 });
});

test('locate: row is clamped into [0, total-1] for over-range input', () => {
  const { segments } = buildSegments({ bufferRows: 10, viewportRows: 24 });
  assert.deepEqual(locate(segments, 999), { index: 0, kind: 'buffer', offset: 9 });
});

test('locate: crosses from transcript into archive into buffer', () => {
  const { segments } = buildSegments({
    transcriptRows: 5, archiveBounds: { firstRow: 0, lastRow: 9 }, bufferRows: 3, viewportRows: 24,
  });
  assert.deepEqual(locate(segments, 0), { index: 0, kind: 'transcript', offset: 0 });
  assert.deepEqual(locate(segments, 4), { index: 0, kind: 'transcript', offset: 4 });
  assert.deepEqual(locate(segments, 5), { index: 1, kind: 'archive', offset: 0 });
  assert.deepEqual(locate(segments, 14), { index: 1, kind: 'archive', offset: 9 });
  assert.deepEqual(locate(segments, 15), { index: 2, kind: 'buffer', offset: 0 });
  assert.deepEqual(locate(segments, 17), { index: 2, kind: 'buffer', offset: 2 });
});

test('locate: skips a 0-row buffer segment straight into appView', () => {
  const { segments } = buildSegments({ appOwnsWheel: true, bufferRows: 0, viewportRows: 10 });
  assert.deepEqual(locate(segments, 0), { index: 1, kind: 'appView', offset: 0 });
  assert.deepEqual(locate(segments, 9), { index: 1, kind: 'appView', offset: 9 });
});

test('locate: non-finite row treated as 0', () => {
  const { segments } = buildSegments({ bufferRows: 5, viewportRows: 24 });
  assert.deepEqual(locate(segments, NaN), { index: 0, kind: 'buffer', offset: 0 });
});

// ---- seamAt -------------------------------------------------------------------------

test('seamAt: null on row 0 (first segment start is not a seam)', () => {
  const { segments } = buildSegments({
    transcriptRows: 5, archiveBounds: { firstRow: 0, lastRow: 9 }, bufferRows: 3, viewportRows: 24,
  });
  assert.equal(seamAt(segments, 0), null);
});

test('seamAt: fires at the transcript->archive boundary', () => {
  const { segments } = buildSegments({
    transcriptRows: 5, archiveBounds: { firstRow: 0, lastRow: 9 }, bufferRows: 3, viewportRows: 24,
  });
  assert.deepEqual(seamAt(segments, 5), { from: 'transcript', to: 'archive' });
});

test('seamAt: fires at the archive->buffer boundary', () => {
  const { segments } = buildSegments({
    transcriptRows: 5, archiveBounds: { firstRow: 0, lastRow: 9 }, bufferRows: 3, viewportRows: 24,
  });
  assert.deepEqual(seamAt(segments, 15), { from: 'archive', to: 'buffer' });
});

test('seamAt: fires at the buffer->appView boundary even when buffer is 0 rows', () => {
  const { segments } = buildSegments({ appOwnsWheel: true, bufferRows: 0, viewportRows: 10 });
  assert.deepEqual(seamAt(segments, 0), { from: 'buffer', to: 'appView' });
});

test('seamAt: null mid-segment', () => {
  const { segments } = buildSegments({
    transcriptRows: 5, archiveBounds: { firstRow: 0, lastRow: 9 }, bufferRows: 3, viewportRows: 24,
  });
  assert.equal(seamAt(segments, 1), null);
  assert.equal(seamAt(segments, 6), null);
  assert.equal(seamAt(segments, 16), null);
});

test('seamAt: null for non-finite row', () => {
  const { segments } = buildSegments({ bufferRows: 5, viewportRows: 24 });
  assert.equal(seamAt(segments, NaN), null);
});

test('seamAt: null on a single-segment map (no i>0 boundary exists)', () => {
  const { segments } = buildSegments({ bufferRows: 5, viewportRows: 24 });
  assert.equal(seamAt(segments, 0), null);
});

// ---- scrollbarModel -------------------------------------------------------------------

test('scrollbarModel: total 0 returns {0,1,0}', () => {
  assert.deepEqual(scrollbarModel([], 0, 24, 0), { thumbStart: 0, thumbSize: 1, extent: 0 });
});

test('scrollbarModel: thumbSize is viewportRows/total when above the floor', () => {
  const m = scrollbarModel([], 1000, 100, 0);
  assert.equal(m.thumbSize, 0.1);
  assert.equal(m.extent, 1000);
});

test('scrollbarModel: thumbSize floors at 0.02 for a huge history', () => {
  const m = scrollbarModel([], 1000000, 10, 0);
  assert.equal(m.thumbSize, 0.02);
});

test('scrollbarModel: thumbSize caps at 1 when the viewport covers the whole history', () => {
  const m = scrollbarModel([], 10, 100, 0);
  assert.equal(m.thumbSize, 1);
});

test('scrollbarModel: thumbStart is 0 at row 0', () => {
  const m = scrollbarModel([], 1000, 100, 0);
  assert.equal(m.thumbStart, 0);
});

test('scrollbarModel: thumbStart + thumbSize never exceeds 1 at the bottom row', () => {
  const m = scrollbarModel([], 1000, 100, 999);
  assert.ok(m.thumbStart + m.thumbSize <= 1 + 1e-9);
});

test('scrollbarModel: values stay within [0,1] for every field', () => {
  const m = scrollbarModel([], 500, 50, 250);
  assert.ok(m.thumbStart >= 0 && m.thumbStart <= 1);
  assert.ok(m.thumbSize >= 0 && m.thumbSize <= 1);
});

// ---- frozen constants -----------------------------------------------------------------

test('SEAM_TEXT/CHIP_TEXT are frozen and carry the exact copy', () => {
  assert.ok(Object.isFrozen(SEAM_TEXT));
  assert.ok(Object.isFrozen(CHIP_TEXT));
  assert.equal(SEAM_TEXT.transcript, '──── older history · re-drawn from transcript, not the original screen ────');
  assert.equal(SEAM_TEXT.archive, '──── older history · from file ────');
  assert.equal(SEAM_TEXT.gap(12, 'compose'), '──── 12 rows removed (compose) ────');
  assert.equal(CHIP_TEXT.transcript, 'Re-drawn from transcript');
  assert.equal(CHIP_TEXT.archive, 'From file');
  assert.equal(CHIP_TEXT.live, 'Back to live');
});

// The continuous reader's own seam wording.
// The sticky 'live updated ↓' chip text is deleted with the frozen-copy frame watcher.
test('SEAM_TEXT carries the three join states (transcriptLive / transcriptLiveBehind are gone); CHIP_TEXT has no liveUpdated entry', () => {
  assert.equal(SEAM_TEXT.joinProven, '──── older history · re-drawn from transcript · terminal rows below ────');
  assert.equal(SEAM_TEXT.joinOverlap(5, 0), '──── older history · re-drawn from transcript · the next 5 rows repeat rows above ────');
  assert.equal(SEAM_TEXT.joinOverlap(0, 3), '──── older history · re-drawn from transcript · 3 terminal rows above the join are not in the transcript ────');
  assert.equal(SEAM_TEXT.joinOverlap(2, 1), '──── older history · re-drawn from transcript · the next 2 rows repeat rows above · 1 terminal rows above the join are not in the transcript ────');
  assert.equal(SEAM_TEXT.gapBreak('cols'), '──── width changed · rows may be missing or repeat ────');
  assert.equal(SEAM_TEXT.gapBreak('nothing'), '──── screen replaced · rows may be missing or repeat ────');
  assert.equal(SEAM_TEXT.gapBreak('holds'), '──── join not proven · rows may be missing or repeat ────');
  assert.equal(SEAM_TEXT.gapBreak('leave'), '──── left the screen · rows may be missing or repeat ────');
  assert.equal(SEAM_TEXT.gapBreak('close'), '──── session host closed · rows may be missing or repeat ────');
  assert.equal(SEAM_TEXT.gapBreak('restart'), '──── session host restarted · rows may be missing or repeat ────');
  assert.equal(SEAM_TEXT.gapBreak('other'), '──── other · rows may be missing or repeat ────', 'an unknown reason is shown as it is');
  assert.equal(SEAM_TEXT.joinUnproven, '──── older history · re-drawn from transcript · join not proven · rows may repeat ────');
  assert.equal(SEAM_TEXT.transcriptLive, undefined);
  assert.equal(SEAM_TEXT.transcriptLiveBehind, undefined);
  assert.equal(CHIP_TEXT.liveUpdated, undefined);
  // The archive/appView-facing wording (SEAM_TEXT.transcript) is UNCHANGED by this change.
  assert.equal(SEAM_TEXT.transcript, '──── older history · re-drawn from transcript, not the original screen ────');
});

// The seam separator moved off `\x1b[2m` (dim, barely visible) onto one shared, frozen,
// full-pane-width helper.
test('seamRow: full pane width, steel blue (38;5;110), not dim, centred with a ─ rule', () => {
  assert.ok(Object.isFrozen(SEAM_STYLE));
  assert.equal(SEAM_STYLE.open, '\x1b[38;5;110m');
  const row = seamRow(SEAM_TEXT.archive, 40);
  assert.ok(row.startsWith(SEAM_STYLE.open));
  assert.ok(row.endsWith(SEAM_STYLE.reset));
  assert.ok(!row.startsWith('\x1b[2m'), 'not dim');
  const inner = row.slice(SEAM_STYLE.open.length, -SEAM_STYLE.reset.length);
  assert.equal(inner.length, 40, 'padded to the exact column count');
  assert.ok(inner.includes(SEAM_TEXT.archive), 'wording unchanged');
  assert.ok(inner.startsWith('─') && inner.endsWith('─'), 'centred inside a ─ rule');
});

test('seamRow: falls back to the bare coloured label when cols is unknown/non-positive', () => {
  for (const cols of [undefined, null, 0, -5, NaN]) {
    const row = seamRow(SEAM_TEXT.transcript, cols);
    assert.equal(row, SEAM_STYLE.open + SEAM_TEXT.transcript + SEAM_STYLE.reset);
  }
});

test('seamRow: a label too long for cols still renders the bare coloured label (never truncated)', () => {
  const row = seamRow(SEAM_TEXT.transcript, 10);
  assert.equal(row, SEAM_STYLE.open + SEAM_TEXT.transcript + SEAM_STYLE.reset);
});

test('CHIP_MS matches the spec', () => {
  assert.equal(CHIP_MS, 1500);
});

// appTopReached/APP_TOP_BATCHES/APP_TOP_MIN_MS were the app-top hand-off truth table;
// Superseded, and createWheelAckObserver's whole apparatus is
// deleted with it (not flag-gated) -- there is no ack ring left to answer "did the app
// just stop repainting" with, since the reader now opens on the FIRST wheel-up tick instead
// of waiting for one.

// ---- module surface ---------------------------------------------------------------------

test('module exports both CommonJS and globalThis.HistorySegments', () => {
  assert.equal(typeof globalThis.HistorySegments, 'undefined'); // this test file requires it directly, never sets the global
  assert.equal(typeof HistorySegments.buildSegments, 'function');
  assert.ok(Object.isFrozen(HistorySegments));
});

// ---- property test: 1,000 seeded-random cases ------------------------------------------

test('property: 1,000 random segment maps hold locate/seamAt/scrollbarModel invariants', () => {
  const rand = mulberry32(0xC7A5D0);
  for (let i = 0; i < 1000; i += 1) {
    const hasTranscript = rand() < 0.4;
    const hasArchive = rand() < 0.6;
    const appOwnsWheel = rand() < 0.3;
    const transcriptRows = hasTranscript ? 1 + Math.floor(rand() * 200) : (rand() < 0.5 ? null : 0);
    const archiveSpan = hasArchive ? 1 + Math.floor(rand() * 300) : 0;
    const archiveBounds = hasArchive ? { firstRow: 1000, lastRow: 1000 + archiveSpan - 1 } : null;
    const bufferRows = Math.floor(rand() * 100); // may be 0
    const viewportRows = 1 + Math.floor(rand() * 60);

    const { segments, total } = buildSegments({
      provider: 'claude', appOwnsWheel, transcriptRows, archiveBounds, bufferRows, viewportRows,
    });

    // locate is total: every row in [0,total) resolves to a real segment with an offset
    // inside that segment's own row count (sampled, not exhaustive, to stay fast).
    const sampleCount = Math.min(total > 0 ? total : 1, 12);
    for (let s = 0; s < sampleCount; s += 1) {
      const row = total > 0 ? Math.floor(rand() * total) : Math.floor(rand() * 50) - 25;
      const loc = locate(segments, row);
      if (total <= 0) {
        assert.deepEqual(loc, { index: -1, kind: null, offset: 0 });
      } else {
        assert.ok(loc.index >= 0 && loc.index < segments.length);
        assert.equal(loc.kind, segments[loc.index].kind);
        assert.ok(loc.offset >= 0 && loc.offset < segments[loc.index].rows);
      }
    }

    // seamAt is non-null exactly at segment starts (i>0) whose segment has rows > 0.
    let cum = 0;
    for (let idx = 0; idx < segments.length; idx += 1) {
      const seg = segments[idx];
      if (seg.rows > 0 && idx > 0) {
        assert.deepEqual(seamAt(segments, cum), { from: segments[idx - 1].kind, to: seg.kind });
      }
      cum += seg.rows;
    }
    // A row strictly inside a segment (not its start) is never a seam.
    for (const seg of segments) {
      if (seg.rows > 1) {
        const idx = segments.indexOf(seg);
        let base = 0;
        for (let j = 0; j < idx; j += 1) base += segments[j].rows;
        assert.equal(seamAt(segments, base + 1), null);
      }
    }

    // scrollbarModel: values in [0,1], thumbStart non-decreasing in row.
    let prevStart = -1;
    for (let s = 0; s < 8; s += 1) {
      const row = total > 0 ? Math.floor((s / 7) * (total - 1)) : 0;
      const model = scrollbarModel(segments, total, viewportRows, row);
      assert.ok(model.thumbStart >= 0 && model.thumbStart <= 1);
      assert.ok(model.thumbSize >= 0 && model.thumbSize <= 1);
      assert.ok(model.thumbStart + model.thumbSize <= 1 + 1e-9);
      assert.ok(model.thumbStart >= prevStart - 1e-9);
      prevStart = model.thumbStart;
    }
  }
});

test('buildSegments: painted rows are a segment of their own between the transcript and the live screen; none when zero', () => {
  const { buildSegments, locate } = require('../public/js/history-segments');
  const built = buildSegments({ provider: null, appOwnsWheel: false, transcriptRows: 11, archiveBounds: null, paintedRows: 30, bufferRows: 22, viewportRows: 24 });
  assert.deepEqual(built.segments.map((s) => [s.kind, s.rows]), [['transcript', 11], ['painted', 30], ['buffer', 22]]);
  assert.equal(built.total, 63);
  assert.deepEqual(locate(built.segments, 11), { index: 1, kind: 'painted', offset: 0 });
  assert.deepEqual(locate(built.segments, 41), { index: 2, kind: 'buffer', offset: 0 });
  assert.deepEqual(buildSegments({ transcriptRows: 11, bufferRows: 22, viewportRows: 24 }).segments.map((s) => s.kind), ['transcript', 'buffer']);
});
