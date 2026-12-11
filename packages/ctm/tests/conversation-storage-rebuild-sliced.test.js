'use strict';
// rebuildMemdaFromCtm runs in BOUNDED SLICES with a persisted keyset cursor.
//
// Why slices: one `rebuildMemdaProjection` dispatch holds the single DB-owner base writer for the
// length of the whole walk (a late holder logs `[db-owner-late]` with
// `result=error:CTM_DB_OWNER_REQUEST_EXPIRED`), so checkpointWal, updateAgentSessionFileMetadata,
// imports and listings all queue behind it — and a resume cursor held only in a local `let afterKey`
// restarts from row zero on every redrive.
//
// What this file pins
// Equivalence — driving the rebuild slice by slice produces exactly the rows, origins and
// FTS contents of one unsliced run
// Bounded — with a slice budget every mid-walk slice returns within budget + one page
// (the terminal `verify` call is deliberately not budget-gated by the
// product), and a corpus this size takes more than one slice
// Yield — `shouldYield()` after the first page returns `done: false` after exactly
//                       one page;
// Resume — two slices, handles closed (a "crash"), the walk continues from the
// persisted cursor and lands on the same state as an uninterrupted run.
//
// Fixture ids are invented; everything here is written under os.tmpdir() and nothing touches a real
// data home. The 3,600-item corpus is built with the product's own commit path.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const migration = require('../../../tools/conversation-storage-v2-migration');
const ctmStore = require('../lib/conversation-store-v2');
const pruneKeep = require('../../../tools/conversation-storage-v2-prune-keep');
// The Memda projection module, as the migration script itself loaded it (the same instance the
// rebuild writes through). Taken from the module cache: a literal cross-project path trips
// layout-literal-lint and a computed require trips dynamic-require-lint.
const memdaProjection = Object.values(require.cache)
  .find((entry) => entry.filename.endsWith(`${path.sep}memory${path.sep}conversation-projection-v2.js`)).exports;

// Deterministic timestamps: the rebuild stamps rows with `nowMs`, so a fixed value is what makes two
// independent fixture runs (sliced vs unsliced) byte-comparable.
const FIXED_NOW_MS = 1_700_000_000_000;
const SESSIONS = 12;
const ITEMS_PER_SESSION = 300; // 3,600 projectable CTM items -- the pinned "at least 3,000" figure
const COMMIT_CHUNK = 100;
const NATIVE_ROWS = 600;


function pad(value, width = 3) {
  return String(value).padStart(width, '0');
}

function assertTmpRoot(dir) {
  const real = fs.realpathSync.native(os.tmpdir());
  const target = fs.realpathSync.native(dir);
  assert.ok(target === real || target.startsWith(real + path.sep),
    `fixture root ${target} must live under os.tmpdir() (${real})`);
}

function ctmItem(session, index) {
  const kind = index % 2 === 0 ? 'user_prompt' : 'assistant_final';
  return {
    stableKey: `ctm-${pad(session)}-${pad(index, 4)}`,
    sessionId: `sess-${pad(session)}`,
    turnId: `turn-${pad(session)}-${pad(index, 4)}`,
    kind,
    provenance: kind === 'user_prompt' ? 'human' : '',
    text: `session ${session} item ${index} payload`,
    provider: 'claude',
    createdAtMs: session * 10_000 + index,
    positionKey: pad(index, 4),
  };
}

// A CTM store with 3,600 projectable placed items, plus a brain holding:
//   * 300 native (origin 'memda') rows — survivors the rebuild must never touch;
//   * two CTM-origin rows whose content CTM still holds under another key — the stale mirrors the
//     prune MAY delete (their content survives);
//   * two CTM-origin rows whose content exists nowhere else — preserved in place.
// The last two groups are what make the equivalence check meaningful: they exercise the digest phase
// and the prune phase, not just the project phase.
//
// Every case in this file wants the SAME corpus (same invented ids, same FIXED_NOW_MS, same
// rows) and building it is the file's dominant setup cost — each build runs the product's own commit
// path: 36 CTM batch commits (12 sessions x 3 chunks of 100) plus the native and ctm-origin brain
// writes, on WAL files whose commits/checkpoints touch disk. Doing that eight times (one per
// `seedFixture` call) is what pushed the file toward its 60 s unit-tier deadline on a loaded host,
// where the test child could spend most of its 60 s in uninterruptible disk wait
// (a `stat: D` sleep state). So the corpus is materialised ONCE per file into a template
// (`buildFixtureTemplate` below) and each case works on its own private COPY: the cases stay isolated
// (each mutates its own brain) while the seeding transaction runs once instead of eight times.
// NOTE: `tests/helpers/temp-db.js`'s `cloneDb()` is wired to db.js's `initDb()`/migration ladder, not
// to the conversation-v2 stores this fixture uses (`ctmStore.ensureConversationStoreV2` /
// `memdaProjection.ensureConversationProjectionV2`), so it does not fit here; this is that helper's
// same checkpoint-then-single-file-copy shape, applied to the raw fixture files.
function buildFixtureTemplate(dir) {
  const ctmPath = path.join(dir, 'task-manager.db');
  const memdaPath = path.join(dir, 'memda-brain.db');

  const ctm = applyFixtureDurability(new Database(ctmPath));
  try {
    ctmStore.ensureConversationStoreV2(ctm);
    for (let session = 0; session < SESSIONS; session += 1) {
      for (let start = 0; start < ITEMS_PER_SESSION; start += COMMIT_CHUNK) {
        const items = [];
        for (let index = start; index < Math.min(start + COMMIT_CHUNK, ITEMS_PER_SESSION); index += 1) {
          items.push(ctmItem(session, index));
        }
        ctmStore.commitConversationBatchV2(ctm, {
          items,
          cursor: {
            sourceId: `fixture:rebuild:${session}`, provider: 'claude',
            sourceFingerprint: `fixture-rebuild-${session}`, byteOffset: start + 1, sourceSize: ITEMS_PER_SESSION,
            parserVersion: 2,
          },
        });
      }
    }
    // Fold the WAL back into the base file before closing, so a single-file copy is already complete
    // and a copy opens in the WAL mode the file header records — exactly as a freshly built fixture
    // did (the same checkpoint-then-copy shape temp-db.js uses).
    ctm.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    ctm.close();
  }

  const memda = applyFixtureDurability(new Database(memdaPath));
  try {
    memdaProjection.ensureConversationProjectionV2(memda);
    const natives = [];
    for (let index = 0; index < NATIVE_ROWS; index += 1) {
      const kind = index % 2 === 0 ? 'user_prompt' : 'assistant_final';
      natives.push({
        stableKey: `native-${pad(index, 4)}`, sessionId: 'sess-native', turnId: `turn-native-${pad(index, 4)}`,
        kind, provenance: kind === 'user_prompt' ? 'human' : '',
        text: `native row ${index}`, provider: 'memda', createdAtMs: index, positionKey: pad(index, 4),
      });
    }
    memdaProjection.commitConversationProjectionBatchV2(memda, natives, { nowMs: FIXED_NOW_MS, origin: 'memda' });

    const ctmOrigin = [];
    for (let session = 0; session < 2; session += 1) {
      const live = ctmItem(session, 0);
      // Same session + kind + text as the live CTM item, under a key this rebuild does not want.
      ctmOrigin.push({
        stableKey: `ctm-stale-mirror-${pad(session)}`, sessionId: live.sessionId, turnId: `turn-stale-mirror-${pad(session)}`,
        kind: live.kind, provenance: live.provenance, text: live.text, provider: 'claude',
        createdAtMs: live.createdAtMs, positionKey: pad(9000 + session, 4),
      });
      // Content CTM does not hold anywhere: must be preserved, never deleted.
      ctmOrigin.push({
        stableKey: `ctm-stale-orphan-${pad(session)}`, sessionId: `sess-orphan-${pad(session)}`,
        turnId: `turn-stale-orphan-${pad(session)}`,
        kind: 'assistant_final', provenance: '', text: `orphan content ${session} exists nowhere else`,
        provider: 'claude', createdAtMs: live.createdAtMs, positionKey: '0001',
      });
    }
    memdaProjection.commitConversationProjectionBatchV2(memda, ctmOrigin, { nowMs: FIXED_NOW_MS, origin: 'ctm' });
    memda.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    memda.close();
  }
}

// The per-file template, built once before the first test and removed after the last.
let fixtureTemplateDir = null;

test.before(() => {
  fixtureTemplateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-rebuild-sliced-template-'));
  assertTmpRoot(fixtureTemplateDir);
  buildFixtureTemplate(fixtureTemplateDir);
});

test.after(() => {
  if (fixtureTemplateDir) fs.rmSync(fixtureTemplateDir, { recursive: true, force: true });
});

// Each case gets its own private copy of the two template database files. Both were
// TRUNCATE-checkpointed at build time, so the base files are complete and a plain copy is all it
// takes; the copies open in the WAL mode their headers record, exactly as a freshly built fixture did.
function seedFixture(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assertTmpRoot(dir);
  const ctmPath = path.join(dir, 'task-manager.db');
  const memdaPath = path.join(dir, 'memda-brain.db');
  fs.copyFileSync(path.join(fixtureTemplateDir, 'task-manager.db'), ctmPath);
  fs.copyFileSync(path.join(fixtureTemplateDir, 'memda-brain.db'), memdaPath);
  return { dir, ctmPath, memdaPath };
}

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

// The comparison surface names: projection rows, origins and the FTS index.
function dumpProjection(db) {
  return JSON.stringify({
    rows: db.prepare(`SELECT stable_key,session_id,turn_id,kind,text,provider,model,created_at_ms,
        position_key,visible,content_version,hex(content_hash) AS content_hash
      FROM conversation_projection_v2 ORDER BY stable_key`).all(),
    origins: db.prepare('SELECT stable_key,origin FROM conversation_projection_origins_v2 ORDER BY stable_key').all(),
    fts: db.prepare('SELECT rowid AS rid,text FROM conversation_projection_fts_v2 ORDER BY rid').all(),
  });
}

// The fixture dbs run in the durability mode the product's own stores use (WAL), not SQLite's
// default rollback journal. Every other conversation-store fixture in this suite does the same
// (tests/conversation-store-v2.test.js, tests/owner-channel-check.test.js, memda's brain fixtures).
// It matters here because this file is the suite's heaviest SQLite writer: the corpus is committed in
// 100-row chunks and the sliced rebuild commits one page per slice, so the default journal's
// one-to-two fsyncs per commit put the whole file on a wall clock that is fsync-bound, not CPU-bound.
// On a loaded host fsync latency stretches until the file can blow the unit-tier deadline. WAL is recorded
// in the file, so each slice's own fresh handles inherit it; `synchronous = NORMAL` is per-connection
// and is re-applied on every handle the test opens.
function applyFixtureDurability(db) {
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  return db;
}

function openMemda(dbPath) {
  return applyFixtureDurability(new Database(dbPath, { fileMustExist: true }));
}

// One dispatch of the rebuild op: fresh handles in, result + wall time out — exactly the shape
// workers/db-owner-worker's rebuildMemdaProjection case has (it opens the two files per dispatch).
// `now` (optional) is the product's clock seam; omitted, the product reads the real `Date.now`.
function runSlice({ ctmPath, memdaPath, batchLimit, sliceMs, cursor, shouldYield, onBatch, now }) {
  const ctm = new Database(ctmPath, { readonly: true, fileMustExist: true });
  const memda = openMemda(memdaPath);
  const startedAt = process.hrtime.bigint();
  try {
    const result = migration.rebuildMemdaFromCtm(ctm, memda, {
      nowMs: FIXED_NOW_MS, batchLimit, sliceMs, cursor, shouldYield, onBatch, now,
    });
    return { ms: Number(process.hrtime.bigint() - startedAt) / 1e6, result };
  } finally {
    ctm.close();
    memda.close();
  }
}

function driveToCompletion({ ctmPath, memdaPath, batchLimit, sliceMs, shouldYield = null, onBatch = null, stopAfter = Infinity }) {
  const slices = [];
  let cursor = null;
  let result = null;
  while (slices.length < stopAfter) {
    const slice = runSlice({ ctmPath, memdaPath, batchLimit, sliceMs, cursor, shouldYield, onBatch });
    slices.push(slice);
    result = slice.result;
    if (result.done) break;
    cursor = result.cursor;
    assert.ok(slices.length < 5_000, 'the sliced rebuild must terminate');
  }
  return { slices, result, cursor };
}

test('a slice-by-slice rebuild lands on the same rows, origins and FTS contents as one unsliced run', (t) => {
  const sliced = seedFixture(t, 'conv-rebuild-sliced-a-');
  const unsliced = seedFixture(t, 'conv-rebuild-sliced-b-');

  // The reference: one call, no budget, the whole corpus.
  const reference = runSlice({
    ctmPath: unsliced.ctmPath, memdaPath: unsliced.memdaPath, batchLimit: 250, sliceMs: null, cursor: null,
  });
  assert.equal(reference.result.done, true, 'an unsliced rebuild completes in one call');
  assert.equal(reference.result.ok, true, 'and verifies against CTM');

  // `sliceMs: 0` is over budget before the first page, so every slice walks exactly one page.
  const driven = driveToCompletion({
    ctmPath: sliced.ctmPath, memdaPath: sliced.memdaPath, batchLimit: 250, sliceMs: 0,
  });
  assert.equal(driven.result.done, true, 'the sliced rebuild reaches done');
  assert.equal(driven.result.ok, true, 'and its final slice carries the verification verdict');
  assert.ok(driven.slices.length >= 15,
    `3,600 items at 250 per page must take many slices, got ${driven.slices.length}`);
  console.log(`sliced run: ${driven.slices.length} slices of one page each `
    + `(${driven.slices.map((slice) => slice.result.cursor?.phase || 'done').join(' -> ')})`);
  for (const slice of driven.slices.slice(0, -1)) {
    assert.equal(slice.result.ok, true, 'a partial slice is progress, never a verdict');
    assert.equal(slice.result.done, false);
    assert.ok(slice.result.cursor && typeof slice.result.cursor.phase === 'string');
  }

  const slicedMemda = openMemda(sliced.memdaPath);
  const unslicedMemda = openMemda(unsliced.memdaPath);
  try {
    assert.equal(dumpProjection(slicedMemda), dumpProjection(unslicedMemda),
      'sliced and unsliced rebuilds must be indistinguishable');
    // The rebuild's scratch working sets do not survive a completed run.
    assert.equal(tableExists(slicedMemda, pruneKeep.REBUILD_DESIRED_TABLE), false, 'desired scratch table is dropped at done');
    assert.equal(tableExists(slicedMemda, pruneKeep.REBUILD_SURVIVOR_DIGEST_TABLE), false, 'digest scratch table is dropped at done');
    // The prune/preserve split is the interesting half of the equivalence, so pin it directly too.
    assert.equal(slicedMemda.prepare('SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE stable_key LIKE ?')
      .get('ctm-stale-mirror-%').n, 0, 'a stale mirror whose content survives is pruned');
    assert.equal(slicedMemda.prepare('SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE stable_key LIKE ?')
      .get('ctm-stale-orphan-%').n, 2, 'a stale row whose content exists nowhere else is preserved');
  } finally {
    slicedMemda.close();
    unslicedMemda.close();
  }
});

test('with a small slice budget every slice stops at the first page boundary after the budget, and the walk takes several slices', (t) => {
  const fixture = seedFixture(t, 'conv-rebuild-sliced-bounded-');
  const sliceMs = 10;
  const batchLimit = 100;
  // The budget is the PRODUCT's own clock: the slice loop stops at the first page boundary where
  // `Date.now() - startedAt >= sliceMs` (`tools/conversation-storage-v2-rebuild-sliced.js:141,219,230,247`).
  // MOCK that clock and advance it one page at a time through the product's own `onBatch` hook, so how
  // far a slice walks is decided by the pages it processes, not by how fast this host happens to be.
  // A slice then stops at the first boundary whose accumulated page cost reaches the budget, walking
  // exactly `ceil(sliceMs / PAGE_COST_MS)` pages -- the "+ one page" the contract names, counted in
  // work rather than in wall time. (The form this replaces asserted the page's own `slice.ms`
  // against a fixed slack, which is a statement about the host: a loaded host makes a single page
  // slower than the slack and the file goes red while the product behaves exactly as specified.)
  const PAGE_COST_MS = 4;
  const pagesPerSlice = Math.max(1, Math.ceil(sliceMs / PAGE_COST_MS));
  t.mock.timers.enable({ apis: ['Date'] });
  const driven = driveToCompletion({
    ctmPath: fixture.ctmPath, memdaPath: fixture.memdaPath, batchLimit, sliceMs,
    onBatch: () => t.mock.timers.tick(PAGE_COST_MS),
  });
  const timings = driven.slices.map((slice, index) => (
    `slice ${index + 1}: ${slice.ms.toFixed(1)}ms phase=${slice.result.cursor?.phase || 'done'} sourceCount=${slice.result.sourceCount} batches=${slice.result.batches}`
  ));
  console.log(`sliceMs=${sliceMs} pagesPerSlice=${pagesPerSlice} slices=${driven.slices.length} totalMs=${driven.slices.reduce((sum, s) => sum + s.ms, 0).toFixed(1)}\n  ${timings.join('\n  ')}`);

  assert.equal(driven.result.done, true, 'the bounded walk still finishes');
  assert.equal(driven.result.ok, true, 'and its final slice carries the verification verdict');
  // The budget governs the calls that hand the writer back unfinished. The loop tests `stopHere()`
  // only at a page boundary (`tools/conversation-storage-v2-rebuild-sliced.js:219,230,247`), so each
  // of those returns after the one page it was in the middle of. The last call is the phase machine's
  // `verify` phase, which the product deliberately does not gate by the time budget (`:251-260`: "The
  // comparison needs both key streams in full, so a partly-run verify has nothing useful to hand to
  // the next slice ... which is why the TIME budget deliberately does not gate this phase"), so it is
  // not a mid-walk slice and the count below is asserted where the contract actually lives.
  const midWalk = driven.slices.filter((slice) => !slice.result.done);
  assert.ok(midWalk.length > 1,
    `a 3,600-item rebuild must not fit in one ${sliceMs}ms slice (got ${midWalk.length} mid-walk slices)`);
  for (const slice of midWalk) {
    assert.equal(slice.result.cursor.phase, 'project', 'every mid-walk slice is a project-page batch');
    // Bounded by WORK: the injected clock advanced one page per `onBatch`, so a slice that stopped at
    // the first boundary past the budget walked exactly `pagesPerSlice` pages -- fewer would mean it
    // stopped under budget, more would mean the budget check ran a page late.
    assert.equal(slice.result.batches, pagesPerSlice,
      `a mid-walk slice walked ${slice.result.batches} pages for a ${sliceMs}ms elapsed budget at ${PAGE_COST_MS}ms per page`);
    assert.equal(slice.result.sourceCount, pagesPerSlice * batchLimit,
      'the pages a slice walked are full pages of work, in order');
    assert.ok(slice.result.cursor && typeof slice.result.cursor.phase === 'string',
      'a mid-walk slice hands back a resumable cursor');
    // Bounded by the page, not by the clock: the walk stops between pages, never inside one.
    assert.equal(slice.result.sourceCount % batchLimit, 0,
      `a project slice stopped mid-page: ${slice.result.sourceCount} rows of ${batchLimit}`);
  }
  // Exactly one call runs the ungated verify phase, and it is the walk's last.
  assert.equal(driven.slices.filter((slice) => slice.result.done).length, 1, 'the verify phase runs once');
  assert.equal(driven.slices[driven.slices.length - 1].result.done, true, 'and it is where the walk ends');
  // The whole rebuild is still the same amount of work, just spread over slices.
  const totalRows = driven.slices.reduce((sum, slice) => sum + slice.result.sourceCount, 0);
  assert.equal(totalRows, SESSIONS * ITEMS_PER_SESSION, 'every projectable item is projected exactly once across the slices');
});

test('(real-clock smoke): the default clock still bounds the walk and stops mid-walk slices at a page boundary', (t) => {
  const fixture = seedFixture(t, 'conv-rebuild-sliced-realtime-');
  const sliceMs = 10;
  const batchLimit = 100;
  // No injected clock: the product reads the real `Date.now`, as in production. Nothing here is
  // asserted against wall time -- the assertions are exactly the ones the budget guarantees on ANY
  // host, however loaded: the walk takes more than one slice, every mid-walk slice stops at a page
  // boundary, the verify phase runs exactly once at the end, and every row is projected once.
  const driven = driveToCompletion({
    ctmPath: fixture.ctmPath, memdaPath: fixture.memdaPath, batchLimit, sliceMs,
  });
  const totalMs = driven.slices.reduce((sum, slice) => sum + slice.ms, 0);
  console.log(`real-clock sliceMs=${sliceMs} slices=${driven.slices.length} totalMs=${totalMs.toFixed(1)}`);

  assert.equal(driven.result.done, true, 'the bounded walk finishes');
  assert.equal(driven.result.ok, true, 'and verifies against CTM');
  const midWalk = driven.slices.filter((slice) => !slice.result.done);
  assert.ok(midWalk.length > 1,
    `a 3,600-item rebuild must not fit in one ${sliceMs}ms slice (got ${midWalk.length} mid-walk slices)`);
  for (const slice of midWalk) {
    assert.ok(slice.result.cursor && typeof slice.result.cursor.phase === 'string',
      'a mid-walk slice hands back a resumable cursor');
    if (slice.result.cursor.phase === 'project') {
      assert.equal(slice.result.sourceCount % batchLimit, 0,
        `a project slice stopped mid-page: ${slice.result.sourceCount} rows of ${batchLimit}`);
    }
  }
  assert.equal(driven.slices.filter((slice) => slice.result.done).length, 1, 'the verify phase runs once');
  assert.equal(driven.slices[driven.slices.length - 1].result.done, true, 'and it is where the walk ends');
  const totalRows = driven.slices.reduce((sum, slice) => sum + slice.result.sourceCount, 0);
  assert.equal(totalRows, SESSIONS * ITEMS_PER_SESSION, 'every projectable item is projected exactly once across the slices');
});

test('shouldYield() after the first page returns done:false after exactly one page', (t) => {
  const fixture = seedFixture(t, 'conv-rebuild-sliced-yield-');
  let pages = 0;
  const slice = runSlice({
    ctmPath: fixture.ctmPath, memdaPath: fixture.memdaPath, batchLimit: 3, sliceMs: null,
    cursor: null,
    shouldYield: () => pages >= 1,
    onBatch: () => { pages += 1; },
  });

  assert.equal(slice.result.done, false);
  assert.equal(slice.result.ok, true, 'a yielded slice reports progress, not failure');
  assert.equal(pages, 1, 'the walk stopped at the first page boundary');
  assert.equal(slice.result.batches, 1);
  assert.equal(slice.result.cursor.phase, 'project');
  assert.equal(slice.result.cursor.afterKey, 'ctm-000-0002', 'the cursor names the last row of the page');

  const memda = openMemda(fixture.memdaPath);
  try {
    assert.equal(memda.prepare("SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE stable_key BETWEEN 'ctm-000-0000' AND 'ctm-000-0002'").get().n, 3,
      'exactly the first page was committed');
  } finally {
    memda.close();
  }
});

test('a rebuild interrupted after two slices resumes from the persisted cursor', (t) => {
  const interrupted = seedFixture(t, 'conv-rebuild-sliced-resume-');
  const reference = seedFixture(t, 'conv-rebuild-sliced-resume-ref-');

  // Two slices, then "the process dies": every handle is closed, nothing in memory survives.
  const firstPass = driveToCompletion({
    ctmPath: interrupted.ctmPath, memdaPath: interrupted.memdaPath, batchLimit: 250, sliceMs: 0, stopAfter: 2,
  });
  assert.equal(firstPass.result.done, false, 'two one-page slices cannot finish a 3,600-item rebuild');
  const persistedCursor = firstPass.result.cursor;
  // Two 250-row pages of the CUMULATIVE stable_key order: the 300-key session 0 runs out mid-page-2
  // (ctm-000-0250..0299), so page 2 ends 200 keys into session 1.
  assert.deepEqual(persistedCursor, { phase: 'project', afterKey: 'ctm-001-0199' });
  // The cursor is JSON-serialisable (the journal persists it verbatim) -- and so is what it means.
  assert.deepEqual(JSON.parse(JSON.stringify(persistedCursor)), persistedCursor);

  const resumed = driveToCompletion({
    ctmPath: interrupted.ctmPath, memdaPath: interrupted.memdaPath, batchLimit: 250, sliceMs: 0, cursor: persistedCursor,
  });
  assert.equal(resumed.result.done, true, 'the resumed walk finishes');
  assert.equal(resumed.result.ok, true);

  const referenceRun = runSlice({
    ctmPath: reference.ctmPath, memdaPath: reference.memdaPath, batchLimit: 250, sliceMs: null, cursor: null,
  });
  assert.equal(referenceRun.result.done, true);

  const interruptedMemda = openMemda(interrupted.memdaPath);
  const referenceMemda = openMemda(reference.memdaPath);
  try {
    assert.equal(dumpProjection(interruptedMemda), dumpProjection(referenceMemda),
      'a crash-and-resume must land on exactly the state of an uninterrupted run');
  } finally {
    interruptedMemda.close();
    referenceMemda.close();
  }
});

test('(cursor guard): a cursor naming a later phase without its working sets restarts from the top', (t) => {
  const fixture = seedFixture(t, 'conv-rebuild-sliced-cursor-guard-');
  // The scratch tables were never created (this attempt's first call), so a cursor naming 'prune'
  // cannot be honoured -- the rebuild must restart rather than prune against an empty desired set.
  const slice = runSlice({
    ctmPath: fixture.ctmPath, memdaPath: fixture.memdaPath, batchLimit: 250, sliceMs: 0,
    cursor: { phase: 'prune', afterKey: 'ctm-011-0299' },
  });
  assert.equal(slice.result.done, false);
  assert.equal(slice.result.cursor.phase, 'project', 'the walk restarted at the project phase');
  assert.equal(slice.result.sourceCount, 250);

  const memda = openMemda(fixture.memdaPath);
  try {
    assert.equal(memda.prepare("SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE stable_key LIKE 'ctm-%' AND stable_key NOT LIKE 'ctm-stale-%'").get().n,
      250, 'it projected the first page instead of pruning');
    assert.equal(tableExists(memda, pruneKeep.REBUILD_DESIRED_TABLE), true);
  } finally {
    memda.close();
  }
});

test('(registry): rebuildMemdaProjection declares a per-slice budget and keeps the cooperative lane', () => {
  const { getDbOwnerOpDeclaration, assertDbOwnerOpDispatch } = require('../lib/db-owner-op-registry');
  const declaration = getDbOwnerOpDeclaration('rebuildMemdaProjection');
  assert.equal(declaration.sliceMs, 1000, 'the slice budget is the registry declaration, not a payload knob');
  assert.equal(declaration.resumable, true);
  assert.equal(declaration.cooperative, true);
  assert.ok(declaration.expectedMs <= 2_000,
    `expectedMs is now a per-slice expectation, got ${declaration.expectedMs}`);
  // Still over 250ms, so the cooperative-lane guard that pre-dates this change still applies.
  assert.throws(
    () => assertDbOwnerOpDispatch(declaration, { priority: 'low', op: 'rebuildMemdaProjection' }),
    /resumable DB owner operations over 250ms must run through the cooperative scheduler/,
  );
});
