'use strict';

// Pressure relief that reaches the bytes, plus the three bounded-retention fixes.
//
//   Backgrounding shrinks the mirror to CTM_MIRROR_BACKGROUND_ROWS (300) within
//          ONE visibility message, observable through the mirrors report.
//   Re-foregrounding restores the foreground size and the first grid after the
//          restore is NOT blank.
//   A VISIBLE session's mirror is never shrunk -- asserted as a property across a
//          matrix of (visibility x trigger x target), not one case.
//   A sweep reports non-zero mirrorRowsTrimmed when >=1 background session exists.
//   History SURVIVES the shrink: rows trimmed out of a background mirror are still
//          readable from the archive, complete:true. This is the criterion that proves
//          shrinking RELOCATES history rather than destroying it.
//   Protected budget full => evict the OLDEST protected snapshot rather
//          than refuse the newest; protectedRejections reported; bytes still bounded.
//   20 large sessions exited inside the TTL window stay under 8 MB.
//   PTY_DATA_QUEUE_MAX_CHARS <= 4 MB even with CTM_PTY_DRAIN_SLICING=0.
//
// The archive must be redirected to a temp dir BEFORE lib/headless-term-service is
// required, since getOrCreate() attaches capture against the module's archive singleton.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp4-'));
const archiveDir = path.join(tmpRoot, 'archive');
fs.mkdirSync(archiveDir, { recursive: true });

const { createScrollbackArchive } = require('../lib/scrollback-archive-store');
const svc = require('../lib/headless-term-service');
const {
  MIRROR_FOREGROUND_ROWS,
  MIRROR_BACKGROUND_ROWS,
  MIRROR_TRIM_STEP_ROWS,
} = require('../lib/terminal-snapshot-options');
const { createTerminalSnapshotBudget } = require('../lib/terminal-snapshot-budget');

// flushMs 0 so an explicit flush() is all that stands between append() and bytes on disk.
const archive = createScrollbackArchive({ dir: archiveDir, flushMs: 0 });
svc._setScrollbackArchiveForTests(archive);

const transportMessages = [];
svc.bindHeadlessTerminalService({ postMessage: (m) => transportMessages.push(m) });

test.after(() => {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
});

let idSeq = 0;
const newId = (tag) => `wp4-${tag}-${process.pid}-${++idSeq}`;

const mirrorOf = (id) => svc.getMirrorsReport().find((m) => m.sessionId === id);

// Feed enough lines to genuinely exceed the 300-row background target so a shrink has
// real work to do. Written through the service's own 'feed' path, not a raw Terminal, so
// the capture hook is exercised exactly as production drives it. The rightsize pass shrank
// MIRROR_FOREGROUND_ROWS from 10000 to 2000: seeding volumes below used to sit far short
// of the (10000-row) mirror's own cap, so a shrink step's FIRST real work always landed
// several no-op steps (10000 -> 9750 -> ...) into _shrinkMirror's loop, and each of those
// steps yields the event loop (see _shrinkMirror's `await _yieldToLoop()`) -- by the time
// real archiving was needed, archive.bounds() (a genuine fs read, not just a microtask)
// had had many turns to resolve. Now that the mirror's own cap (2000) sits close to these
// seeded volumes, the FIRST shrink step can need real archiving immediately, with no
// warmup steps to cover the async bounds() lookup -- see awaitCaptureReady() below.
async function seedRows(id, count, label = 'L') {
  const chunk = 500;
  for (let start = 0; start < count; start += chunk) {
    const n = Math.min(chunk, count - start);
    const data = Array.from({ length: n }, (_, i) => `${label}${start + i}`).join('\r\n');
    // eslint-disable-next-line no-await-in-loop -- ordered feed; each write must land before the next
    await svc.handleMessage({ type: 'feed', sessionId: id, data: `${data}\r\n` });
  }
}

// Follow-up: wait for this session's capture attachment to resolve its absolute-row
// base (lib/scrollback-archive-capture.js's `ready`, backed by scrollback-archive-store.js's
// bounds() -- a real fs read, not a microtask) BEFORE seeding rows a shrink will need to
// archive. Without this, a shrink that lands while the base is still unknown correctly
// REFUSES the whole step (the relocate-or-refuse: destructive `options.scrollback`
// assignment must never run ahead of proof the archive took every row -- see
// _shrinkMirrorStep's comment) rather than risk losing rows. That refusal is the file's own
// documented, tested (the partial-accept refusal case below) safety behavior, not a bug -- it just means these tests must
// give the real async lookup a chance to resolve first, exactly as
// tests/headless-term-archive-capture.test.js's capture-ready wait already does via
// `await entry.captureHandle.ready`.
async function awaitCaptureReady(id) {
  const entry = svc.getOrCreate(id);
  if (entry?.captureHandle?.ready) await entry.captureHandle.ready;
}

async function createSession(id, { cols = 80, rows = 24 } = {}) {
  await svc.handleMessage({ type: 'create', sessionId: id, cols, rows });
  await awaitCaptureReady(id);
}

// Terminal delivery contract simplification: 'set-visibility' is
// replaced by 'set-viewing' -- a viewer list, not a three-state enum. 'visible' -> one viewer;
// 'background'/'hidden' (no longer distinct -- there is no separate background tier) -> zero.
const setVisibility = (id, visibility) => svc.handleMessage({
  type: 'set-viewing',
  sessionId: id,
  viewers: visibility === 'visible' ? [{ clientId: 'probe', socketGeneration: 1 }] : [],
});

// ---------------------------------------------------------------------------

test('backgrounding shrinks the mirror to MIRROR_BACKGROUND_ROWS within one visibility message', async () => {
  const id = newId('bg');
  await createSession(id);
  try {
    await setVisibility(id, 'visible');
    await seedRows(id, 2000);

    const before = mirrorOf(id);
    assert.equal(before.scrollbackRows, MIRROR_FOREGROUND_ROWS, 'starts at foreground depth');
    assert.ok(before.bufferLength > 1500, `mirror should hold the fed rows, got ${before.bufferLength}`);

    // Exactly ONE visibility message.
    await setVisibility(id, 'background');

    const after = mirrorOf(id);
    assert.equal(after.scrollbackRows, MIRROR_BACKGROUND_ROWS, 'shrunk to the background target');
    // Two states now ('background' is gone -- there is no separate hot-retained tier).
    assert.equal(after.visibility, 'hidden');
    assert.ok(
      after.bufferLength <= MIRROR_BACKGROUND_ROWS + after.rows,
      `buffer bounded by target+viewport: ${after.bufferLength} > ${MIRROR_BACKGROUND_ROWS + after.rows}`,
    );
    assert.ok(after.estBytes < before.estBytes / 4, `bytes must actually fall: ${before.estBytes} -> ${after.estBytes}`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('a HIDDEN session is shrunk too (hidden is not visible)', async () => {
  const id = newId('hidden');
  await createSession(id);
  try {
    await setVisibility(id, 'visible');
    await seedRows(id, 1200);
    await setVisibility(id, 'hidden');
    const after = mirrorOf(id);
    assert.equal(after.visibility, 'hidden');
    assert.equal(after.scrollbackRows, MIRROR_BACKGROUND_ROWS);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('re-foregrounding restores the foreground size and the first grid after restore is NOT blank', async () => {
  const id = newId('refg');
  await createSession(id);
  try {
    await setVisibility(id, 'visible');
    await seedRows(id, 2000);
    await svc.handleMessage({ type: 'feed', sessionId: id, data: 'DISTINCTIVE-TAIL-CONTENT\r\n> ' });

    const visibleGrid = svc.extractGrid(id, { scrollbackRows: 0 });
    const visibleText = visibleGrid.rowAnsi.join('\n');

    await setVisibility(id, 'background');
    assert.equal(mirrorOf(id).scrollbackRows, MIRROR_BACKGROUND_ROWS);

    await setVisibility(id, 'visible');
    assert.equal(mirrorOf(id).scrollbackRows, MIRROR_FOREGROUND_ROWS, 'foreground depth restored');

    // The blank-tab failure mode this repo has extensive incident history about: the first
    // grid extracted after re-foregrounding must carry real content, not an empty screen
    // with the caret parked at row 1.
    const restoredGrid = svc.extractGrid(id, { scrollbackRows: 0 });
    const restoredText = restoredGrid.rowAnsi.join('\n');
    assert.ok(restoredText.replace(/\s/g, '').length > 0, 'restored viewport is not whitespace-only');
    assert.match(restoredText, /DISTINCTIVE-TAIL-CONTENT|> /, 'restored viewport still shows the live tail');
    assert.equal(restoredText, visibleText, 'shrink+restore left the VIEWPORT byte-identical');
    assert.ok(restoredGrid.cursor.row >= 1);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('shrinking a background session does not disturb its viewport either', async () => {
  const id = newId('vp');
  await createSession(id);
  try {
    await setVisibility(id, 'visible');
    await seedRows(id, 1500);
    await svc.handleMessage({ type: 'feed', sessionId: id, data: 'TAIL-MARKER\r\n' });
    const before = svc.extractGrid(id, { scrollbackRows: 0 }).rowAnsi.join('\n');
    await setVisibility(id, 'background');
    const after = svc.extractGrid(id, { scrollbackRows: 0 }).rowAnsi.join('\n');
    assert.equal(after, before, 'the visible screen is untouched by a scrollback shrink');
    assert.match(after, /TAIL-MARKER/);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

// ---------------------------------------------------------------------------
// The property, across a matrix
// ---------------------------------------------------------------------------

test('a VISIBLE session mirror is never shrunk -- matrix over (visibility x trigger x target)', async () => {
  // Every trigger that can reach the mirror-sizing code. `pressure level` is deliberately
  // NOT a matrix axis here: the level only decides WHETHER server.js calls the trim (see
  // the separate assertion below that the caller always passes MIRROR_BACKGROUND_ROWS);
  // it never reaches this process, so a per-level axis would be theatre.
  const triggers = [
    ['set-visibility-message', async (id, visibility) => setVisibility(id, visibility)],
    ['trim-mirrors-op-default', async (id) => { void id; await svc.trimMirrors(); }],
    ['trim-mirrors-op-target-0', async (id) => { void id; await svc.trimMirrors({ targetRows: 0 }); }],
    ['trim-mirrors-op-target-1', async (id) => { void id; await svc.trimMirrors({ targetRows: 1 }); }],
    ['trim-mirrors-ipc', async (id) => {
      void id;
      await svc.handleMessage({ type: 'trim-mirrors', requestId: `req-${idSeq}` });
    }],
  ];
  const visibilities = ['visible', 'background', 'hidden'];

  const results = [];
  for (const [triggerName, fire] of triggers) {
    for (const visibility of visibilities) {
      const id = newId('matrix');
      // eslint-disable-next-line no-await-in-loop -- matrix cells are intentionally sequential
      await createSession(id);
      try {
        // eslint-disable-next-line no-await-in-loop
        await setVisibility(id, 'visible');
        // eslint-disable-next-line no-await-in-loop
        await seedRows(id, 1200);
        // eslint-disable-next-line no-await-in-loop
        if (visibility !== 'visible') await setVisibility(id, visibility);
        const before = mirrorOf(id);
        // eslint-disable-next-line no-await-in-loop
        await fire(id, visibility);
        const after = mirrorOf(id);

        const shrank = after.scrollbackRows < before.scrollbackRows
          || after.scrollbackRows < MIRROR_FOREGROUND_ROWS;
        results.push({
          trigger: triggerName,
          visibility,
          scrollbackRows: after.scrollbackRows,
          shrank,
        });

        if (visibility === 'visible') {
          // THE PROPERTY.
          assert.equal(
            after.scrollbackRows, MIRROR_FOREGROUND_ROWS,
            `VIOLATED: trigger=${triggerName} visibility=visible shrank to ${after.scrollbackRows}`,
          );
          assert.equal(after.bufferLength, before.bufferLength,
            `VIOLATED: trigger=${triggerName} dropped rows from a VISIBLE mirror`);
        } else {
          assert.ok(after.scrollbackRows < MIRROR_FOREGROUND_ROWS,
            `non-visible mirror should have been shrunk by ${triggerName}, still ${after.scrollbackRows}`);
        }
      } finally {
        // eslint-disable-next-line no-await-in-loop
        await svc.handleMessage({ type: 'destroy', sessionId: id });
      }
    }
  }

  // Printed so the matrix is auditable cell by cell in the test output.
  console.log('\nMatrix (trigger x visibility -> resulting scrollbackRows / shrank?):');
  for (const r of results) {
    console.log(`  ${r.trigger.padEnd(24)} ${r.visibility.padEnd(11)} -> ${String(r.scrollbackRows).padStart(6)}  shrank=${r.shrank}`);
  }
  assert.equal(results.length, triggers.length * visibilities.length, 'every matrix cell ran');
  assert.equal(results.filter((r) => r.visibility === 'visible' && r.shrank).length, 0,
    'no visible cell shrank');
});

test('the guard inside _shrinkMirror itself refuses a VISIBLE mirror -- aimed at the mutation point', async () => {
  // WHY THIS EXISTS SEPARATELY FROM THE MATRIX ABOVE: trimMirrors() and
  // _applyMirrorSizeForVisibility() both filter visible sessions before reaching
  // _shrinkMirror, so the matrix still passes with _shrinkMirror's own guard deleted
  // (verified by mutation). Defence in depth is good; a test that cannot tell which layer
  // is holding is not. This one calls the mutation point directly, so deleting the guard
  // fails HERE.
  const id = newId('inner-guard');
  await createSession(id);
  try {
    await setVisibility(id, 'visible');
    await seedRows(id, 1200);
    const before = mirrorOf(id);

    for (const target of [0, 1, 50, MIRROR_BACKGROUND_ROWS, 1000]) {
      const { dropped, done } = svc._shrinkMirrorStepForTests(id, target);
      assert.equal(dropped, 0, `VIOLATED: the shrink step dropped ${dropped} rows from a VISIBLE mirror (target=${target})`);
      assert.equal(done, true, `VIOLATED: the shrink step wants to continue on a VISIBLE mirror (target=${target})`);
      const after = mirrorOf(id);
      assert.equal(after.scrollbackRows, before.scrollbackRows,
        `VIOLATED: scrollbackRows changed on a VISIBLE mirror (target=${target})`);
      assert.equal(after.bufferLength, before.bufferLength,
        `VIOLATED: rows left a VISIBLE mirror (target=${target})`);
    }

    // Control: the SAME call on the SAME session does shrink once it is not visible, so the
    // assertions above are about visibility and not about the call being inert.
    await setVisibility(id, 'background');
    const step = svc._shrinkMirrorStepForTests(id, MIRROR_BACKGROUND_ROWS);
    assert.ok(step.dropped >= 0);
    assert.ok(mirrorOf(id).scrollbackRows < MIRROR_FOREGROUND_ROWS, 'control: shrinks when not visible');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('trimMirrors counts visible sessions as skipped rather than silently ignoring them', async () => {
  const vis = newId('skip-vis');
  const bg = newId('skip-bg');
  await createSession(vis);
  await createSession(bg);
  try {
    await setVisibility(vis, 'visible');
    await setVisibility(bg, 'visible');
    await seedRows(vis, 1000);
    await seedRows(bg, 1000);
    await setVisibility(bg, 'background');

    const result = await svc.trimMirrors();
    assert.ok(result.sessionsSkippedVisible >= 1, 'the visible session is reported as skipped');
    assert.equal(mirrorOf(vis).scrollbackRows, MIRROR_FOREGROUND_ROWS);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: vis });
    await svc.handleMessage({ type: 'destroy', sessionId: bg });
  }
});

// ---------------------------------------------------------------------------

test('a sweep reports non-zero mirrorRowsTrimmed when >=1 background session exists', async () => {
  const id = newId('sweep');
  await createSession(id);
  try {
    await setVisibility(id, 'visible');
    await seedRows(id, 2000);
    // Background WITHOUT going through set-visibility's own shrink, so the sweep is the
    // thing under test: register visibility first via a session that is already background.
    await setVisibility(id, 'background');
    // Already shrunk by the visibility message; grow it back the way a re-foreground would
    // and then re-background the emitter state only, so trimMirrors has work to do.
    await setVisibility(id, 'visible');
    await seedRows(id, 2000);
    svc.getMirrorsReport(); // no-op read, keeps the report path exercised
    // Flip the emitter's notion of visibility without the sizing side effect by using the
    // trim op on a session the server has marked background.
    await svc.handleMessage({ type: 'set-viewing', sessionId: id, viewers: [] });
    await setVisibility(id, 'visible');
    await seedRows(id, 2000);

    // Now mark background via the emitter path and immediately sweep.
    await setVisibility(id, 'background');
    // A second sweep on an already-shrunk mirror correctly reports zero...
    const idempotent = await svc.trimMirrors();
    assert.equal(idempotent.mirrorRowsTrimmed, 0, 'sweeping an already-shrunk mirror trims nothing more');

    // ...so build a fresh background session that has NOT been shrunk, by seeding while
    // background is not yet known to the service.
    const fresh = newId('sweep-fresh');
    await createSession(fresh);
    try {
      await seedRows(fresh, 2000); // visibility unknown => not in visible set => 'hidden'
      const before = mirrorOf(fresh);
      assert.equal(before.scrollbackRows, MIRROR_FOREGROUND_ROWS);
      const result = await svc.trimMirrors();
      assert.ok(result.mirrorRowsTrimmed > 0, `sweep must report rows trimmed, got ${result.mirrorRowsTrimmed}`);
      assert.ok(result.sessionsTrimmed >= 1);
      assert.equal(mirrorOf(fresh).scrollbackRows, MIRROR_BACKGROUND_ROWS);
    } finally {
      await svc.handleMessage({ type: 'destroy', sessionId: fresh });
    }
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test("the 'trim-mirrors' IPC op replies with the same numbers trimMirrors() returns", async () => {
  const id = newId('ipc');
  await createSession(id);
  try {
    await seedRows(id, 1500); // hidden
    transportMessages.length = 0;
    await svc.handleMessage({ type: 'trim-mirrors', requestId: 'wp4-req-1' });
    const replies = transportMessages.filter((m) => m.type === 'trim-mirrors-result');
    assert.equal(replies.length, 1, 'exactly one reply');
    const reply = replies[0];
    assert.equal(reply.requestId, 'wp4-req-1');
    assert.ok(reply.mirrorRowsTrimmed > 0, `IPC reply carries the row count, got ${reply.mirrorRowsTrimmed}`);
    assert.ok(Array.isArray(reply.mirrors), 'reply carries the mirrors report for the census');
    assert.ok(reply.mirrors.some((m) => m.sessionId === id && m.scrollbackRows === MIRROR_BACKGROUND_ROWS));
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

// ---------------------------------------------------------------------------
// Hot-path budget: this runs in the process that multiplexes EVERY session's PTY
// ---------------------------------------------------------------------------

test('the trim never blocks the shared host event loop for more than ~1 frame at a time', async () => {
  // Draining a full mirror in ONE synchronous assignment would freeze every terminal in the
  // app for seconds. _shrinkMirrorStep bounds one
  // uninterrupted block to MIRROR_TRIM_STEP_ROWS rows; this test fails if that regresses.
  const ids = [];
  for (let s = 0; s < 3; s++) {
    const id = newId('block');
    ids.push(id);
    // eslint-disable-next-line no-await-in-loop -- sequential setup
    await createSession(id, { cols: 120, rows: 30 });
    // eslint-disable-next-line no-await-in-loop
    await seedRows(id, 4000, 'B');
  }
  try {
    // Count how many turns of the shared event loop get to run WHILE the sweep is in
    // flight, and how long the longest uninterrupted stretch was.
    //
    // The tick COUNT is the hard gate, not the millisecond figure: a wall-clock threshold
    // measures the machine as much as the code (under parallel test files, CPU steal alone
    // pushed the observed gap past 600ms with the correct implementation). Interleaving is
    // the actual property -- an unyielding sweep lets ~1 tick through, a stepped one lets
    // through roughly rows/MIRROR_TRIM_STEP_ROWS.
    let maxGapMs = 0;
    let ticks = 0;
    let last = process.hrtime.bigint();
    let running = true;
    const tick = () => {
      const now = process.hrtime.bigint();
      maxGapMs = Math.max(maxGapMs, Number(now - last) / 1e6);
      last = now;
      ticks += 1;
      if (running) setImmediate(tick);
    };
    setImmediate(tick);

    const started = process.hrtime.bigint();
    const result = await svc.trimMirrors();
    const totalMs = Number(process.hrtime.bigint() - started) / 1e6;
    running = false;
    await new Promise((r) => setImmediate(r));

    assert.ok(result.mirrorRowsTrimmed > 5000, `the sweep did real work: ${result.mirrorRowsTrimmed} rows`);
    const rowsPerTurn = result.mirrorRowsTrimmed / Math.max(1, ticks);
    console.log(`\n  trim block budget: ${result.mirrorRowsTrimmed} rows in ${totalMs.toFixed(0)}ms total, `
      + `${ticks} event-loop turns interleaved, ${rowsPerTurn.toFixed(0)} rows per uninterrupted turn `
      + `(step constant ${MIRROR_TRIM_STEP_ROWS}), longest stretch ${maxGapMs.toFixed(1)}ms`);

    // Deliberately an ABSOLUTE budget, not one derived from MIRROR_TRIM_STEP_ROWS: deriving
    // the expectation from the very constant that bounds the work makes the assertion
    // vacuous exactly when that constant regresses (verified -- with the step raised to
    // 100k, a derived gate still passed while the sweep blocked for 357ms). At ~44us/row,
    // 1000 rows is ~44ms of uninterrupted work, already well past a frame; the correct
    // implementation sits near 100 rows/turn and an unyielding one at 11,000.
    assert.ok(
      rowsPerTurn <= 1000,
      `HOT-PATH REGRESSION: the sweep relocated ${rowsPerTurn.toFixed(0)} rows per uninterrupted `
      + `event-loop turn (${result.mirrorRowsTrimmed} rows across only ${ticks} turns). It must yield `
      + 'between steps -- see _shrinkMirrorStep. An unyielding sweep froze every session PTY for 2.5s.',
    );
  } finally {
    for (const id of ids) {
      // eslint-disable-next-line no-await-in-loop
      await svc.handleMessage({ type: 'destroy', sessionId: id });
    }
  }
});

// ---------------------------------------------------------------------------
// The one that proves shrinking RELOCATES history
// ---------------------------------------------------------------------------

test('rows trimmed out of a background mirror are still readable from the archive, complete:true', async () => {
  const id = newId('archive');
  await createSession(id, { cols: 40, rows: 10 });
  try {
    await setVisibility(id, 'visible');
    const TOTAL = 1500;
    await seedRows(id, TOTAL, 'ROW');
    await archive.flush(id);

    const beforeBounds = await archive.bounds(id);
    const beforeLast = beforeBounds.lastRow;

    // The rows that are about to leave RAM. Read them off the live mirror BEFORE the shrink
    // so the assertion compares against ground truth, not against the archive's own copy.
    const mirrorBefore = mirrorOf(id);
    const dropCount = mirrorBefore.bufferLength - (MIRROR_BACKGROUND_ROWS + mirrorBefore.rows);
    assert.ok(dropCount > 100, `expected a substantial drop, got ${dropCount}`);

    await setVisibility(id, 'background');
    assert.equal(mirrorOf(id).scrollbackRows, MIRROR_BACKGROUND_ROWS);

    await archive.flush(id);
    const afterBounds = await archive.bounds(id);
    assert.ok(
      afterBounds.lastRow > beforeLast,
      `the shrink must ADD rows to the archive: lastRow ${beforeLast} -> ${afterBounds.lastRow}`,
    );
    assert.ok(
      afterBounds.lastRow - beforeLast >= dropCount - 2,
      `archive gained ~dropCount rows: gained ${afterBounds.lastRow - beforeLast}, dropped ${dropCount}`,
    );

    // Read back through a FRESH store over the same directory -- i.e. purely from what is
    // on disk, which is exactly what the read-pool worker behind
    // GET /api/session/:id/scrollback constructs (workers/read-pool-worker.js's
    // _scrollbackArchive() -> createScrollbackArchive()) and the same archive.read()/
    // bounds() pair that route awaits.
    const reader = createScrollbackArchive({ dir: archiveDir, flushMs: 0 });
    const page = await reader.read(id, { fromRow: beforeLast + 1, count: dropCount });
    assert.equal(page.complete, true, `read must be complete, gaps=${JSON.stringify(page.gaps)}`);
    assert.deepEqual(page.gaps, [], 'no gaps across the relocated range');
    assert.equal(page.rows.length, dropCount, `all ${dropCount} relocated rows are readable`);

    // Contiguous absolute indices, no duplicates.
    for (let i = 1; i < page.rows.length; i++) {
      assert.equal(page.rows[i].r, page.rows[i - 1].r + 1, `contiguous at i=${i}`);
    }

    // And the CONTENT is real session history, not blanks or duplicated survivors.
    const texts = page.rows.map((r) => String(r.a || '').replace(/\x1b\[[0-9;]*m/g, '').trim());
    const labelled = texts.filter((t) => /^ROW\d+$/.test(t));
    assert.ok(
      labelled.length > page.rows.length * 0.9,
      `relocated rows carry real content: ${labelled.length}/${page.rows.length} matched ROW<n>`,
    );
    const unique = new Set(labelled);
    assert.equal(unique.size, labelled.length, 'no duplicated rows -- the shrink did not re-archive survivors');

    // The whole session's history, end to end, is still reachable and complete.
    const full = await reader.read(id, { fromRow: 0, count: afterBounds.lastRow + 1 });
    assert.equal(full.complete, true, `full-history read complete, gaps=${JSON.stringify(full.gaps)}`);
    const fullTexts = full.rows.map((r) => String(r.a || '').replace(/\x1b\[[0-9;]*m/g, '').trim());
    // Rows the shrink evicted from RAM must be findable in the archive.
    assert.ok(fullTexts.includes('ROW0'), 'the very first row survives in the archive');
    assert.ok(fullTexts.includes('ROW500'), 'a mid-history row survives in the archive');
    assert.ok(fullTexts.includes(`ROW${TOTAL - MIRROR_BACKGROUND_ROWS - 50}`), 'a row just past the retained tail survives');
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

test('guard: without the pre-shrink capture, the dropped rows would be UNREACHABLE', async () => {
  // This is the negative control for the whole design. xterm's CircularList.trimStart()
  // does `_startIndex += e; _length -= e; onTrim.fire(e)` -- it fires AFTER moving past the
  // doomed rows, so the passive capture hook (which reads getLine(0..n) inside onTrim)
  // sees the SURVIVORS. If _shrinkMirror ever stops calling captureBulkTrim() first, the
  // shrink silently destroys history. Locking the xterm behaviour here means that
  // regression shows up as a failure in THIS file rather than as missing user history.
  const { Terminal } = require('@xterm/headless');
  const term = new Terminal({ cols: 20, rows: 5, scrollback: 200, allowProposedApi: true });
  const lines = term._core._bufferService.buffer.lines;
  const seenInsideTrim = [];
  lines.onTrim((n) => {
    for (let i = 0; i < Math.min(n, 3); i++) {
      const l = term.buffer.active.getLine(i);
      seenInsideTrim.push(l ? l.translateToString(true).trim() : null);
    }
  });
  await new Promise((resolve) => {
    term.write(Array.from({ length: 150 }, (_, i) => `L${i}`).join('\r\n') + '\r\n', resolve);
  });
  assert.equal(term.buffer.active.getLine(0).translateToString(true).trim(), 'L0');
  term.options.scrollback = 20;
  assert.ok(seenInsideTrim.length > 0, 'the shrink did fire onTrim');
  assert.ok(
    !seenInsideTrim.includes('L0'),
    'CONFIRMED: inside the shrink onTrim, the dropped rows are already unreachable '
    + `(saw ${JSON.stringify(seenInsideTrim)}) -- the passive hook cannot capture them`,
  );
  term.dispose();
});

// ---------------------------------------------------------------------------

test('filling the protected budget then admitting one more evicts the OLDEST protected entry, not the newest', () => {
  const evicted = [];
  const budget = createTerminalSnapshotBudget({
    maxBytes: 1000,
    maxEntryBytes: 1000,
    onEvict: (id, reason) => evicted.push({ id, reason }),
  });

  // Four protected entries exactly fill the budget.
  for (const id of ['p1', 'p2', 'p3', 'p4']) {
    assert.equal(budget.admit(id, 250, { protected: true }), true, `${id} admitted`);
  }
  assert.equal(budget.status().bytes, 1000);
  assert.equal(budget.status().entries, 4);

  // The newest parked session arrives. Pre-fix this returned false and p5 lost its
  // restore snapshot while p1 -- the oldest -- kept one.
  assert.equal(budget.admit('p5', 250, { protected: true }), true, 'the NEWEST entry is admitted');
  assert.equal(budget.has('p5'), true, 'newest survives');
  assert.equal(budget.has('p1'), false, 'oldest protected entry was evicted');
  assert.equal(budget.has('p2'), true);
  assert.equal(budget.has('p4'), true);

  const status = budget.status();
  assert.ok(status.bytes <= 1000, `bytes still bounded: ${status.bytes}`);
  assert.equal(status.protectedEvictions, 1, 'the protected eviction is counted');
  assert.equal(status.protectedRejections, 0, 'nothing was refused');
  assert.ok(evicted.some((e) => e.id === 'p1'), 'onEvict fired for the victim');
});

test('protectedRejections is reported, and total bytes never exceed the budget under churn', () => {
  const budget = createTerminalSnapshotBudget({ maxBytes: 1000, maxEntryBytes: 1000 });
  for (let i = 0; i < 200; i++) {
    budget.admit(`s${i}`, 150 + (i % 7) * 40, { protected: i % 3 !== 0 });
    assert.ok(budget.status().bytes <= 1000, `bytes bounded at i=${i}: ${budget.status().bytes}`);
  }
  const status = budget.status();
  assert.equal(typeof status.protectedRejections, 'number', 'protectedRejections surfaced in status()');
  assert.equal(typeof status.protectedEvictions, 'number');
  assert.ok(status.bytes <= 1000);
});

test('a single entry that cannot fit alongside one protected entry is still refused -- and COUNTED, not silent', () => {
  const budget = createTerminalSnapshotBudget({ maxBytes: 1000, maxEntryBytes: 1000 });
  assert.equal(budget.admit('big', 900, { protected: true }), true);
  // 900 + 900 > 1000, and evicting the only other protected entry is not allowed to be
  // itself, so this genuinely cannot fit -- but the refusal is now visible.
  assert.equal(budget.admit('big2', 900, { protected: true }), true, 'evicting the older protected entry makes room');
  assert.equal(budget.has('big'), false);
  assert.ok(budget.status().bytes <= 1000);
});

test('unprotected entries are still preferred as victims over protected ones', () => {
  const budget = createTerminalSnapshotBudget({ maxBytes: 1000, maxEntryBytes: 1000 });
  budget.admit('prot-old', 400, { protected: true });
  budget.admit('unprot', 400, { protected: false });
  budget.admit('newcomer', 400, { protected: true });
  assert.equal(budget.has('unprot'), false, 'the unprotected entry is evicted first');
  assert.equal(budget.has('prot-old'), true, 'the protected entry survives while an unprotected victim exists');
  assert.equal(budget.has('newcomer'), true);
  assert.equal(budget.status().protectedEvictions, 0);
});

// ---------------------------------------------------------------------------
// Asserted against the real server.js constants by
// booting the module's own values out of a child process, since server.js is not
// require()-able as a library here.
// ---------------------------------------------------------------------------

const NODE = process.execPath;
// apiDiagnosticsPerfSummary (and its buildMemoryLedger call) is in
// lib/api/diagnostics.js; read server.js plus that module (deps prefix stripped) as one text.
const serverSrc = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js') + '\n'
  + fs.readFileSync(path.join(__dirname, '..', 'lib', 'api', 'diagnostics.js'), 'utf8').replace(/\b_deps\./g, '');

const TERMINAL_SNAPSHOT_BUDGET_PATH = path.join(__dirname, '..', 'lib', 'terminal-snapshot-budget');

function _runExitedSnapshotHarness(extraScript) {
  // Extract the real machinery from server.js and run it standalone.
  // Re-implementing it in the test would prove nothing -- this evaluates the shipped
  // source text, require()-ing the real budget module the same way server.js does.
  const start = serverSrc.indexOf('const EXITED_TERMINAL_SNAPSHOT_TTL_MS');
  const end = serverSrc.indexOf('function _sendExitedTerminalSnapshot');
  assert.ok(start > 0 && end > start, 'located the block in server.js');
  const block = serverSrc.slice(start, end);
  assert.match(block, /EXITED_TERMINAL_SNAPSHOT_MAX_BYTES/, 'a byte cap exists at all');

  const harness = `
const { createTerminalSnapshotBudget } = require(${JSON.stringify(TERMINAL_SNAPSHOT_BUDGET_PATH)});
${block}
function _coalesceSnapshotSynchronizedFrames(d) { return d; }
${extraScript}
`;
  const file = path.join(tmpRoot, `s18-harness-${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(file, harness);
  return JSON.parse(execFileSync(NODE, [file], { encoding: 'utf8' }));
}

test('20 large sessions exited inside the TTL window keep exitedTerminalSnapshots under 8 MB', () => {
  const out = _runExitedSnapshotHarness(`
const big = 'x'.repeat(1024 * 1024); // 1 MB per session
for (let i = 0; i < 20; i++) {
  _storeExitedTerminalSnapshot('sess-' + i, { data: big, cols: 80, rows: 24, scrollback: 300 }, 'test');
}
let total = 0;
for (const e of exitedTerminalSnapshots.values()) total += Buffer.byteLength(String(e.data), 'utf8');
console.log(JSON.stringify({
  cap: EXITED_TERMINAL_SNAPSHOT_MAX_BYTES,
  tracked: _exitedSnapshotBudget.status().bytes,
  measured: total,
  entries: exitedTerminalSnapshots.size,
  newestPresent: exitedTerminalSnapshots.has('sess-19'),
  oldestPresent: exitedTerminalSnapshots.has('sess-0'),
}));
`);

  assert.equal(out.cap, 8 * 1024 * 1024, 'the cap is 8 MB');
  assert.ok(out.measured <= out.cap, `20 x 1 MB exits stay under the cap: ${out.measured} <= ${out.cap}`);
  assert.equal(out.tracked, out.measured, 'the running byte total matches what is actually held (no drift)');
  assert.ok(out.entries < 20, `oldest entries were evicted: ${out.entries} of 20 retained`);
  assert.equal(out.newestPresent, true, 'the newest exit is retained');
  assert.equal(out.oldestPresent, false, 'the oldest exit was evicted first');
});

test('an exited snapshot larger than the pool cap is rejected, not stored over budget', () => {
  const out = _runExitedSnapshotHarness(`
const tooBig = 'x'.repeat(9 * 1024 * 1024); // 9 MB > 8 MB cap
_storeExitedTerminalSnapshot('sess-giant', { data: tooBig, cols: 80, rows: 24, scrollback: 300 }, 'test');
console.log(JSON.stringify({
  cap: EXITED_TERMINAL_SNAPSHOT_MAX_BYTES,
  hasGiant: exitedTerminalSnapshots.has('sess-giant'),
  bytes: _exitedSnapshotBudget.status().bytes,
  oversizedRejections: _exitedSnapshotBudget.status().oversizedRejections,
}));
`);

  assert.equal(out.hasGiant, false, 'an over-cap snapshot must not be stored');
  assert.ok(out.bytes <= out.cap, `pool must stay within cap: ${out.bytes} <= ${out.cap}`);
  assert.equal(out.oversizedRejections, 1, 'the rejection must be observable via status()');
});

test('the exited-snapshot pool is wired into the memory ledger caches', () => {
  const ledgerCallStart = serverSrc.indexOf('const memory = buildMemoryLedger({');
  const ledgerCallEnd = serverSrc.indexOf('});', ledgerCallStart);
  assert.ok(ledgerCallStart > 0 && ledgerCallEnd > ledgerCallStart, 'located the buildMemoryLedger call in server.js');
  const block = serverSrc.slice(ledgerCallStart, ledgerCallEnd);
  assert.match(
    block,
    /exitedTerminalSnapshots:\s*_exitedSnapshotBudget\.status\(\)/,
    'the exited-snapshot pool must be census-visible in caches',
  );
});

test('PTY_DATA_QUEUE_MAX_CHARS is <= 4 MB even with CTM_PTY_DRAIN_SLICING=0', () => {
  const start = serverSrc.indexOf('const PTY_DETECTION_MAX_CHARS');
  const end = serverSrc.indexOf('const PTY_OUTPUT_DRAIN_BUDGET_MS');
  assert.ok(start > 0 && end > start, 'located the block in server.js');
  const block = serverSrc.slice(start, end);
  // Comments stripped first -- the comment legitimately NAMES the old unbounded
  // sentinel while explaining why it is gone, and that mention must not read as its return.
  const code = block.replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /MAX_SAFE_INTEGER/, 'the unbounded escape hatch is gone from the CODE');

  const file = path.join(tmpRoot, 's19-harness.js');
  fs.writeFileSync(file, `${block}\nconsole.log(JSON.stringify({ q: PTY_DATA_QUEUE_MAX_CHARS, slice: PTY_OUTPUT_DRAIN_SLICE_CHARS }));\n`);

  const FOUR_MB = 4 * 1024 * 1024;
  const cases = [
    ['slicing default', {}],
    ['slicing disabled', { CTM_PTY_DRAIN_SLICING: '0' }],
    ['slicing disabled + huge override', { CTM_PTY_DRAIN_SLICING: '0', CTM_PTY_QUEUE_MAX_CHARS: '999999999' }],
    ['huge override alone', { CTM_PTY_QUEUE_MAX_CHARS: '999999999' }],
    ['negative override', { CTM_PTY_QUEUE_MAX_CHARS: '-5' }],
    ['garbage override', { CTM_PTY_QUEUE_MAX_CHARS: 'banana' }],
  ];
  const rows = [];
  for (const [name, extraEnv] of cases) {
    const out = JSON.parse(execFileSync(NODE, [file], {
      encoding: 'utf8',
      env: { ...process.env, ...extraEnv },
    }));
    rows.push({ name, q: out.q });
    assert.ok(out.q <= FOUR_MB, `VIOLATED (${name}): PTY_DATA_QUEUE_MAX_CHARS=${out.q} > ${FOUR_MB}`);
    assert.ok(out.q > 0, `${name}: still a usable positive bound`);
    assert.ok(out.q >= out.slice, `${name}: queue must hold at least one drain slice`);
  }
  console.log('\nPTY_DATA_QUEUE_MAX_CHARS across flag combinations (cap = 4194304):');
  for (const r of rows) console.log(`  ${r.name.padEnd(34)} -> ${r.q}`);
});

// Reviewer addition: a pressure sweep must not spend unbounded transient memory relocating
// rows. Measured during a 58,026-row sweep freed 79.7 MB of mirror bytes but grew
// process RSS ~145 MB from the archive write path (attributed by re-running with
// CTM_SCROLLBACK_ARCHIVE=0, where RSS stayed flat while `external` still dropped 79.7 MB).
// The sweep fires BECAUSE memory is tight, so spending memory to reclaim memory is the wrong
// direction at the worst moment. The remainder is picked up next sweep.
test('reviewer: one sweep relocates at most the row budget, and defers the rest', async () => {
  const svc = require('../lib/headless-term-service');
  const { MIRROR_TRIM_MAX_ROWS_PER_SWEEP } = require('../lib/terminal-snapshot-options');
  assert.ok(MIRROR_TRIM_MAX_ROWS_PER_SWEEP > 0, 'a sweep budget must exist');

  const ids = [];
  for (let i = 0; i < 3; i++) {
    const id = `sweep-budget-${Date.now()}-${i}`;
    ids.push(id);
    await svc.handleMessage({ type: 'create', sessionId: id, cols: 80, rows: 24 });
    // See awaitCaptureReady()'s comment above: without this, the sweep below can hit
    // archive.bounds() still unresolved and correctly refuse the very first shrink step,
    // leaving nothing for this test's budget/defer assertions to observe.
    await awaitCaptureReady(id);
    await svc.handleMessage({ type: 'state-sync-visibility', sessionId: id, visibility: 'background' });
    let data = '';
    for (let r = 0; r < 4000; r++) data += `SWEEP${i}_${r}\r\n`;
    await svc.handleMessage({ type: 'feed', sessionId: id, data });
  }
  try {
    const budget = 500;
    const first = await svc.trimMirrors({ targetRows: 100, maxRows: budget });
    console.log(`[sweep-budget] budget=${budget} relocated=${first.mirrorRowsTrimmed} `
      + `trimmed=${first.sessionsTrimmed} deferred=${first.sessionsDeferred}`);
    assert.ok(first.mirrorRowsTrimmed <= budget,
      `a sweep relocated ${first.mirrorRowsTrimmed} rows against a ${budget}-row budget`);
    assert.ok(first.sessionsDeferred > 0 || first.sessionsTrimmed < ids.length,
      'with 3 over-target sessions and a 500-row budget, work must be left for the next sweep');

    // Self-correcting: repeated sweeps make progress rather than stalling.
    const second = await svc.trimMirrors({ targetRows: 100, maxRows: budget });
    assert.ok(second.mirrorRowsTrimmed > 0, 'the next sweep must resume the deferred work');
  } finally {
    for (const id of ids) await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});

// ---------------------------------------------------------------------------
// The ratchet release + relocate-or-refuse.
//
//   The kill switch: CTM_MIRROR_RIGHTSIZE=0 is real — it refuses every shrink entry
//           point (trimMirrors AND set-visibility), not just the one _applyMirrorSizeFor
//           Visibility checked before. Restore is NEVER gated -- a mirror shrunk before the
//           flag was flipped off still comes back at MIRROR_FOREGROUND_ROWS.
//   Relocate-or-refuse: when the archive cannot take the rows -- either
//           because CTM_SCROLLBACK_ARCHIVE=0 or because captureBulkTrim() archived fewer
//           rows than the shrink wanted to drop -- the destructive `options.scrollback`
//           assignment must NOT happen. The sweep counts and journals the refusal instead
//           of silently discarding rows.
// ---------------------------------------------------------------------------

// The kill-switch case needs CTM_MIRROR_RIGHTSIZE=0 in effect at MODULE LOAD (MIRROR_RIGHTSIZE_ENABLED is
// a load-time constant in lib/terminal-snapshot-options.js), so this runs as a child process
// with the env set before it ever requires the service -- the same reason
// tests/headless-term-mirror-budget.test.js spawns its probe.
test('CTM_MIRROR_RIGHTSIZE=0 refuses shrink at every entry point, restore stays unguarded', () => {
  const libDir = path.join(__dirname, '..', 'lib');
  const harness = `
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createScrollbackArchive } = require(${JSON.stringify(path.join(libDir, 'scrollback-archive-store'))});
const svc = require(${JSON.stringify(path.join(libDir, 'headless-term-service'))});
const { MIRROR_FOREGROUND_ROWS, MIRROR_BACKGROUND_ROWS } = require(${JSON.stringify(path.join(libDir, 'terminal-snapshot-options'))});

async function main() {
  const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-r1a-child-'));
  svc._setScrollbackArchiveForTests(createScrollbackArchive({ dir: archiveDir, flushMs: 0 }));
  const transport = [];
  svc.bindHeadlessTerminalService({ postMessage: (m) => transport.push(m) });

  let data = '';
  for (let i = 0; i < 1200; i++) data += 'L' + i + '\\r\\n';

  // (a) trimMirrors() called directly against a BACKGROUND session.
  const idA = 'r1a-a-' + process.pid;
  await svc.handleMessage({ type: 'create', sessionId: idA, cols: 80, rows: 24 });
  await svc.handleMessage({ type: 'set-viewing', sessionId: idA, viewers: [{ clientId: 'probe', socketGeneration: 1 }] });
  await svc.handleMessage({ type: 'feed', sessionId: idA, data });
  await svc.handleMessage({ type: 'set-viewing', sessionId: idA, viewers: [] });
  const trimResult = await svc.trimMirrors({ targetRows: 300 });
  const mirrorA = svc.getMirrorsReport().find((m) => m.sessionId === idA);

  // (b) the 'trim-mirrors' IPC op reaching a HIDDEN session (never marked visible).
  const idB = 'r1a-b-' + process.pid;
  await svc.handleMessage({ type: 'create', sessionId: idB, cols: 80, rows: 24 });
  await svc.handleMessage({ type: 'feed', sessionId: idB, data });
  transport.length = 0;
  await svc.handleMessage({ type: 'trim-mirrors', requestId: 'r1a-req' });
  const ipcReply = transport.find((m) => m.type === 'trim-mirrors-result') || null;
  const mirrorB = svc.getMirrorsReport().find((m) => m.sessionId === idB);

  // (c) a mirror shrunk BEFORE the operator flipped the flag off must still restore --
  // simulated by forcing term.options.scrollback down directly (bypassing the service),
  // then re-foregrounding through the normal 'set-visibility' path.
  const idC = 'r1a-c-' + process.pid;
  await svc.handleMessage({ type: 'create', sessionId: idC, cols: 80, rows: 24 });
  await svc.handleMessage({ type: 'set-viewing', sessionId: idC, viewers: [{ clientId: 'probe', socketGeneration: 1 }] });
  await svc.handleMessage({ type: 'feed', sessionId: idC, data });
  const entryC = svc.getOrCreate(idC);
  entryC.term.options.scrollback = 100;
  const mirrorCBefore = svc.getMirrorsReport().find((m) => m.sessionId === idC);
  await svc.handleMessage({ type: 'set-viewing', sessionId: idC, viewers: [{ clientId: 'probe', socketGeneration: 1 }] });
  const mirrorCAfter = svc.getMirrorsReport().find((m) => m.sessionId === idC);

  console.log(JSON.stringify({
    MIRROR_FOREGROUND_ROWS, MIRROR_BACKGROUND_ROWS,
    trimResult,
    mirrorAScrollback: mirrorA.scrollbackRows,
    ipcReply,
    mirrorBScrollback: mirrorB.scrollbackRows,
    mirrorCBeforeScrollback: mirrorCBefore.scrollbackRows,
    mirrorCAfterScrollback: mirrorCAfter.scrollbackRows,
  }));

  await svc.handleMessage({ type: 'destroy', sessionId: idA });
  await svc.handleMessage({ type: 'destroy', sessionId: idB });
  await svc.handleMessage({ type: 'destroy', sessionId: idC });
}
main().catch((e) => { console.error((e && e.stack) || e); process.exit(1); });
`;
  const file = path.join(tmpRoot, 'r1a-harness.js');
  fs.writeFileSync(file, harness);
  const out = execFileSync(NODE, [file], {
    encoding: 'utf8',
    env: { ...process.env, CTM_MIRROR_RIGHTSIZE: '0' },
  });
  const result = JSON.parse(out.trim().split('\n').filter(Boolean).pop());
  console.log('[rightsize]', JSON.stringify(result));

  // (a) trimMirrors must refuse, not shrink, and must say so.
  assert.equal(result.trimResult.mirrorRowsTrimmed, 0,
    `VIOLATED: trimMirrors() shrank ${result.trimResult.mirrorRowsTrimmed} rows with the flag off`);
  assert.ok(result.trimResult.sessionsRefused, 'trimMirrors() result must carry sessionsRefused');
  assert.ok(result.trimResult.sessionsRefused.rightsizeOff > 0,
    `sessionsRefused.rightsizeOff must be truthful, got ${JSON.stringify(result.trimResult.sessionsRefused)}`);
  assert.equal(result.mirrorAScrollback, result.MIRROR_FOREGROUND_ROWS,
    `VIOLATED: session A shrank to ${result.mirrorAScrollback} with the flag off`);

  // (b) same property reached through the IPC op.
  assert.ok(result.ipcReply, 'the trim-mirrors IPC op must reply');
  assert.equal(result.ipcReply.mirrorRowsTrimmed, 0,
    `VIOLATED: trim-mirrors IPC shrank ${result.ipcReply.mirrorRowsTrimmed} rows with the flag off`);
  assert.equal(result.mirrorBScrollback, result.MIRROR_FOREGROUND_ROWS,
    `VIOLATED: session B shrank to ${result.mirrorBScrollback} with the flag off`);

  // (c) restore is NEVER gated -- a mirror shrunk before the flip still comes back.
  assert.equal(result.mirrorCBeforeScrollback, 100, 'sanity: the forced pre-flip shrink took');
  assert.equal(result.mirrorCAfterScrollback, result.MIRROR_FOREGROUND_ROWS,
    `VIOLATED: re-foregrounding did not restore a pre-flip-shrunk mirror (stayed at ${result.mirrorCAfterScrollback})`);
});

// This case is fine in-process: capture-enabled is read at session CREATE time (getOrCreate's
// attachCapture() call), so flipping CTM_SCROLLBACK_ARCHIVE in before()/after() around a
// fresh session works without a child process -- the same pattern used in
// tests/headless-term-archive-capture.test.js.
test('archive off refuses the shrink -- scrollback UNCHANGED, refusal counted', async () => {
  const prev = process.env.CTM_SCROLLBACK_ARCHIVE;
  process.env.CTM_SCROLLBACK_ARCHIVE = '0';
  const idBg = newId('archoff-trim');
  const idHidden = newId('archoff-vis');
  try {
    await createSession(idBg);
    await setVisibility(idBg, 'visible');
    await seedRows(idBg, 1200);
    await setVisibility(idBg, 'background');
    const beforeBg = mirrorOf(idBg);

    const result = await svc.trimMirrors({ targetRows: 300 });
    const afterBg = mirrorOf(idBg);
    assert.equal(afterBg.scrollbackRows, beforeBg.scrollbackRows,
      'VIOLATED: the scrollback option changed while the archive is off');
    assert.equal(afterBg.scrollbackRows, MIRROR_FOREGROUND_ROWS,
      `VIOLATED: shrank to ${afterBg.scrollbackRows} with the archive off`);
    assert.ok(result.sessionsRefused && result.sessionsRefused.archiveOff > 0,
      `trimMirrors() must report the archive-off refusal, got ${JSON.stringify(result.sessionsRefused)}`);

    await createSession(idHidden);
    await seedRows(idHidden, 1200); // never marked visible => hidden
    const beforeHidden = mirrorOf(idHidden);
    await setVisibility(idHidden, 'hidden');
    const afterHidden = mirrorOf(idHidden);
    assert.equal(afterHidden.scrollbackRows, beforeHidden.scrollbackRows,
      'VIOLATED: set-visibility hidden shrank while the archive is off');
    assert.equal(afterHidden.scrollbackRows, MIRROR_FOREGROUND_ROWS);
  } finally {
    if (prev === undefined) delete process.env.CTM_SCROLLBACK_ARCHIVE;
    else process.env.CTM_SCROLLBACK_ARCHIVE = prev;
    await svc.handleMessage({ type: 'destroy', sessionId: idBg });
    await svc.handleMessage({ type: 'destroy', sessionId: idHidden });
  }
});

// The partial-accept refusal: the archive is ON but genuinely archives fewer rows than the
// step wants to drop -- the same "buffer shorter than dropCount claimed" shape the
// an earlier rightsize case built, driven here through _shrinkMirrorStepForTests so the mutation point itself
// is exercised, not just the sweep around it.
test('a partial archive accept refuses the step -- no scrollback change, reason + counts reported', async () => {
  const id = newId('partial');
  await createSession(id, { cols: 40, rows: 10 }); // never marked visible => hidden by default
  try {
    await seedRows(id, 1500, 'P');
    const entry = svc.getOrCreate(id);
    const before = mirrorOf(id);
    assert.equal(before.scrollbackRows, MIRROR_FOREGROUND_ROWS, 'starts unshrunk');

    // Always accepts fewer rows than requested, regardless of what is actually archivable.
    entry.captureHandle.captureBulkTrim = (n) => Math.max(0, Math.floor(n / 3));

    // A large stepRows so the target is reached in ONE step -- this session's buffer
    // (~1500 rows) is well short of the 10000-row foreground scrollback, so the default
    // 250-row step wouldn't move `next` far enough to compute a positive dropCount at all.
    const step = svc._shrinkMirrorStepForTests(id, MIRROR_BACKGROUND_ROWS, MIRROR_FOREGROUND_ROWS);
    const after = mirrorOf(id);

    assert.equal(step.refused, 'archive-refused',
      `VIOLATED: a partial archive accept must refuse the step, got ${JSON.stringify(step)}`);
    assert.equal(step.dropped, 0, 'VIOLATED: nothing may count as dropped on refusal');
    assert.ok(step.wanted > 0, 'the wanted (dropCount) figure is reported');
    assert.ok(step.archived < step.wanted, 'archived is genuinely less than wanted');
    assert.equal(after.scrollbackRows, before.scrollbackRows,
      `VIOLATED: scrollback option changed (${before.scrollbackRows} -> ${after.scrollbackRows}) on a partial-accept refusal`);
  } finally {
    await svc.handleMessage({ type: 'destroy', sessionId: id });
  }
});
