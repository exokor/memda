'use strict';
// Red-first unit + integration guard for lib/seed-push-out.js and its
// wiring into lib/headless-term-service.js's enqueueWrite. Drives the REAL service
// (require('../lib/headless-term-service')) -- same harness pattern as
// tests-integration/scrollback-seam-suppression.test.js and
// tests-integration/headless-term-archive-capture.test.js's seedAligned tests -- so this
// pins actual behaviour, not a mock of it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('node:vm');
const { Terminal } = require('@xterm/headless');

const { seedPushOutSequence, applySeedPushOut } = require('../lib/seed-push-out');
const { createScrollbackArchive } = require('../lib/scrollback-archive-store');
const { CONTENT_SEAM_TEXT } = require('../lib/codex-rollout-snapshot');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-seed-pushout-'));
test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
});

let dirCounter = 0;
function newArchive() {
  dirCounter += 1;
  const dir = path.join(tmpRoot, `archive-${dirCounter}`);
  fs.mkdirSync(dir, { recursive: true });
  return createScrollbackArchive({ dir, flushMs: 0 });
}

function lines(n, prefix = 'row') {
  let out = '';
  for (let i = 0; i < n; i++) out += `${prefix}${i}\r\n`;
  return out;
}

function rowText(term, index) {
  const line = term.buffer.normal.getLine(index);
  return line ? line.translateToString(true).trim() : '';
}

// ── seedPushOutSequence table ────────────────────────────────────────────────────
test('seedPushOutSequence table', () => {
  assert.equal(
    (seedPushOutSequence({ rows: 45, cursorY: 44, activeType: 'normal' }).match(/\n/g) || []).length,
    44,
  );
  assert.equal(
    (seedPushOutSequence({ rows: 45, cursorY: 11, activeType: 'normal' }).match(/\n/g) || []).length,
    11,
  );
  assert.equal(seedPushOutSequence({ rows: 45, cursorY: 0, activeType: 'normal' }), '');
  assert.equal(seedPushOutSequence({ rows: 45, cursorY: 20, activeType: 'alternate' }), '');
});

// ── The CLIENT twin (public/js/terminal/runtime-19.js's _seedPushOutSequence, a
// positional-args copy kept identical to this module's own object-args
// seedPushOutSequence) must return byte-identical output for the same table. Loaded
// by reading runtime-19.js as text and evaluating just that one function in a vm context --
// same technique tests/activation-cover-removal-contract.test.js uses to slice a single
// function's source out of that file, but this needs the function itself callable rather
// than just its text.
test('client twin _seedPushOutSequence is byte-identical to lib/seed-push-out.js seedPushOutSequence', () => {
  const runtime19Path = path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-19.js');
  const runtime19Source = fs.readFileSync(runtime19Path, 'utf8');
  const start = runtime19Source.indexOf('function _seedPushOutSequence(');
  assert.notEqual(start, -1, '_seedPushOutSequence not found in runtime-19.js');
  const nextFnStart = runtime19Source.indexOf('\nfunction ', start + 1);
  assert.notEqual(nextFnStart, -1, 'could not find the end of _seedPushOutSequence (no following top-level function)');
  const fnSource = runtime19Source.slice(start, nextFnStart);

  const context = {};
  vm.createContext(context);
  vm.runInContext(`${fnSource}\nthis.__seedPushOutSequence = _seedPushOutSequence;`, context);
  const clientSeedPushOutSequence = context.__seedPushOutSequence;
  assert.equal(typeof clientSeedPushOutSequence, 'function');

  const table = [
    { rows: 45, cursorY: 44, activeType: 'normal' },
    { rows: 45, cursorY: 11, activeType: 'normal' },
    { rows: 45, cursorY: 0, activeType: 'normal' },
    { rows: 45, cursorY: 20, activeType: 'alternate' },
    { rows: 30, cursorY: 30, activeType: 'normal' }, // cursorY === rows
    { rows: 30, cursorY: 50, activeType: 'normal' }, // cursorY > rows (min() branch)
  ];
  for (const row of table) {
    const expected = seedPushOutSequence(row);
    const actual = clientSeedPushOutSequence(row.rows, row.cursorY, row.activeType);
    assert.equal(actual, expected, `mismatch for ${JSON.stringify(row)}`);
  }
});

// ── The gate that decides WHEN the client twin runs. The browser gets the
// durable record through four server sends (the scrollback-file seed, the deferred-restore
// placeholder cache, the attach/bootstrap cached-snapshot serve, the serialize-timeout
// bridge); `codexRolloutComposed` is set on it only while rollout history is active, so it
// is the wrong gate (a plain-shell restore has a seed too, and the mirror pushes every seed
// out). The one wire truth is `scrollbackFileSeed`: stamped as _cachedSnapshotDurableSeed
// wherever the cached snapshot IS the record the mirror is seeded with, emitted by every
// cached-snapshot send, and the only thing onSnapshot / _restoreSnapshotDataImpl look at.
test('the client push-out is gated on scrollbackFileSeed, stamped by every server send of the durable seed', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
  // file-size cap: server.js is the split loader; read its PRE-SPLIT logical program.
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const indexHtml = read('public/index.html');
  const runtime19 = read('public/js/terminal/runtime-19.js');
  // Server: the placeholder cache (disk record / park final) and the restore-spawn-seed cache stamp it ...
  assert.match(server, /function _applyPersistedSnapshotToPlaceholder\([\s\S]*?placeholder\._cachedSnapshotDurableSeed = true;/);
  assert.match(server, /restoreSource: 'restore-spawn-seed',\s*reason: 'restore-spawn-seed',\s*durableSeed: true,/);
  assert.match(server, /session\._cachedSnapshotDurableSeed = opts\.durableSeed === true;/);
  // ... every cached-snapshot send carries it (3 sites) alongside the composed bit ...
  const sends = server.match(/scrollbackFileSeed: session\._cachedSnapshotDurableSeed \|\| undefined,/g) || [];
  assert.equal(sends.length, 3, 'every send of session._cachedSnapshot must carry scrollbackFileSeed');
  assert.equal((server.match(/codexRolloutComposed: session\._cachedSnapshotComposed \|\| undefined,/g) || []).length, 3);
  // ... the file-seed send always did, and the cache resets clear it.
  assert.match(server, /scrollbackFileSeed: true,/);
  assert.equal((server.match(/session\._cachedSnapshotDurableSeed = false;/g) || []).length, 2);
  // Client: onSnapshot forwards exactly that field; the restore gates the push-out on it.
  assert.match(indexHtml, /durableSeed: msg\.scrollbackFileSeed === true,/);
  assert.match(runtime19, /if \(restoreOpts\.durableSeed === true\) \{[\s\S]*?_seedPushOutSequence\(/);
  assert.doesNotMatch(runtime19, /restoreOpts\.composed/);
  // The push-out goes through the ledgered chunked writer (bin/terminal-write-lint.js), never a raw write.
  assert.match(runtime19, /chunkedWrite\(s, pushOutSeq, finishDone, \{\s*source: 'restore-seed-push-out',/);
});

// ── Seed pushed out before ?1049h can cover it ──────────────────────────────────
for (const n of [740, 10, 0]) {
  test(`seed of ${n} rows + marker, then ?1049h -> viewport blank, marker at baseY-1, cursor was home`, async () => {
    const svc = require('../lib/headless-term-service');
    const archive = newArchive();
    svc._setScrollbackArchiveForTests(archive);
    const messages = [];
    svc.bindHeadlessTerminalService({ postMessage: (m) => messages.push(m) });

    const sessionId = `pushout-${n}-${Date.now()}`;
    await svc.handleMessage({ type: 'create', sessionId, cols: 40, rows: 45 });
    try {
      const entry = svc.getOrCreate(sessionId);
      await entry.captureHandle.ready;

      const seedData = `${lines(n)}${CONTENT_SEAM_TEXT}\r\n`;
      await svc.handleMessage({ type: 'feed', sessionId, data: seedData, seed: true });

      // The push-out has already run as part of THIS feed resolving: cursor must be home.
      assert.equal(entry.term.buffer.normal.cursorX, 0, 'cursor col must be home after the seeded write resolves');
      assert.equal(entry.term.buffer.normal.cursorY, 0, 'cursor row must be home after the seeded write resolves');

      messages.length = 0;
      await svc.handleMessage({ type: 'feed', sessionId, data: '\x1b[?1049hALT' });

      assert.equal(entry.term.buffer.active.type, 'alternate');
      const normal = entry.term.buffer.normal;
      const baseY = normal.baseY;
      for (let i = baseY; i < normal.length; i++) {
        assert.equal(rowText(entry.term, i), '', `expected row ${i} (>= baseY ${baseY}) to be blank, got ${JSON.stringify(rowText(entry.term, i))}`);
      }
      assert.match(rowText(entry.term, baseY - 1), new RegExp(CONTENT_SEAM_TEXT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
        'the marker must be the last scrollback row, directly above the (now blank) viewport');

      // The diagnostic must not fire with coversSeamMarker:true now that the marker
      // was pushed into scrollback before ?1049h ever ran.
      const seamCovered = messages.some((m) => m.type === 'mirror-alt-enter-covered-rows' && m.coversSeamMarker === true);
      assert.equal(seamCovered, false, 'no mirror-alt-enter-covered-rows diagnostic may report coversSeamMarker:true after the push-out');
    } finally {
      await svc.handleMessage({ type: 'destroy', sessionId });
    }
  });
}

// ── Capture reaches the archive for an aligned seed, not for an unaligned one ───
test('aligned seed archives every seed row incl. the marker, contiguous; unaligned seed archives zero', async () => {
  const svc = require('../lib/headless-term-service');

  async function run({ aligned }) {
    const archive = newArchive();
    svc._setScrollbackArchiveForTests(archive);
    svc.bindHeadlessTerminalService({ postMessage: () => {} });

    const sessionId = `archive-${aligned ? 'aligned' : 'unaligned'}-${Date.now()}`;

    // Fabricate a "prior life" archive, same technique as the aligned test in
    // tests-integration/headless-term-archive-capture.test.js.
    const priorRows = [];
    for (let i = 0; i < 5; i++) priorRows.push({ r: i, t: Date.now(), c: 40, a: `PRIOR${i}` });
    archive.append(sessionId, priorRows);
    await archive.flush(sessionId);
    const priorBounds = await archive.bounds(sessionId);
    const L = priorBounds.lastRow;
    const rowLText = (await archive.read(sessionId, { fromRow: L, count: 1 })).rows[0].a;

    // cols=40 (wide enough that CONTENT_SEAM_TEXT never wraps across two mirror rows,
    // which would otherwise split it before it ever reaches the archive).
    await svc.handleMessage({ type: 'create', sessionId, cols: 40, rows: 8 });
    const entry = svc.getOrCreate(sessionId);
    // A deliberately tiny mirror (viewport-only, no scrollback headroom) so every row that
    // scrolls off the top -- whether during the seed write itself or during the push-out's
    // own scrolling -- is evicted (and, when unsuppressed, archived) rather than merely
    // relocated within a large in-memory scrollback. This is what makes the marker's
    // eviction (and therefore its archival) provable within a small, fast test.
    entry.term.options.scrollback = 0;
    await entry.captureHandle.ready;

    const SEED_LINES = 20;
    let seedData = rowLText; // row 0 of the replay IS row L's own text (the real seam).
    for (let i = 1; i < SEED_LINES; i++) seedData += `\r\nSEED${i}`;
    seedData += `\r\n${CONTENT_SEAM_TEXT}\r\n`;

    await svc.handleMessage({
      type: 'feed', sessionId, data: seedData, seed: true, seedAligned: aligned,
    });

    await archive.flush(sessionId);
    const boundsAfter = await archive.bounds(sessionId);

    if (aligned) {
      assert.ok(boundsAfter.lastRow > priorBounds.lastRow,
        `aligned seed must archive its own rows past L=${L}, got lastRow=${boundsAfter.lastRow}`);
      const all = await archive.read(sessionId, { fromRow: 0, count: boundsAfter.lastRow + 1 });
      assert.equal(all.complete, true, 'archive must be contiguous end to end');
      assert.deepEqual(all.gaps, []);
      const texts = all.rows.map((r) => r.a);
      assert.ok(texts.some((t) => t.includes(CONTENT_SEAM_TEXT)), 'the marker row must reach the archive');
      const seamOccurrences = texts.filter((t) => t.includes(CONTENT_SEAM_TEXT)).length;
      assert.equal(seamOccurrences, 1, 'the marker must be archived exactly once');
    } else {
      assert.equal(boundsAfter.lastRow, priorBounds.lastRow,
        `unaligned seed must archive zero new rows, got lastRow grew from ${priorBounds.lastRow} to ${boundsAfter.lastRow}`);
    }

    await svc.handleMessage({ type: 'destroy', sessionId });
  }

  await run({ aligned: true });
  await run({ aligned: false });
});

// ── Inline agent, no alt screen -- marker immediately followed by live output ───
test('after a seed with no alt-screen entry, the next live row lands immediately after the marker (no blank row between)', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  svc.bindHeadlessTerminalService({ postMessage: () => {} });

  const sessionId = `inline-agent-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId, cols: 40, rows: 10 });
  try {
    const entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;

    await svc.handleMessage({
      type: 'feed', sessionId, data: `${lines(5)}${CONTENT_SEAM_TEXT}\r\n`, seed: true,
    });
    await svc.handleMessage({ type: 'feed', sessionId, data: 'hello\r\n' });

    const normal = entry.term.buffer.normal;
    const baseY = normal.baseY;
    assert.match(rowText(entry.term, baseY - 1), /live view continues below/, 'the marker must be the row directly above the current viewport top');
    assert.equal(rowText(entry.term, baseY), 'hello', 'the first live row must land immediately at the new viewport top -- no blank row between it and the marker');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// ── Meta: randomized seed/alt-toggle/resize interleaving ───────────────────────────────
// mulberry32 -- small, dependency-free, deterministic PRNG (public-domain shape widely
// used for exactly this purpose: reproducible fuzz without pulling in a package).
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('Meta: 50 randomized seeded chunks interleaved with alt-screen toggles and a resize -- invariant holds, no throw on mid-sequence destroy', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  svc.bindHeadlessTerminalService({ postMessage: () => {} });

  const rand = mulberry32(20260919);
  const sessionId = `meta-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId, cols: 40, rows: 20 });
  const entry = svc.getOrCreate(sessionId);
  await entry.captureHandle.ready;

  let isAlt = false;
  for (let i = 0; i < 50; i++) {
    const chunkLines = 1 + Math.floor(rand() * 60);
    // eslint-disable-next-line no-await-in-loop -- ordered, deterministic sequence
    await svc.handleMessage({ type: 'feed', sessionId, data: lines(chunkLines, `m${i}-`), seed: true });

    if (!isAlt) {
      const normal = entry.term.buffer.normal;
      const baseY = normal.baseY;
      for (let r = baseY; r < normal.length; r++) {
        assert.equal(rowText(entry.term, r), '', `iteration ${i}: expected row ${r} (>= baseY ${baseY}) blank while active buffer is normal, got ${JSON.stringify(rowText(entry.term, r))}`);
      }
    }

    if (i === 25) {
      // eslint-disable-next-line no-await-in-loop -- one deliberate resize mid-sequence
      await svc.handleMessage({ type: 'resize', sessionId, cols: 50, rows: 18 });
    }

    if (rand() < 0.3) {
      // eslint-disable-next-line no-await-in-loop -- ordered toggle
      await svc.handleMessage({ type: 'feed', sessionId, data: isAlt ? '\x1b[?1049l' : '\x1b[?1049h' });
      isAlt = !isAlt;
    }
  }

  // Mid-sequence destroy race: applySeedPushOut must never throw against a term that is
  // disposed out from under it. Exercised directly against the module's own contract
  // (rather than through a second handleMessage 'feed' call, which would transparently
  // recreate a fresh entry via getOrCreate and so prove nothing about the disposed one).
  entry.term.dispose();
  let doneCalls = 0;
  assert.doesNotThrow(() => {
    applySeedPushOut(entry.term, () => { doneCalls += 1; });
  }, 'applySeedPushOut must never throw against a disposed term');
  assert.equal(doneCalls, 1, 'done() must still be called exactly once when the term is disposed');

  await svc.handleMessage({ type: 'destroy', sessionId });
});

// Precondition, mirror side: a seed that is too small to trim (300 rows into a
// 2,000-row mirror) is still reachable by the history overlay ONLY through the top-up flush
// (flushTail archives normal [1, baseY]); after the push-out, every seed row incl. the seam
// is below baseY, so one flush archives all of them and a second flush is a no-op.
test('an aligned seed that never trims is fully archived by one flush-tail after the push-out, incl. the seam; a second flush is refused as already-flushed', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  const results = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => { if (m.type === 'flush-tail-result') results.push(m); } });
  const sessionId = `flush-tail-${Date.now()}`;
  const priorRows = [];
  for (let i = 0; i < 5; i++) priorRows.push({ r: i, t: Date.now(), c: 80, a: `PRIOR${i}` });
  archive.append(sessionId, priorRows);
  await archive.flush(sessionId);
  const L = (await archive.bounds(sessionId)).lastRow;
  const rowLText = (await archive.read(sessionId, { fromRow: L, count: 1 })).rows[0].a;
  await svc.handleMessage({ type: 'create', sessionId, cols: 80, rows: 24 });
  const entry = svc.getOrCreate(sessionId);
  await entry.captureHandle.ready;
  try {
    let seed = rowLText;
    for (let i = 1; i < 300; i++) seed += `\r\nSEED${i}`;
    seed += `\r\n\x1b[2m── ${CONTENT_SEAM_TEXT} ──\x1b[0m\r\n`;
    await svc.handleMessage({ type: 'feed', sessionId, data: seed, seed: true, seedAligned: true });
    const normal = entry.term.buffer.normal;
    assert.equal(normal.baseY, 301, 'push-out scrolled every seed row (row L + 299 SEED rows + the seam) into scrollback');
    await svc.handleMessage({ type: 'flush-tail', sessionId, requestId: 'first' });
    await archive.flush(sessionId);
    assert.equal(results.length, 1);
    assert.equal(results[0].refused, null);
    assert.equal(results[0].flushed, 301, 'rows [1, baseY] archived (row 0 is row L, already archived)');
    const bounds = await archive.bounds(sessionId);
    assert.equal(bounds.lastRow, L + 301);
    // [1, baseY] inclusive: the last flushed row is the blank cursor row after the seam.
    const tail = await archive.read(sessionId, { fromRow: bounds.lastRow - 1, count: 2 });
    assert.ok(String(tail.rows[0].a).includes(CONTENT_SEAM_TEXT), 'the seam line is the last content row in the archive');
    assert.equal(String(tail.rows[1].a).trim(), '');
    await svc.handleMessage({ type: 'feed', sessionId, data: '\x1b[?1049h\x1b[HALT' });
    await svc.handleMessage({ type: 'flush-tail', sessionId, requestId: 'second' });
    assert.equal(results[1].flushed, 0);
    assert.equal(results[1].refused, 'already-flushed');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});

// ── The live
// residue scrub ('scrub-normal-under-alt') appends no archive rows -- RIS discards the normal buffer
// without firing onTrim, so the residue is neither archived again nor moves the archive cursor. Lives
// here because it needs a real on-disk archive (this file's tier); the scrub's other cases are in
// tests/headless-term-service-typing-stages.test.js.
test('the live residue scrub appends no archive rows', async () => {
  const svc = require('../lib/headless-term-service');
  const archive = newArchive();
  svc._setScrollbackArchiveForTests(archive);
  const messages = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => messages.push(m) });
  const sessionId = `scrub-archive-${Date.now()}`;
  await svc.handleMessage({ type: 'create', sessionId, cols: 40, rows: 6 });
  try {
    const entry = svc.getOrCreate(sessionId);
    await entry.captureHandle.ready;
    await svc.handleMessage({ type: 'feed', sessionId, data: `${lines(20, 'residue row ')}\x1b[?1049h\x1b[HALT PICTURE` });
    await archive.flush(sessionId);
    const before = await archive.bounds(sessionId);
    assert.ok(before.lastRow !== null, 'the residue rows must have been archived before the scrub');
    await svc.handleMessage({ type: 'scrub-normal-under-alt', sessionId, requestId: 'r-archive' });
    const result = messages.find((m) => m.type === 'scrub-normal-under-alt-result' && m.requestId === 'r-archive');
    assert.ok(result, 'the scrub replies once it has finished');
    assert.equal(result.scrubbed, true);
    await archive.flush(sessionId);
    assert.deepEqual(await archive.bounds(sessionId), before, 'the scrub must not append archive rows or move the cursor');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId });
  }
});
