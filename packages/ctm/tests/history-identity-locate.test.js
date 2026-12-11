'use strict';

// locateSeamByContent.
//
// On the live PTY path the seed+trims identity anchor
// (session._archiveRow0) is only a SEARCH ESTIMATE: lib/state-sync/frame-emitter.js elides
// scrolled-out rows past scrollOutMax into a single "N rows elided" marker row, and a
// trimmed marker advances the counted identity by 1 instead of by N. So the true seam must be
// LOCATED by matching the live buffer's own content against the archive's -- these tests pin
// that matching, independent of any DOM/xterm instance (a minimal fake buffer is enough).

const test = require('node:test');
const assert = require('node:assert');

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

const HI = require('../public/js/terminal/history-identity.js');
const CellCodec = require('../public/js/state-sync-cell-codec.js');
const { serializeRow } = require('../lib/state-sync/row-serializer');

function fakeTerm(lines) {
  return {
    buffer: {
      normal: {
        getLine: (i) => (i >= 0 && i < lines.length ? { translateToString: () => lines[i] } : undefined),
      },
    },
  };
}

function fakeController({ lines, session, rows }) {
  const term = fakeTerm(lines);
  return { getLive: () => ({ term, session }), _rows: rows };
}

function seamCell(char) {
  return {
    getChars: () => char,
    getWidth: () => 1,
    getFgColorMode: () => 0,
    getBgColorMode: () => 0,
    isBold: () => false, isDim: () => false, isItalic: () => false,
    isUnderline: () => false, isBlink: () => false, isInverse: () => false,
    isInvisible: () => false, isStrikethrough: () => false,
  };
}

async function seamProofFixture() {
  const values = ['A', 'B', 'C'];
  const digests = await Promise.all(values.map(async (value) => {
    const bytes = CellCodec.encodeCanonicalRow([CellCodec.canonicalCellFromXterm(seamCell(value))]);
    const digest = new Uint8Array(await crypto.webcrypto.subtle.digest('SHA-256', bytes));
    return Buffer.from(digest).toString('hex');
  }));
  const normal = {
    type: 'normal', baseY: 3,
    getLine: (index) => (index >= 0 && index < values.length ? { getCell: () => seamCell(values[index]) } : null),
  };
  const term = { cols: 1, rows: 1, buffer: { normal, active: normal } };
  const proof = {
    row0: 42, cols: 1, rows: 1, normalBufferLength: 4, algorithm: 'sha256-cell-v1', digests,
    archiveAnsiDigest: crypto.createHash('sha256').update(serializeRow({ getCell: () => seamCell('A') }, 1)).digest('hex'),
  };
  const session = { _archiveRow0: 82 };
  return { controller: { _generation: 1, bounds: { firstRow: 0, lastRow: 42 }, getLive: () => ({ term, session }) }, proof, values };
}

test('verifySeamProof accepts only a matching normal buffer and persisted archive overlap', async () => {
  const { controller, proof } = await seamProofFixture();
  const row = serializeRow({ getCell: () => seamCell('A') }, 1);
  const originalCodec = globalThis.StateSyncCellCodec;
  globalThis.StateSyncCellCodec = CellCodec;
  try {
    const located = await HI.verifySeamProof(controller, proof, new Map([[42, { r: 42, c: 1, a: row }]]));
    assert.deepEqual(located, { exactRow0: 42, matchedAt: 42, offsetFromEstimate: -40, proofAnchored: true });
  } finally {
    if (originalCodec === undefined) delete globalThis.StateSyncCellCodec;
    else globalThis.StateSyncCellCodec = originalCodec;
  }
});

test('verifySeamProof rejects invalid proof metadata and a stale buffer during async hashing', async () => {
  const { controller, proof, values } = await seamProofFixture();
  const row = serializeRow({ getCell: () => seamCell('A') }, 1);
  assert.equal(await HI.verifySeamProof(controller, { ...proof, digests: proof.digests.slice(0, 2) }, new Map([[42, { r: 42, c: 1, a: row }]])), null);

  const originalCodec = globalThis.StateSyncCellCodec;
  let release;
  globalThis.StateSyncCellCodec = {
    ...CellCodec,
    digestCanonicalRows: (cells) => new Promise((resolve) => { release = () => CellCodec.digestCanonicalRows(cells).then(resolve); }),
  };
  try {
    const pending = HI.verifySeamProof(controller, proof, new Map([[42, { r: 42, c: 1, a: row }]]));
    values[0] = 'X';
    release();
    assert.equal(await pending, null);
  } finally {
    if (originalCodec === undefined) delete globalThis.StateSyncCellCodec;
    else globalThis.StateSyncCellCodec = originalCodec;
  }
});

test('verifySeamProof rejects equal content at a different normal-buffer depth', async () => {
  const { controller, proof } = await seamProofFixture();
  const row = serializeRow({ getCell: () => seamCell('A') }, 1);
  proof.normalBufferLength += 1;
  assert.equal(await HI.verifySeamProof(controller, proof, new Map([[42, { r: 42, c: 1, a: row }]])), null);
});

test('verifySeamProof rejects a viewport-height change while hashing unchanged rows', async () => {
  const { controller, proof } = await seamProofFixture();
  const row = serializeRow({ getCell: () => seamCell('A') }, 1);
  const originalCodec = globalThis.StateSyncCellCodec;
  let release;
  globalThis.StateSyncCellCodec = {
    ...CellCodec,
    digestCanonicalRows: (cells) => new Promise(resolve => { release = () => CellCodec.digestCanonicalRows(cells).then(resolve); }),
  };
  try {
    const pending = HI.verifySeamProof(controller, proof, new Map([[42, { r: 42, c: 1, a: row }]]));
    assert.equal(typeof release, 'function');
    controller.getLive().term.rows += 1;
    release();
    assert.equal(await pending, null);
  } finally {
    if (originalCodec === undefined) delete globalThis.StateSyncCellCodec;
    else globalThis.StateSyncCellCodec = originalCodec;
  }
});

// The elision marker's exact text is StateSyncClient.SCROLL_ELISION_MARKER, reused (never
// duplicated) -- state-sync-client.js's own scrollElisionRowText() shows the shape: "<N> rows
// elided (full transcript in Conversation) ...".
function markerLine(n) {
  return `... ${n} rows elided (full transcript in Conversation) ...`;
}

test('locateSeamByContent (a): exact match at the estimate -> offset 0', () => {
  const rows = new Map([
    [1001, { r: 1001, a: 'line A' }],
    [1002, { r: 1002, a: 'line B' }],
    [1003, { r: 1003, a: 'line C' }],
  ]);
  const controller = fakeController({
    lines: ['line A', 'line B', 'line C'],
    session: { _archiveRow0: 1001 },
    rows,
  });
  const located = HI.locateSeamByContent(controller, rows);
  assert.ok(located, 'a unique 3-line match must locate');
  assert.strictEqual(located.exactRow0, 1001);
  assert.strictEqual(located.matchedAt, 1001);
  assert.strictEqual(located.offsetFromEstimate, 0, 'estimate and content agree exactly');
});

test('locateSeamByContent (b): estimate too low by 1,220 -- match found in the next-newer page', () => {
  // The estimate (session._archiveRow0) claims 502, but elision means the real row is 1722.
  // The rows passed in represent BOTH
  // the estimate-centered page AND the retried next-newer page merged together, exactly as
  // prefetchNewestPage's _locateAndCache does before calling this a second time.
  const rows = new Map([
    [1722, { r: 1722, a: 'line X' }],
    [1723, { r: 1723, a: 'line Y' }],
    [1724, { r: 1724, a: 'line Z' }],
  ]);
  const controller = fakeController({
    lines: ['line X', 'line Y', 'line Z'],
    session: { _archiveRow0: 502 },
    rows,
  });
  const located = HI.locateSeamByContent(controller, rows);
  assert.ok(located);
  assert.strictEqual(located.exactRow0, 1722);
  assert.strictEqual(located.matchedAt, 1722);
  assert.strictEqual(located.offsetFromEstimate, 1722 - 502);
});

test('locateSeamByContent (c): buffer line 0 is a marker for N=137 rows, followed by a real row -> exactRow0 = matchedRow - 137', () => {
  const rows = new Map([
    [2000, { r: 2000, a: 'first real line' }],
    [2001, { r: 2001, a: 'second real line' }],
    [2002, { r: 2002, a: 'third real line' }],
  ]);
  const controller = fakeController({
    lines: [markerLine(137), 'first real line', 'second real line', 'third real line'],
    session: { _archiveRow0: 1863 },
    rows,
  });
  const located = HI.locateSeamByContent(controller, rows);
  assert.ok(located, 'the leading marker must be skipped, not treated as unmatched content');
  assert.strictEqual(located.matchedAt, 2000);
  assert.strictEqual(located.exactRow0, 2000 - 137, 'exactRow0 subtracts the marker\'s own row count');
});

test('locateSeamByContent (d): three identical blank lines -- the 3-line context still disambiguates a real case', () => {
  // Two candidate anchors both start with a blank line, but their SECOND and THIRD lines
  // differ -- a 1-line match would be ambiguous; the 3-line window is not.
  const rows = new Map([
    [10, { r: 10, a: '' }],
    [11, { r: 11, a: 'decoy second line' }],
    [12, { r: 12, a: 'decoy third line' }],
    [50, { r: 50, a: '' }],
    [51, { r: 51, a: 'real second line' }],
    [52, { r: 52, a: 'real third line' }],
  ]);
  const controller = fakeController({
    lines: ['', 'real second line', 'real third line'],
    session: { _archiveRow0: 50 },
    rows,
  });
  const located = HI.locateSeamByContent(controller, rows);
  assert.ok(located, '3-line context disambiguates two candidates that share only their first line');
  assert.strictEqual(located.matchedAt, 50);
  assert.strictEqual(located.exactRow0, 50);
});

test('locateSeamByContent (d2): a genuinely ambiguous 3-line window returns null, never a guess', () => {
  const rows = new Map([
    [10, { r: 10, a: '' }],
    [11, { r: 11, a: '' }],
    [12, { r: 12, a: '' }],
    [50, { r: 50, a: '' }],
    [51, { r: 51, a: '' }],
    [52, { r: 52, a: '' }],
  ]);
  const controller = fakeController({
    lines: ['', '', ''],
    session: { _archiveRow0: 50 },
    rows,
  });
  assert.strictEqual(HI.locateSeamByContent(controller, rows), null, 'two indistinguishable 3-line windows must refuse, not pick one arbitrarily');
});

test('locateSeamByContent (e): no match within the fetched rows returns null', () => {
  const rows = new Map([
    [1001, { r: 1001, a: 'line A' }],
    [1002, { r: 1002, a: 'line B' }],
    [1003, { r: 1003, a: 'line C' }],
  ]);
  const controller = fakeController({
    lines: ['totally unrelated content', 'more unrelated content', 'still unrelated'],
    session: { _archiveRow0: 1001 },
    rows,
  });
  assert.strictEqual(HI.locateSeamByContent(controller, rows), null);
});

test('locateSeamByContent: an unusable live buffer (no getLine) returns null rather than throwing', () => {
  const controller = { getLive: () => ({ term: {}, session: { _archiveRow0: 1 } }) };
  assert.strictEqual(HI.locateSeamByContent(controller, new Map()), null);
});

test('locateSeamByContent: archive row text is ANSI-stripped before comparison (matches xterm\'s plain translateToString)', () => {
  const rows = new Map([
    [5, { r: 5, a: '[1mbold line[0m' }],
    [6, { r: 6, a: 'plain line two' }],
    [7, { r: 7, a: 'plain line three' }],
  ]);
  const controller = fakeController({
    lines: ['bold line', 'plain line two', 'plain line three'],
    session: { _archiveRow0: 5 },
    rows,
  });
  const located = HI.locateSeamByContent(controller, rows);
  assert.ok(located, 'ANSI-coded archive text must still match the plain buffer text');
  assert.strictEqual(located.exactRow0, 5);
});

test('locateSeamByContent: accepts an array of {r,a} rows, not only a Map', () => {
  const rowsArray = [
    { r: 1001, a: 'line A' },
    { r: 1002, a: 'line B' },
    { r: 1003, a: 'line C' },
  ];
  const controller = fakeController({
    lines: ['line A', 'line B', 'line C'],
    session: { _archiveRow0: 1001 },
    rows: rowsArray,
  });
  const located = HI.locateSeamByContent(controller, rowsArray);
  assert.ok(located);
  assert.strictEqual(located.exactRow0, 1001);
});

test('invalidateSeamExact: clears a mounted controller\'s cached exact seam', () => {
  const TV = require('../public/js/terminal-history-viewport.js');
  const sessionId = 'seam-invalidate-test-session';
  const controller = { _seamExactRow0: 1234 };
  // Reach into the module's private controller map the same way TerminalHistoryViewport.get()
  // would resolve it -- there is no public "register a controller" API for a bare unit test,
  // so this drives the real create()/get() pair when it is DOM-free (the pure Node build has
  // no document, so create() no-ops); fall back to a direct stub otherwise.
  if (typeof TV.create === 'function' && typeof TV.get === 'function') {
    const created = TV.create(sessionId, { getLive: () => ({}) });
    if (created) {
      created._seamExactRow0 = 1234;
      HI.invalidateSeamExact(sessionId);
      assert.strictEqual(created._seamExactRow0, null);
      return;
    }
  }
  // DOM-free environment: create() returned nothing mountable -- nothing to assert beyond
  // "does not throw" (invalidateSeamExact is explicitly best-effort for an unmounted session).
  assert.strictEqual(HI.invalidateSeamExact(sessionId), false);
  void controller;
});

// A COLD seed whose base started carrying the mirror scrollback: a COLD seed's buffer row 0 is the mirror's
// own row 0, and the archive holds at most the one row it captured at the last trim boundary --
// an overlap of 0 or 1 rows, never the 3 the content scan demands. The worker's anchor
// (session._archiveRow0) is exact for a fresh seed (no trims have happened yet), so when the
// archive's raw lastRow proves the overlap is smaller than the scan window, the locator anchors
// at the ARCHIVE TAIL instead: it verifies whatever overlap rows exist (content proof) and
// accepts the estimate only when the archive ends exactly at the anchor (adjacent) or the
// overlapping rows match byte for byte. A hole (archive ends before the anchor - 1) is still
// refused -- never guessed.
test('locateSeamByContent (f): a one-row overlap at the archive tail that matches buffer row 0 locates at the estimate', () => {
  const rows = new Map([
    [2146, { r: 2146, a: 'DEVROW_2146' }],
    [2147, { r: 2147, a: 'DEVROW_2147' }],
  ]);
  const controller = fakeController({
    lines: ['DEVROW_2147', 'DEVROW_2148', 'DEVROW_2149'],
    session: { _archiveRow0: 2147 },
    rows,
  });
  controller.bounds = { firstRow: 0, lastRow: 2147 };
  const located = HI.locateSeamByContent(controller, rows);
  assert.ok(located, 'a verified tail overlap must locate');
  assert.strictEqual(located.exactRow0, 2147);
  assert.strictEqual(located.offsetFromEstimate, 0);
});

test('locateSeamByContent (g): an archive that ends exactly one row above the anchor (no overlap) locates at the estimate', () => {
  const rows = new Map([[2146, { r: 2146, a: 'DEVROW_2146' }]]);
  const controller = fakeController({
    lines: ['DEVROW_2147', 'DEVROW_2148', 'DEVROW_2149'],
    session: { _archiveRow0: 2147 },
    rows,
  });
  controller.bounds = { firstRow: 0, lastRow: 2146 };
  const located = HI.locateSeamByContent(controller, rows);
  assert.ok(located, 'an adjacent archive tail is exact by construction');
  assert.strictEqual(located.exactRow0, 2147);
});

test('locateSeamByContent (h): a hole between the archive tail and the anchor is refused', () => {
  const rows = new Map([[2140, { r: 2140, a: 'DEVROW_2140' }]]);
  const controller = fakeController({
    lines: ['DEVROW_2147', 'DEVROW_2148', 'DEVROW_2149'],
    session: { _archiveRow0: 2147 },
    rows,
  });
  controller.bounds = { firstRow: 0, lastRow: 2140 };
  assert.strictEqual(HI.locateSeamByContent(controller, rows), null);
});

test('locateSeamByContent (i): a one-row overlap whose text does NOT match buffer row 0 is refused', () => {
  const rows = new Map([[2147, { r: 2147, a: 'SOMETHING_ELSE' }]]);
  const controller = fakeController({
    lines: ['DEVROW_2147', 'DEVROW_2148', 'DEVROW_2149'],
    session: { _archiveRow0: 2147 },
    rows,
  });
  controller.bounds = { firstRow: 0, lastRow: 2147 };
  assert.strictEqual(HI.locateSeamByContent(controller, rows), null);
});


test('prefetchNewestPage: an overestimated anchor loads the adjacent older page and locates content exactly', async () => {
  const prior = global.TerminalHistoryViewport;
  const calls = [];
  global.TerminalHistoryViewport = {
    computeSeam: () => ({ firstRow: 0, topEndRow: 1999, totalRows: 2000 }),
    pageIndexFor: (row) => Math.floor(row / 500),
  };
  try {
    const pages = new Map();
    const controller = {
      active: false, _entering: false, source: 'archive', cfg: { pageRows: 500 },
      bounds: { firstRow: 0, lastRow: 1999 }, pages,
      getLive: () => ({ term: fakeTerm(['older A', 'older B', 'older C']), session: { _archiveRow0: 1800 } }),
      refreshBounds: async () => {},
      loadPage: async (idx) => {
        calls.push(idx);
        const rows = new Map(idx === 2 ? [[1200, { r: 1200, a: 'older A' }], [1201, { r: 1201, a: 'older B' }], [1202, { r: 1202, a: 'older C' }]] : []);
        pages.set(idx, { rows }); return pages.get(idx);
      },
    };
    HI.prefetchNewestPage(controller, true);
    for (let i = 0; i < 8 && !Number.isFinite(controller._seamExactRow0); i += 1) await new Promise((r) => setImmediate(r));
    assert.strictEqual(controller._seamExactRow0, 1200);
    assert.deepStrictEqual(calls.slice(0, 3), [3, 4, 2]);
    assert.ok(calls.length <= 4, 'only the bounded estimate/newer/older search plus target warm may load');
  } finally { global.TerminalHistoryViewport = prior; }
});

test('prefetchNewestPage: a nonmatching far proof page falls back to the estimate-centered content seam', async () => {
  const prior = global.TerminalHistoryViewport;
  global.TerminalHistoryViewport = { computeSeam: () => ({ firstRow: 0, topEndRow: 4999, totalRows: 5000 }), pageIndexFor: (row) => Math.floor(row / 500) };
  const session = { _archiveRow0: 1000 };
  const lines = ['LIVE_1000', 'LIVE_1001', 'LIVE_1002'];
  const term = { buffer: { normal: { getLine: (i) => (i < lines.length ? { translateToString: () => lines[i] } : undefined) } } };
  const pages = new Map(); const loaded = [];
  const controller = {
    active: false, v2: null, _entering: false, source: 'archive', _generation: 1,
    getLive: () => ({ session, term }), bounds: null, cfg: { pageRows: 500 }, pages,
    seamProof: { row0: 4000, cols: 80, algorithm: 'sha256-cell-v1', digests: ['0'.repeat(64), '0'.repeat(64), '0'.repeat(64)], archiveAnsiDigest: '0'.repeat(64) },
    refreshBounds: () => { controller.bounds = { firstRow: 0, lastRow: 4999 }; return Promise.resolve(); },
    loadPage: (idx) => { loaded.push(idx); const rows = new Map(); if (idx === 2) for (let i = 1000; i < 1003; i++) rows.set(i, { r: i, a: `LIVE_${i}` }); pages.set(idx, { rows, gaps: [], complete: true }); return Promise.resolve(pages.get(idx)); },
  };
  try {
    HI.prefetchNewestPage(controller, true);
    await controller._prefetchPromise;
    assert.ok(loaded.includes(8), 'bounded proof probe loads the mirror page first');
    assert.ok(loaded.includes(1) || loaded.includes(2), 'proof rejection restores estimate-centered search');
    assert.equal(controller._seamExactRow0, 1000);
  } finally { global.TerminalHistoryViewport = prior; }
});

// history-identity.js keeps a two-entry
// `REFUSAL_REASON_FALLBACK` for the case where the viewport module is not loaded next to it,
// which means those two reason strings are spelled in a SECOND place. That is only safe while
// it provably agrees with the canonical frozen vocabulary -- otherwise renaming a reason in
// terminal-history-viewport.js would silently leave this module beaconing the old name. Pin
// it: the fallback's values must be exactly the two corresponding canonical members.
test('history-identity: the refusal-reason fallback matches the canonical frozen vocabulary', () => {
  const HV = require('../public/js/terminal-history-viewport.js');
  const canonical = HV.REFUSAL_REASONS;
  assert.ok(Object.isFrozen(canonical), 'the canonical vocabulary must stay frozen');

  // The fallback is module-private, so read it the way the module itself does -- with the
  // viewport module unavailable, `refusalReasons()` returns the fallback object.
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'history-identity.js'), 'utf8');
  const sandbox = { console };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'history-identity.js' });
  // No `require`, no `TerminalHistoryViewport` on this global: the fallback is what the
  // module resolves, exactly as it would in a browser that failed to load the sibling script.
  // Drive the fallback through the only two call sites that consume it, and assert the
  // recorded reason equals the canonical member rather than a stale copy.
  const controller = {
    active: false, v2: null, source: 'archive', cfg: { pageRows: 500 }, pages: new Map(),
    getLive: () => ({ session: {}, term: null }),
    bounds: null,
    refreshBounds: () => { controller.bounds = { firstRow: 0, lastRow: 5000 }; controller.source = 'archive'; return Promise.resolve(); },
    loadPage: () => Promise.resolve(null),
  };
  assert.strictEqual(sandbox.TerminalHistoryIdentity.prefetchNewestPage(controller, false), true);
  return controller._prefetchPromise.then(() => {
    assert.strictEqual(controller._seamUncoveredReason, canonical.ARCHIVE_IDENTITY_UNKNOWN,
      'the fallback path must record the CANONICAL reason string, not a drifted copy');
    // The other fallback member has no reachable call site without a real buffer, so assert
    // it directly against the same canonical source.
    // NOTE: the fallback object is built inside the vm sandbox, so its prototype is that
    // realm's -- deepStrictEqual would fail on identical values. Compare the members.
    const fallbackReasons = sandbox.TerminalHistoryIdentity._refusalReasonFallback;
    assert.deepStrictEqual(Object.keys(fallbackReasons).slice().sort(),
      ['ARCHIVE_IDENTITY_UNKNOWN', 'ARCHIVE_SEAM_UNLOCATED'],
      'the fallback must cover exactly the reasons this module can report');
    for (const key of Object.keys(fallbackReasons)) {
      assert.strictEqual(fallbackReasons[key], canonical[key],
        `renaming ${key} in terminal-history-viewport.js must fail HERE, loudly`);
      assert.ok(Object.values(canonical).includes(fallbackReasons[key]),
        `${key} must be a member of the canonical frozen vocabulary`);
    }
  });
});

// `controller.pages` is keyed by page INDEX, but a
// page's CONTENT is a function of the seam in force when it was fetched (`from = firstRow +
// idx*pageRows`, `count = min(pageRows, topEndRow - from + 1)`). The locate is driven as soon
// as the session exists -- before the archive's own bounds have finished growing -- so the
// newest page is routinely fetched SHORT: the archive then grows past the fetched page's last
// row, page 2 is never refetched, so `_locateAtArchiveTail` looks for a row the page cannot
// reach and the seam stays unlocated until the wait times out. A page whose highest row cannot
// reach the seam's own top is not a cache hit.
test('prefetchNewestPage: a page cached while the archive was still short is refetched wide after the archive grows', async () => {
  const prior = global.TerminalHistoryViewport;
  global.TerminalHistoryViewport = {
    computeSeam: ({ archiveFirstRow, archiveLastRow }) => ({ firstRow: archiveFirstRow, topEndRow: archiveLastRow, totalRows: archiveLastRow - archiveFirstRow + 1 }),
    pageIndexFor: (row, first, pageRows) => Math.floor((row - first) / pageRows),
  };
  try {
    const pageRows = 500;
    const pages = new Map();
    const shortRows = new Map();
    for (let r = 1000; r <= 1048; r += 1) shortRows.set(r, { r, a: `LIVE_ROW_${r}` }); // the stale short fetch
    const page1 = new Map();
    for (let r = 500; r <= 999; r += 1) page1.set(r, { r, a: `LIVE_ROW_${r}` });
    pages.set(2, { rows: shortRows, gaps: [], complete: true });
    pages.set(1, { rows: page1, gaps: [], complete: true });
    const loaded = [];
    const controller = {
      active: false, v2: null, _entering: false, source: 'transcript',
      _seamLocated: false, _seamExactRow0: null, seamProof: null, seam: null,
      cfg: { pageRows }, pages, inflight: new Map(), _archiveAborters: new Map(),
      bounds: { firstRow: 0, lastRow: 1303 },
      _archivedRows: 1304,
      getLive: () => ({ term: fakeTerm(['LIVE_ROW_1303', 'LIVE_ROW_1304', 'LIVE_ROW_1305']), session: { _archiveRow0: 1303 } }),
      refreshBounds: () => { controller.bounds = { firstRow: 0, lastRow: 1303 }; return Promise.resolve(); },
      // Mirrors loadArchivePage: cache hit first, else fetch the page's own range off the seam.
      loadPage: (idx) => {
        loaded.push(idx);
        if (pages.has(idx)) return Promise.resolve(pages.get(idx));
        const from = controller.seam.firstRow + idx * pageRows;
        if (from > controller.seam.topEndRow) return Promise.resolve(null);
        const count = Math.min(pageRows, controller.seam.topEndRow - from + 1);
        const rows = new Map();
        for (let r = from; r < from + count; r += 1) rows.set(r, { r, a: `LIVE_ROW_${r}` });
        const page = { rows, gaps: [], complete: true };
        pages.set(idx, page);
        return Promise.resolve(page);
      },
    };
    assert.strictEqual(HI.prefetchNewestPage(controller, true), true);
    await controller._prefetchPromise;
    assert.ok(loaded.includes(2), 'the short cached page must be refetched, not reused');
    assert.ok(pages.get(2).rows.has(1303), 'the refetched page must reach the archive own top row');
    assert.strictEqual(controller._seamExactRow0, 1303, 'the seam must be located by content after the refetch');
    assert.strictEqual(controller._seamLocated, true);
  } finally { global.TerminalHistoryViewport = prior; }
});

// The conservative side of the same rule: a page that already reaches the seam's top is a
// valid cache hit and must NOT be refetched (the eviction is a trailing-shortfall test, not a
// blanket invalidation, so a warm cache still warms).
test('prefetchNewestPage: a page that already covers the seam top is reused from cache', async () => {
  const prior = global.TerminalHistoryViewport;
  global.TerminalHistoryViewport = {
    computeSeam: ({ archiveFirstRow, archiveLastRow }) => ({ firstRow: archiveFirstRow, topEndRow: archiveLastRow, totalRows: archiveLastRow - archiveFirstRow + 1 }),
    pageIndexFor: (row, first, pageRows) => Math.floor((row - first) / pageRows),
  };
  try {
    const pageRows = 500;
    const pages = new Map();
    const rows = new Map();
    for (let r = 1000; r <= 1303; r += 1) rows.set(r, { r, a: `LIVE_ROW_${r}` });
    pages.set(2, { rows, gaps: [], complete: true });
    let fetches = 0;
    const controller = {
      active: false, v2: null, _entering: false, source: 'archive',
      _seamLocated: null, _seamExactRow0: null, seamProof: null, seam: null,
      cfg: { pageRows }, pages, inflight: new Map(), _archiveAborters: new Map(),
      bounds: { firstRow: 0, lastRow: 1303 },
      _archivedRows: 1304,
      getLive: () => ({ term: fakeTerm(['LIVE_ROW_1303', 'LIVE_ROW_1304', 'LIVE_ROW_1305']), session: { _archiveRow0: 1303 } }),
      refreshBounds: () => { controller.bounds = { firstRow: 0, lastRow: 1303 }; return Promise.resolve(); },
      loadPage: (idx) => {
        if (pages.has(idx)) return Promise.resolve(pages.get(idx));
        fetches += 1;
        return Promise.resolve(null);
      },
    };
    assert.strictEqual(HI.prefetchNewestPage(controller, true), true);
    await controller._prefetchPromise;
    assert.strictEqual(fetches, 0, 'a page already covering the seam top must not be refetched');
    assert.strictEqual(controller._seamExactRow0, 1303);
  } finally { global.TerminalHistoryViewport = prior; }
});
