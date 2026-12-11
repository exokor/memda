'use strict';

//
// The HONEST EM meter. An EM once rewrote repo files from its own session
// with `python3 - <<'EOF' … open(p,'w').write(s) … EOF`, no classifier called that an edit, and the
// board's `em_edits_today` was the literal `null` (board.js:805). This file pins the three fixes:
//
//   * the interpreter-heredoc write rule (`packages/shared/lead-work-class.js#EDIT_INTERP_RE`): the
//     repro's commands classify `edit`, a scratchpad-only heredoc does not, and neither does a
//     read-only script or a plain `python3 script.py`;
//   * `em_edits_today` on the board is the EM's edit-class count for the UTC day (null until
//     one), and a TL / plain lead's edit-class calls move no EM count;
//   * `rehydrateEmLaneWork(rows)` replays today's diagnostic rows into the counters: after a
//     simulated restart (`_resetForTests()` + rehydrate) the board reads the pre-restart counts, a
//     second rehydrate does not double them, and a yesterday row is ignored.
//
// A follow-up wires
// that durability up, and the last three suites here are its evidence: the WRITER the board path now
// falls back to (`addSessionDiagnostic`), the LAZY per-id replay the first read of an id performs
// (`listSessionDiagnostics`), the load-time bound that stops a row this process wrote from being
// replayed twice, and the REPORT-not-throw disposition of a dead reader or writer. Both halves are
// driven through an injected fake db module that mirrors the real store's row shape.
//
// Tier: unit. No port, no child process, no process.env write — the program store is an in-memory
// better-sqlite3 handle (the same shape tests/program-board.test.js builds) and the program role is
// the injected reader.

const assert = require('node:assert/strict');
const { test, describe, after } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
// The project directory comes from the tree's own layout table (never a hardcoded project-dir
// literal — tools/layout-literal-lint.js), so the repro fixture keeps its shape in the OSS export too.
const { projectDirs } = require('../../../tools/lib-repo-layout');
const CTM_DIR = projectDirs().ctm;
const { classifyToolCall } = require('@memda/shared/lead-work-class');
const { noteLeadWork, _resetForTest: resetNoticeState } = require('../lib/session-create/worker-notices');
const {
  noteEmEdit,
  emEditsTodayFor,
  noteEmEditForToolCall,
  rehydrateEmLaneWork,
  noteEmLaneWork,
  emLaneWorkFor,
  MAX_ITEM_KEYS,
  _sizesForTests,
  _resetForTests,
} = require('../lib/program/em-lane-work');
const { buildBoard } = require('../lib/program/board');

const T0 = Date.parse('2026-11-19T12:00:00.000Z');
const EM = 'ctm-em-meter';
const TL = 'ctm-tl-meter';

const OPEN_DBS = [];
after(() => {
  for (const db of OPEN_DBS) db.close();
});

/** The minimal program world the board needs: one program whose EM is `em`, no lanes, no watches. */
function world({ em = EM } = {}) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = 'prg_meter';
  store.mutate('programCreate', {
    id: programId, slug: 'sa-meter', title: 'sa-meter', emCtmSessionId: em, charter: {}, createdAt: T0,
  });
  store.mutate('programMemberUpsert', { ctmSessionId: em, programId, role: 'em', ticketId: null, joinedAt: new Date(T0).toISOString() });
  return { db, programId, store };
}

/** The board read the `GET /api/programs/:id/board` route performs (no extra deps). */
function boardFor(w) {
  return buildBoard(w.db, w.programId, {});
}

/** The classifier-side reader seam every membership test uses: a role, or null for "no program". */
function roleDeps(role) {
  return { programContextFor: () => (role ? { programId: 'prg_meter', label: 'sa-meter', role, ticketId: null, laneSlug: null, charterRepos: [] } : null) };
}

// ── the repro's three commands classify `edit`; the three negatives do not ──────────────

describe('interpreter inline writes classify edit', () => {
  const POSITIVES = {
    'python3 heredoc rewriting a repo file': [
      "python3 - <<'EOF'",
      "p='plugins/relay/src/constants.js'",
      's=open(p).read()',
      "s=s.replace('a','b')",
      "open(p,'w').write(s)",
      'EOF',
    ].join('\n'),
    'python3 heredoc rewriting a second repo file': [
      "python3 - <<'EOF'",
      `p='${CTM_DIR}/lib/reach-links.js'`,
      's=open(p).read()',
      "open(p,'w').write(s)",
      'EOF',
    ].join('\n'),
    'node -e writeFileSync': 'node -e "require(\'fs\').writeFileSync(\'lib/x.js\',\'y\')"',
  };
  const NEGATIVES = {
    'heredoc writing only a scratchpad file': [
      "python3 - <<'EOF'",
      "open('/tmp/claude-1000/x/scratchpad/out.txt','w').write('x')",
      'EOF',
    ].join('\n'),
    'python3 -c printing': 'python3 -c "print(1)"',
    'python3 running a script file': 'python3 script.py',
  };

  for (const [name, command] of Object.entries(POSITIVES)) {
    test(`edit: ${name}`, () => {
      assert.equal(classifyToolCall({ tool_name: 'Bash', tool_input: { command } }), 'edit');
    });
  }
  for (const [name, command] of Object.entries(NEGATIVES)) {
    test(`not edit: ${name}`, () => {
      assert.notEqual(classifyToolCall({ tool_name: 'Bash', tool_input: { command } }), 'edit');
    });
  }

  test('a read-only heredoc (no write mode literal) and a lead-doc write are not edits', () => {
    assert.notEqual(classifyToolCall({ tool_name: 'Bash', tool_input: { command: "python3 - <<'EOF'\np='src/a.js'\nprint(open(p).read())\nEOF" } }), 'edit');
    // The Edit tool's own lead-doc exemption applies to the literal the write names.
    assert.notEqual(classifyToolCall({ tool_name: 'Bash', tool_input: { command: 'python3 -c "open(\'notes.md\',\'w\').write(\'x\')"' } }), 'edit');
  });
});

// ── The board reads the EM's edit count; a TL / plain lead moves none ──────────────────────

describe('em_edits_today is the EM\'s edit-class count for the UTC day', () => {
  test('null until the EM makes one, then the number of edit-class calls', () => {
    _resetForTests();
    resetNoticeState();
    const w = world();

    assert.equal(boardFor(w).em_edits_today, null, 'a program whose EM made no edit reads null');

    // The PostToolUse path: worker-notices classifies the call and hands the class here.
    noteLeadWork(EM, { promptId: 'p1', workClass: 'edit', programDeps: roleDeps('em') });
    noteLeadWork(EM, { promptId: 'p1', workClass: 'edit', programDeps: roleDeps('em') });
    assert.equal(boardFor(w).em_edits_today, 2);

    // A non-edit class never consults the program role, so it cannot move the meter.
    noteLeadWork(EM, { promptId: 'p1', workClass: 'read', programDeps: roleDeps('em') });
    assert.equal(boardFor(w).em_edits_today, 2);
    assert.equal(emEditsTodayFor(EM), 2);
    assert.equal(noteEmEdit(EM), 3, 'a direct bump is the same meter');
    assert.equal(boardFor(w).em_edits_today, 3);
  });

  test('a TL or plain lead making edit-class calls does not move any EM count', () => {
    _resetForTests();
    resetNoticeState();
    const w = world();

    noteLeadWork(TL, { promptId: 'p1', workClass: 'edit', programDeps: roleDeps('tl') });
    noteLeadWork('ctm-plain-lead', { promptId: 'p1', workClass: 'edit', programDeps: roleDeps(null) });
    assert.equal(noteEmEditForToolCall(TL, 'edit', roleDeps('tl')), false);
    assert.equal(noteEmEditForToolCall('ctm-plain-lead', 'edit', roleDeps(null)), false);

    assert.equal(emEditsTodayFor(EM), null, 'the EM meter is untouched');
    assert.equal(emEditsTodayFor(TL), null, 'a TL has no EM meter');
    assert.equal(boardFor(w).em_edits_today, null);
  });

  test('the count rolls over on the UTC day boundary (injected clock)', () => {
    _resetForTests();
    const day1 = Date.UTC(2026, 10, 19, 23, 59, 0);
    const day2 = day1 + 2 * 60 * 1000;
    noteEmEdit(EM, day1);
    noteEmEdit(EM, day1 + 1000);
    assert.equal(emEditsTodayFor(EM, day1 + 1000), 2);
    assert.equal(emEditsTodayFor(EM, day2), null, 'a new UTC day starts from nothing');
  });

  test('an unreadable program read records nothing and never throws', () => {
    _resetForTests();
    const throwing = { programContextFor: () => { throw new Error('program read failed'); } };
    assert.equal(noteEmEditForToolCall(EM, 'edit', throwing), false);
    assert.equal(emEditsTodayFor(EM), null);
  });
});

// ── Rehydrate rebuilds the counters from today's diagnostic rows, idempotently ────────────

describe('rehydrateEmLaneWork replays today\'s rows', () => {
  /** One diagnostic row as the recorder writes it (`_record`, kind 'em-lane-work'). */
  const row = (sessionId, kind, at) => ({ session_id: sessionId, payload: { kind }, at });

  test('counts survive a simulated restart, and a second rehydrate does not double them', () => {
    _resetForTests();
    const w = world();
    const at = Date.now();

    // The process BEFORE the restart: one delegation, one landing, two edits.
    noteEmLaneWork(EM, 'delegation', at);
    noteEmLaneWork(EM, 'landing', at);
    noteEmEdit(EM, at);
    noteEmEdit(EM, at);
    const before = boardFor(w);
    assert.deepEqual(
      { decomp: before.em_lane_work.delegations, landings: before.em_lane_work.landings, edits: before.em_edits_today },
      { decomp: 1, landings: 1, edits: 2 },
    );

    // A CTM restart: the in-memory maps are gone...
    _resetForTests();
    const afterReset = boardFor(w);
    assert.equal(afterReset.em_lane_work, null);
    assert.equal(afterReset.em_edits_today, null);

    // ...and the replay of the same diagnostic rows brings them back.
    const rows = [row(EM, 'delegation', at), row(EM, 'landing', at), row(EM, 'edit', at), row(EM, 'edit', at)];
    assert.equal(rehydrateEmLaneWork(rows, at), 4);
    const after = boardFor(w);
    assert.deepEqual(
      { decomp: after.em_lane_work.delegations, landings: after.em_lane_work.landings, edits: after.em_edits_today },
      { decomp: 1, landings: 1, edits: 2 },
      'the post-restart board equals the pre-restart board',
    );

    // A lazy caller that rehydrates on every board read must not double count.
    assert.equal(rehydrateEmLaneWork(rows, at), 0, 'the second call is a no-op');
    const again = boardFor(w);
    assert.deepEqual(
      { decomp: again.em_lane_work.delegations, landings: again.em_lane_work.landings, edits: again.em_edits_today },
      { decomp: 1, landings: 1, edits: 2 },
    );
  });

  test('a yesterday (UTC) row is ignored — the counters are today\'s', () => {
    _resetForTests();
    const w = world();
    const yesterday = Date.now() - 24 * 60 * 60 * 1000;
    assert.equal(rehydrateEmLaneWork([row(EM, 'delegation', yesterday), row(EM, 'edit', yesterday)]), 0);
    const board = boardFor(w);
    assert.equal(board.em_lane_work, null);
    assert.equal(board.em_edits_today, null);
  });

  test('an ISO `created_at` row (the stored diagnostic shape) rehydrates the same way', () => {
    _resetForTests();
    const w = world();
    const atIso = new Date(Date.now() - 60_000).toISOString();
    assert.equal(rehydrateEmLaneWork([{ session_id: EM, payload: { kind: 'edit' }, created_at: atIso }]), 1);
    assert.equal(boardFor(w).em_edits_today, 1);
    assert.equal(emLaneWorkFor(EM), null, 'an edit is not a delegation or a landing');
  });

  test('_resetForTests clears the edit map and the once-flag, so tests cannot leak into each other', () => {
    _resetForTests();
    noteEmEdit(EM);
    assert.equal(_sizesForTests().edits, 1);
    rehydrateEmLaneWork([]);
    _resetForTests();
    assert.equal(_sizesForTests().edits, 0);
    assert.equal(emEditsTodayFor(EM), null);
    assert.equal(rehydrateEmLaneWork([{ session_id: EM, payload: { kind: 'edit' }, at: Date.now() }]), 1, 'the flag was cleared, so a fresh replay works');
  });

  test('the edit map stays bounded (MAX_ITEM_KEYS)', () => {
    _resetForTests();
    const at = Date.now();
    for (let i = 0; i < MAX_ITEM_KEYS + 50; i += 1) noteEmEdit(`ctm-em-bound-${i}`, at);
    assert.ok(_sizesForTests().edits <= MAX_ITEM_KEYS, `edits ${_sizesForTests().edits} <= ${MAX_ITEM_KEYS}`);
  });
});

// ── The counts survive a CTM restart — the writer the bump falls back to, the lazy read ────
//
// The gap, closed: `rehydrateEmLaneWork` exists, but nothing WROTE the diagnostic row (the
// board path injects no recorder) and nothing CALLED the replay. These tests drive both halves
// through an injected fake db module, i.e. the exact `addSessionDiagnostic` / `listSessionDiagnostics`
// pair the production module exports (db/init/02.js, db/parts/08-migrate-to-2.js).

/** sqlite `datetime('now')`'s shape: UTC, second resolution, no zone designator — `created_at`'s form. */
function sqliteTs(ms) {
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

/**
 * The db module's diagnostic store, in memory. Writes come back out in the REAL read shape: the
 * writer's `{ kind }` payload spread at the top level beside `event` / `created_at`, which is what
 * db/parts/08-migrate-to-2.js#listSessionDiagnostics returns — so the module's adaptation to the
 * stored row is what these tests exercise, not a shape invented here.
 */
function fakeDiagnosticsStore(seed = [], { async: isAsync = false } = {}) {
  const rows = [...seed];
  return {
    rows,
    addSessionDiagnostic(sessionId, event, details = {}) {
      rows.push({ id: rows.length + 1, session_id: sessionId, event, created_at: sqliteTs(Date.now()), ...details });
      return { id: rows.length, session_id: sessionId, event };
    },
    listSessionDiagnostics(sessionId, limit = 120) {
      const cap = Math.max(1, Math.min(Number(limit) || 120, 500));
      const answer = rows.filter((row) => row.session_id === sessionId).slice(-cap).reverse();
      return isAsync ? Promise.resolve(answer) : answer;
    },
  };
}

/** ONE `em-lane-work` row left by a PREVIOUS process (the module's own event name). */
function diagnosticRow(sessionId, kind, atMs) {
  return { id: atMs, session_id: sessionId, event: 'em-lane-work', created_at: sqliteTs(atMs), kind };
}

/** Flush the microtask/timer queue so an async reader's rows have landed before the next read. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Run `body` with console.error captured, so a REPORT line can be asserted (and kept out of the run). */
function captureReports(body) {
  const reports = [];
  const original = console.error;
  console.error = (...args) => reports.push(args.join(' '));
  try {
    return { result: body(), reports };
  } finally {
    console.error = original;
  }
}

describe('a restart is repaired by the lazy read through the db module', () => {
  test('the triggering read answers in memory; the next read equals the pre-restart counts', async () => {
    _resetForTests();
    const w = world();
    const at = Date.now() - 60_000; // a previous process's rows, and still today (UTC)
    const store = fakeDiagnosticsStore([
      diagnosticRow(EM, 'delegation', at),
      diagnosticRow(EM, 'landing', at),
      diagnosticRow(EM, 'edit', at),
      diagnosticRow(EM, 'edit', at),
      { id: 90, session_id: EM, event: 'some-other-event', created_at: sqliteTs(at) },
      { id: 91, session_id: 'ctm-someone-else', event: 'em-lane-work', created_at: sqliteTs(at), kind: 'edit' },
    ], { async: true });
    const deps = { dbModule: store };

    // The process BEFORE the restart: the same four acts, counted live — and the two edits write
    // their rows through the db-module fallback (the board path injects no recorder at all).
    noteEmLaneWork(EM, 'delegation', at);
    noteEmLaneWork(EM, 'landing', at);
    noteEmEdit(EM, at, deps);
    noteEmEdit(EM, at, deps);
    const board = boardFor(w);
    assert.deepEqual(
      { delegations: board.em_lane_work.delegations, landings: board.em_lane_work.landings, edits: board.em_edits_today },
      { delegations: 1, landings: 1, edits: 2 },
    );
    assert.equal(store.rows.length, 8, 'each edit wrote its audit row through the fallback writer');

    // A CTM restart: the in-memory maps and BOTH once-per-id guards are gone; the store is not.
    _resetForTests();
    assert.equal(emLaneWorkFor(EM, deps), null, 'the triggering read still answers the in-memory value');
    assert.equal(emEditsTodayFor(EM, Date.now(), deps), null, 'and so does the edit read');
    await flush();

    const after = emLaneWorkFor(EM, deps);
    assert.deepEqual(
      { delegations: after.delegations, landings: after.landings, edits: emEditsTodayFor(EM, Date.now(), deps) },
      { delegations: 1, landings: 1, edits: 2 },
      'the read after the replay equals the pre-restart counts',
    );
    // `last_at` comes back at the stored row's resolution — sqlite `datetime('now')` is seconds.
    assert.equal(after.last_at, new Date(Math.floor(at / 1000) * 1000).toISOString());
    assert.equal(store.rows.length, 8, 'a read never writes');
  });

  test('a sync reader (better-sqlite3) lands its rows on the triggering read', () => {
    _resetForTests();
    const at = Date.now() - 60_000;
    const store = fakeDiagnosticsStore([diagnosticRow(EM, 'edit', at)]);
    assert.equal(emEditsTodayFor(EM, Date.now(), { dbModule: store }), 1);
  });

  test('the store is asked exactly once per id per process', () => {
    _resetForTests();
    let reads = 0;
    const store = { listSessionDiagnostics: () => { reads += 1; return []; } };
    emLaneWorkFor('ctm-em-once', { dbModule: store });
    emLaneWorkFor('ctm-em-once', { dbModule: store });
    emEditsTodayFor('ctm-em-once', Date.now(), { dbModule: store });
    assert.equal(reads, 1, 'once per id, however many times the board reads it');
    emLaneWorkFor('ctm-em-other', { dbModule: store });
    assert.equal(reads, 2, 'a different id is its own once');
  });
});

describe('rows this process wrote are not replayed (no double count)', () => {
  test('only rows older than this module\'s load are replayed', () => {
    _resetForTests();
    const at = Date.now() - 60_000; // a PREVIOUS process's row
    const store = fakeDiagnosticsStore([diagnosticRow(EM, 'edit', at)]);
    const deps = { dbModule: store };

    // Two live edits, whose rows are stamped NOW — i.e. after this module was loaded.
    assert.equal(noteEmEdit(EM, Date.now(), deps), 1);
    assert.equal(noteEmEdit(EM, Date.now(), deps), 2);
    assert.equal(store.rows.length, 3);

    _resetForTests(); // the restart
    emEditsTodayFor(EM, Date.now(), deps); // triggers the read
    assert.equal(
      emEditsTodayFor(EM, Date.now(), deps),
      1,
      'the pre-load row only: the two post-load rows were already counted live',
    );
  });
});

describe('a dead reader or writer is REPORTed, never thrown', () => {
  test('a throwing writer leaves the count intact and never throws to the caller', () => {
    _resetForTests();
    const { result, reports } = captureReports(() => {
      const deps = { dbModule: { addSessionDiagnostic: () => { throw new Error('store down'); } } };
      const bumped = noteEmEdit(EM, Date.now(), deps);
      return { bumped, read: emEditsTodayFor(EM, Date.now(), deps) };
    });
    assert.deepEqual(result, { bumped: 1, read: 1 }, 'the in-memory bump still happened');
    assert.deepEqual(reports, ['[em-lane-work] diagnostic write failed (reason=failed)']);
  });

  test('a throwing reader leaves the counts intact and never throws to the caller', () => {
    _resetForTests();
    const { result, reports } = captureReports(() => {
      const deps = { dbModule: { listSessionDiagnostics: () => { throw new Error('store down'); } } };
      noteEmEdit(EM, Date.now(), { dbModule: {} }); // counted live; this store has no writer
      return { laneWork: emLaneWorkFor(EM, deps), edits: emEditsTodayFor(EM, Date.now(), deps) };
    });
    assert.deepEqual(result, { laneWork: null, edits: 1 }, 'a read that throws invents no count');
    assert.deepEqual(reports, ['[em-lane-work] diagnostic read failed (reason=failed)']);
  });

  test('a rejecting reader is REPORTed, not left as an unhandled rejection', async () => {
    _resetForTests();
    const reports = [];
    const original = console.error;
    console.error = (...args) => reports.push(args.join(' '));
    try {
      const deps = { dbModule: { listSessionDiagnostics: () => Promise.reject(new Error('store down')) } };
      assert.equal(emLaneWorkFor('ctm-em-reject', deps), null);
      await flush();
      assert.equal(emLaneWorkFor('ctm-em-reject', deps), null, 'still nothing was replayed');
    } finally {
      console.error = original;
    }
    assert.deepEqual(reports, ['[em-lane-work] diagnostic read failed (reason=failed)']);
  });
});
