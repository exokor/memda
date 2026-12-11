'use strict';

// Per-session mirror byte budget.
// Sizes come from the measured cell/scrollback table after this header.
//
// Every one of these numbers has been re-inflated once already by an unrelated feature. This
// is the tripwire: build a mirror through the real getOrCreate()/'set-visibility' path at each
// visibility state, write 12,000 lines of realistic agent output into it, and assert the bytes
// it retains stay under a stated ceiling -- and, separately, that the cost model the ceiling
// was derived from still describes reality.
//
// The measurement runs in a child process, one per case; see tests/helpers/mirror-budget-
// probe.js for why (measured cross-case contamination of ~9 MB) and for exactly what
// `retainedBytes` means.
//
// Historical observations:
//   * CTM_MIRROR_BACKGROUND_ROWS=10000 (reverting the background right-sizing)
//     -> background case fails at 18.31 MB against the 2.50 MB ceiling.
//   * CTM_MIRROR_FOREGROUND_ROWS=4000 -> foreground case fails at 7.65 MB against 6.00 MB.
//   * CELL_BYTES 12 -> 1 -> the model check fails with "re-derive the cell cost".
// Today's environment capacities are clamped. The current retained-capacity negative
// below uses the real public scrollback setter and verifies actual4000/4030 retention.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const inspector = require('node:inspector');
const probe = require('../tests/helpers/mirror-budget-probe');
const svc = require('../lib/headless-term-service');
const { createScrollbackArchive } = require('../lib/scrollback-archive-store');
const { createPaintedRowStore } = require('../lib/painted-row-store');

test('mirror sampler reads memory only after exactly six successful collection callbacks', async () => {
  const releases = [];
  let reads = 0;
  let completed = false;
  let cleaning = false;
  const collector = { collect: () => cleaning ? Promise.resolve() : new Promise(resolve => releases.push(resolve)) };
  const pending = Promise.resolve(probe.settle(collector, () => {
    reads += 1;
    return { heapUsed: 11, external: 7, arrayBuffers: 3, rss: 99 };
  })).then(value => { completed = true; return value; });
  try {
    for (let index = 0; index < 6; index += 1) {
      await new Promise(setImmediate);
      assert.equal(releases.length, index + 1);
      assert.equal(completed, false);
      assert.equal(reads, 0);
      releases[index]();
    }
    const sample = await pending;
    assert.deepEqual(sample, { heapUsed: 11, external: 7, arrayBuffers: 3, rss: 99 });
    assert.equal(reads, 1);
    assert.equal(releases.length, 6);
  } finally { cleaning = true; for (const release of releases) release(); await Promise.allSettled([pending]); }
});

test('mirror collector propagates native unsupported and disconnected callback failures', async () => {
  const collector = probe.createCollector();
  try {
    await collector.collect();
    assert.equal(inspector.url(), undefined);
    await assert.rejects(probe.collectGarbage(collector.session, 'HeapProfiler.invalidBudgetMethod'), { code: 'ERR_INSPECTOR_COMMAND' });
    let reads = 0;
    await assert.rejects(probe.settle({ collect: () => probe.collectGarbage(collector.session, 'HeapProfiler.invalidBudgetMethod') }, () => { reads += 1; }), { code: 'ERR_INSPECTOR_COMMAND' });
    assert.equal(reads, 0);
    const pending = collector.collect();
    const rejection = assert.rejects(pending, { code: 'ERR_INSPECTOR_CLOSED' });
    collector.close();
    await rejection;
    await assert.rejects(collector.collect(), { code: 'ERR_INSPECTOR_NOT_CONNECTED' });
  } finally { collector.close(); }
  assert.equal(inspector.url(), undefined);
});

test('mirror collector setup and cleanup failures propagate without masking primary failure', async () => {
  const primary = new Error('sample failed');
  const cleanup = new Error('collector disconnect failed');
  await assert.rejects(probe.withCollector({ close() { throw cleanup; } }, async () => { throw primary; }), error => error === primary);
  const frozenPrimary = Object.freeze(new Error('frozen sample failure'));
  await assert.rejects(probe.withCollector({ close() { throw cleanup; } }, async () => { throw frozenPrimary; }), error => error === frozenPrimary);
  await assert.rejects(probe.withCollector({ close() { throw cleanup; } }, async () => 1), error => error === cleanup);
  assert.throws(() => probe.createCollector({ connect() { throw primary; }, disconnect() { throw cleanup; } }), error => error === primary);
  let reads = 0;
  const disconnected = new inspector.Session();
  await assert.rejects(probe.settle({ collect: () => probe.collectGarbage(disconnected) }, () => { reads += 1; }), { code: 'ERR_INSPECTOR_NOT_CONNECTED' });
  assert.equal(reads, 0);
});

test('mirror cleanup reports secondary failure without replacing any primary identity', async () => {
  const cleanup = new Error('controlled disconnect failure');
  for (const primary of [undefined, null, 0, Object.freeze(new Error('frozen primary'))]) {
    const reports = [];
    const [outcome] = await Promise.allSettled([probe.withCollector(
      { close() { throw cleanup; } }, async () => { throw primary; }, message => reports.push(message),
    )]);
    assert.equal(outcome.status, 'rejected');
    assert.equal(outcome.reason, primary);
    assert.equal(reports.length, 1);
    assert.equal(typeof reports[0], 'string');
    assert.match(reports[0], /controlled disconnect failure/);
    const [reporterFailure] = await Promise.allSettled([probe.withCollector(
      { close() { throw cleanup; } }, async () => { throw primary; }, () => { throw new Error('reporter failed'); },
    )]);
    assert.equal(reporterFailure.reason, primary);
    const connectReports = [];
    let connectedOutcome;
    try {
      probe.createCollector({ connect() { throw primary; }, disconnect() { throw cleanup; } }, message => connectReports.push(message));
    } catch (error) { connectedOutcome = error; }
    assert.equal(connectedOutcome, primary);
    assert.equal(connectReports.length, 1);
    assert.equal(typeof connectReports[0], 'string');
  }
});

test('mirror archive errors remain failed for falsy causes and prevent a later memory read', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mirror-falsy-error-'));
  try {
    for (const method of ['bounds', 'flush', 'append']) {
      for (const cause of [undefined, null, 0]) {
        const archive = createScrollbackArchive({ dir, flushMs: 0 });
        t.mock.method(archive, method, () => { throw cause; });
        const assertHealthy = probe.observeArchiveErrors(archive);
        // Capture and destroy intentionally catch some archive failures. The sampler's
        // observation must retain that fact even when the thrown value has no truthiness.
        await Promise.allSettled([Promise.resolve().then(() => archive[method]('falsy-error', []))]);
        let reads = 0;
        const [outcome] = await Promise.allSettled([Promise.resolve().then(async () => {
          assertHealthy();
          return probe.settle({ collect: async () => {} }, () => {
            reads += 1;
            return { heapUsed: 1, external: 2, arrayBuffers: 1, rss: 4 };
          });
        })]);
        assert.equal(outcome.status, 'rejected');
        assert.equal(outcome.reason, cause);
        assert.equal(reads, 0);
      }
    }
  } finally { t.mock.restoreAll(); fs.rmSync(dir, { recursive: true, force: true }); }
});

async function readyWorld(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mirror-barrier-'));
  const painted = createPaintedRowStore({ dir: path.join(dir, 'painted') });
  const archive = createScrollbackArchive({ dir: path.join(dir, 'archive'), flushMs: 0 });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const realBounds = archive.bounds.bind(archive);
  archive.bounds = async id => { await gate; return realBounds(id); };
  svc._setScrollbackArchiveForTests(archive);
  svc._setPaintedRowStoreForTests(painted);
  const messages = [];
  const binding = svc.bindHeadlessTerminalService({ postMessage: message => messages.push(message.type) });
  const sessionId = 'mirror-barrier';
  try {
    await svc.handleMessage({ type: 'create', sessionId, cols: 120, rows: 30 });
    await svc.handleMessage({ type: 'set-viewing', sessionId, viewers: [{ clientId: 'probe', socketGeneration: 1 }] });
    for (let start = 0; start < 3000; start += 500) {
      await svc.handleMessage({ type: 'feed', sessionId, data: Array.from({ length: 500 }, (_, index) => `ROW_${start + index}`).join('\r\n') + '\r\n' });
    }
    await run({ archive, sessionId, release, messages, binding });
  } finally {
    release();
    await svc.getOrCreate(sessionId).captureHandle.ready;
    await svc.handleMessage({ type: 'destroy', sessionId });
    await binding.close();
    await painted.close();
    svc._setPaintedRowStoreForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('mirror sampling barrier awaits real capture readiness and proves disk rows', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await readyWorld(async ({ archive, sessionId, release }) => {
    await archive.flush();
    assert.equal(archive.report().pendingRows, 0);
    assert.equal(svc.getOrCreate(sessionId).captureHandle.getArchiveCursor().nextAbsRow, null);
    let completed = false;
    const barrier = probe.drainArchive(svc, sessionId).then(value => { completed = true; return value; });
    try {
      await new Promise(setImmediate);
      t.mock.timers.tick(300);
      await new Promise(setImmediate);
      assert.equal(completed, false, 'store-only flush completion is not capture readiness');
    } finally { release(); t.mock.timers.tick(300); }
    await barrier;
    assert.notEqual(svc.getOrCreate(sessionId).captureHandle.getArchiveCursor().nextAbsRow, null);
    assert.equal(archive.report().pendingRows, 0);
    assert.equal(archive.report().inFlightBytes, 0);
    const read = await archive.read(sessionId, { fromRow: 1, count: 3 });
    assert.equal(read.rows.length, 3);
    assert.ok(read.rows.some(row => row.a.includes('ROW_')));
    const realRead = archive.read.bind(archive);
    for (const incomplete of [{ complete: false, gaps: [] }, { complete: true, gaps: [{ from: 1, to: 1 }] }]) {
      t.mock.method(archive, 'read', async (...args) => ({ ...await realRead(...args), ...incomplete }));
      await assert.rejects(probe.drainArchive(svc, sessionId), /did not persist/);
    }
  });
});

test('mirror sampling refuses caught archive persistence failure despite flush acknowledgement', async () => {
  await readyWorld(async ({ archive, sessionId, release, messages }) => {
    release();
    await svc.getOrCreate(sessionId).captureHandle.ready;
    const realFlush = archive.flush.bind(archive);
    const failure = new Error('controlled disk failure');
    archive.flush = async () => { throw failure; };
    try {
      await svc.handleMessage({ type: 'flush-archive', sessionId });
      assert.ok(messages.includes('archive-flushed'), 'actual service acknowledgement catches this persistence failure');
      await assert.rejects(probe.drainArchive(svc, sessionId), error => error === failure);
    } finally { archive.flush = realFlush; await realFlush(sessionId); }
  });
});

const {
  MIRROR_FOREGROUND_ROWS,
  MIRROR_BACKGROUND_ROWS,
} = require('../lib/terminal-snapshot-options');

const MB = 1024 * 1024;
const PROBE = path.join(__dirname, '..', 'tests', 'helpers', 'mirror-budget-probe.js');

// --- the budgets -------------------------------------------------------------------------
//
// From the measured table plus headroom: 1.3 MB at 300 rows, 4.2 MB at 2000 rows,
// 18.2 MB at 10000 rows (120x30, 12,000 lines written). Re-measured through this harness:
// 1.00-1.07 MB at 300 rows, 4.03 MB at 2000, 17.96 MB at 10000 -- the
// numbers reproduce.
const BACKGROUND_CEILING_BYTES = 2.5 * MB;
const FOREGROUND_CEILING_BYTES = 6 * MB;

// --- the cost model ----------------------------------------------------------------------
//
// xterm.js stores each cell as 3 uint32s (CELL_SIZE = 3 in @xterm/headless@6.0.0) = 12 bytes,
// pre-allocated as lines fill. The buffer holds `scrollback` rows plus the `rows`-tall
// viewport. TERMINAL_BASE_BYTES is the fixed per-Terminal overhead that is NOT cell storage
// (addons, parser state, the CircularList itself) -- measured at ~0.5 MB, and it is what
// makes the ratio meaningful at 300 rows instead of being swamped by it.
const CELL_BYTES = 12;
const TERMINAL_BASE_BYTES = 512 * 1024;
const MODEL_TOLERANCE = 3;

function derivedBytes({ scrollbackRows, termRows, cols }) {
  return (scrollbackRows + termRows) * cols * CELL_BYTES + TERMINAL_BASE_BYTES;
}

function runProbe(config) {
  const result = spawnSync(process.execPath, [PROBE, JSON.stringify(config)], {
    encoding: 'utf8',
    timeout: 300_000,
    env: { ...process.env, CTM_TEST_MIRROR_BUDGET: '1' },
  });
  assert.equal(result.status, 0, `mirror-budget probe exited ${result.status}: ${result.stderr}`);
  const line = result.stdout.trim().split('\n').filter(Boolean).pop();
  assert.ok(line, `mirror-budget probe printed no result. stderr:\n${result.stderr}`);
  const sample = JSON.parse(line);
  console.log('MIRROR_BUDGET=' + JSON.stringify(sample));
  assert.equal(sample.finalRowParsed, true);
  assert.equal(sample.bufferLength, sample.scrollbackRows + sample.termRows);
  assert.equal(sample.freedTerminals, 0);
  assert.equal(sample.retainedBytes, sample.live.heapUsed + sample.live.external - sample.freed.heapUsed - sample.freed.external);
  return sample;
}

const mb = bytes => `${(bytes / MB).toFixed(2)} MB`;

// The model assertion. Kept separate from the ceiling assertion on purpose: a ceiling
// failure means "something got bigger", a model failure means "the number this ceiling was
// derived from is no longer how xterm.js stores cells". Those need different fixes, so they
// must not share a message.
function assertCellCostModel(sample) {
  const derived = derivedBytes(sample);
  const ratio = sample.retainedBytes / derived;
  assert.ok(
    ratio <= MODEL_TOLERANCE && ratio >= 1 / MODEL_TOLERANCE,
    `re-derive the cell cost: the ${sample.visibility} mirror retained ${mb(sample.retainedBytes)}, `
    + `but the model (${sample.scrollbackRows} scrollback + ${sample.termRows} viewport rows) x `
    + `${sample.cols} cols x ${CELL_BYTES} B/cell + ${mb(TERMINAL_BASE_BYTES)} base predicts `
    + `${mb(derived)} — a ratio of ${ratio.toFixed(2)}, outside ${MODEL_TOLERANCE}x. `
    + 'This ceiling was sized from a cell cost that no longer holds; re-measure it against the '
    + 'installed @xterm/headless before touching the ceiling.',
  );
}

function assertUnderCeiling(sample, ceilingBytes) {
  assert.ok(
    sample.retainedBytes <= ceilingBytes,
    `mirror byte budget exceeded: a ${sample.visibility} mirror with ${sample.scrollbackRows} rows of `
    + `scrollback retained ${mb(sample.retainedBytes)} after ${sample.lines} lines at `
    + `${sample.cols}x${sample.termRows}, against a ceiling of ${mb(ceilingBytes)} `
    + `(bufferLength=${sample.bufferLength}, mirror estBytes=${mb(sample.estBytes)}).`,
  );
}

for (const visibility of ['background', 'hidden']) {
  test(`a ${visibility} mirror stays under the background byte budget after 12,000 lines`, () => {
    const sample = runProbe({ visibility, lines: 12000, cols: 120, rows: 30 });
    assert.equal(
      sample.scrollbackRows, MIRROR_BACKGROUND_ROWS,
      'a non-visible mirror must be right-sized to MIRROR_BACKGROUND_ROWS by the set-visibility path',
    );
    assertUnderCeiling(sample, BACKGROUND_CEILING_BYTES);
    assertCellCostModel(sample);
  });
}

test('a visible mirror stays under the foreground byte budget after 12,000 lines', () => {
  const sample = runProbe({ visibility: 'visible', lines: 12000, cols: 120, rows: 30 });
  assert.equal(
    sample.scrollbackRows, MIRROR_FOREGROUND_ROWS,
    'a visible mirror must carry the full foreground scrollback — it is never traded for memory',
  );
  assertUnderCeiling(sample, FOREGROUND_CEILING_BYTES);
  assertCellCostModel(sample);
});

test('a mirror size above the 2000-row design target must re-declare its byte budget', () => {
  // The 6 MB foreground budget is sized for the shipped 2000-row mirror.
  // If MIRROR_FOREGROUND_ROWS ever exceeds that, someone raised the
  // mirror without saying which budget the new size is held to. Fail rather than
  // silently stretch the ceiling.
  assert.ok(
    MIRROR_FOREGROUND_ROWS <= 2000,
    `MIRROR_FOREGROUND_ROWS is ${MIRROR_FOREGROUND_ROWS}; the ${FOREGROUND_CEILING_BYTES / MB} MB `
    + 'foreground budget was sized for <=2000 rows. Declare the new size\'s budget in '
    + 'tests/headless-term-mirror-budget.test.js before raising it.',
  );
});

test('a real retained 4000-row mirror exceeds the unchanged foreground ceiling', () => {
  const sample = runProbe({ visibility: 'visible', lines: 12000, cols: 120, rows: 30, retainedRows: 4000 });
  assert.equal(sample.scrollbackRows, 4000);
  assert.equal(sample.bufferLength, 4030);
  assert.ok(sample.retainedBytes > FOREGROUND_CEILING_BYTES, 'the sampler must retain the real larger mirror as a budget tripwire');
  assert.throws(() => assertUnderCeiling(sample, FOREGROUND_CEILING_BYTES), { code: 'ERR_ASSERTION' });
  assertCellCostModel(sample);
});
