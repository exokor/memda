'use strict';

// @test-inputs: ../lib/program/lane-close.js ../lib/program/store-read.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js

// The lane-close gate: the blocker list, the outcome map, the drift guard and the meta-test.
//
//   *  `laneCloseBlockers` — each blocker alone, the gate's own precedence, and the
//      non-blockers (active tab, MRU, visibility, CPU)
//   *  the `closeLaneSession` outcome map: remote / no_session / already_closed / closed /
//      deferred / failed (+ close_unavailable and a throwing runtime), and that it never throws
//   *  `isClosedProgramLane` over a temp (in-memory) program store, keep window included
//   *  the follow-through's conditional `ended_json.close` writer (`laneCloseOutcomeChanged`)
//   *  the meta-test: no lib/program/*.js references `parkSession` together with a lane-close
//      reason, or calls _killSessionProcess / _destroySession / handleKillAsync — with a
//      negative fixture proving the scanner bites
//
// Tier: unit. Real lib/storage/program-store.js over an in-memory better-sqlite3 handle, fake deps, no
// port, no child process, no process.env write, no require('../db').

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const {
  laneCloseBlockers, closeLaneSession, isClosedProgramLane, LANE_CLOSE_REASON, LANE_CLOSE_GRACE_MS,
  LANE_CLOSE_RETRY_MS, LANE_CLOSE_MAX_PER_TICK, LANE_IDLE_NUDGE_MS, LANE_KEEP_MAX_MS,
  LANE_READY_NUDGE_MS, LANE_CLOSE_DRAFT_MAX_CHARS,
  // The keep window the drift guard now honours, and the follow-through's
  // one conditional writer.
  laneCloseOutcomeChanged, recordLaneCloseOutcomeIfChanged,
} = require('../lib/program/lane-close');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

/** A throwaway program store (program_lanes and friends) on an in-memory handle, with its program row. */
function openStore() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  createProgramStore({ getCoreDb: () => db }).ensureOnce(db);
  // program_lanes.program_id REFERENCES programs(id), so the fixture's program row exists first.
  db.prepare(`INSERT INTO programs
    (id, slug, title, em_ctm_session_id, charter_json, state, created_at, updated_at)
    VALUES ('prg_test', 'prg_test', 'test program', 'sess-em', '{}', 'active', '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z')`).run();
  return db;
}

/** Capture console.warn for one call (the REPORT dispositions) without leaking the patch. */
async function captureWarn(fn) {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    return { result: await fn(), lines };
  } finally {
    console.warn = original;
  }
}

/** A recording runtime closer: pushes `[id, opts]` and answers with the given result. */
function runtime(result) {
  const calls = [];
  const fn = async (id, opts) => { calls.push([id, opts]); return result; };
  return { fn, calls };
}

const NOW = Date.parse('2026-11-15T12:00:00.000Z');
// The drift guard's clock. Every fixture lane ends at or before it, so the tests never read
// the wall clock and a run in 2027 says the same thing as a run today.
const D7_NOW = Date.parse('2026-11-15T18:00:00.000Z');

// --- The constants (pinned so a silent edit is caught) ---------------------

test('the lane-close constants are the doc numbers', () => {
  assert.equal(LANE_CLOSE_REASON, 'program_lane_end');
  assert.equal(LANE_CLOSE_GRACE_MS, 600000);
  assert.equal(LANE_CLOSE_RETRY_MS, 600000);
  assert.equal(LANE_CLOSE_MAX_PER_TICK, 2);
  assert.equal(LANE_IDLE_NUDGE_MS, 2700000);
  // Exported for the keep expiry, the ready nudge and this file's own gate.
  assert.equal(LANE_KEEP_MAX_MS, 3600000);
  assert.equal(LANE_READY_NUDGE_MS, 900000);
  assert.equal(LANE_CLOSE_DRAFT_MAX_CHARS, 2000);
});

// --- The close gate -------------------------------------------------------------------

test('each blocker alone produces exactly that blocker, and nothing else does', () => {
  const base = { liveStatus: 'idle', composerDraft: 'empty', lastUserInputAt: 0, hasBackgroundShell: false };

  for (const liveStatus of ['running', 'generating', 'working']) {
    assert.deepEqual(laneCloseBlockers({ ...base, liveStatus }, NOW), ['running'], liveStatus);
  }
  assert.deepEqual(laneCloseBlockers({ ...base, hasPendingApproval: true }, NOW), ['running']);
  assert.deepEqual(laneCloseBlockers({ ...base, hasPendingInput: true }, NOW), ['running']);
  assert.deepEqual(laneCloseBlockers({ ...base, queueDepth: 1 }, NOW), ['running']);
  assert.deepEqual(laneCloseBlockers({ ...base, queueDepth: 0 }, NOW), [], 'an empty queue is not a blocker');

  assert.deepEqual(
    laneCloseBlockers({ ...base, composerDraft: 'text', lastUserInputAt: NOW - 60_000 }, NOW),
    ['draft-recent'],
  );
  assert.deepEqual(laneCloseBlockers({ ...base, hasBackgroundShell: true }, NOW), ['background-shell']);

  // Several at once: every blocker, in the doc's order.
  assert.deepEqual(laneCloseBlockers({
    liveStatus: 'running', composerDraft: 'text', lastUserInputAt: NOW - 1000, hasBackgroundShell: true,
  }, NOW), ['running', 'draft-recent', 'background-shell']);
});

test('a lifecycle PIN never blocks a lane close', () => {
  // A past incident: an EM was told all 17 of its lanes were "protected because
  // they're pinned" — no lane row was pinned at all (the tree renders lanes inside the EM's PINNED
  // section). A pin that deferred a close would make every EM end permanently `deferred`.
  assert.deepEqual(laneCloseBlockers({ liveStatus: 'idle', pinned: true }, NOW), [], 'a pin alone is not a blocker');
  assert.deepEqual(laneCloseBlockers({ liveStatus: 'idle', pinned: true, composerDraft: 'empty' }, NOW), []);

  // …and the word can never appear in the list, whatever the view carries.
  const views = [
    { pinned: true }, { pinned: 1 }, { pinned: 'yes' }, { pinned: false },
    { liveStatus: 'running', pinned: true, composerDraft: 'text', lastUserInputAt: NOW, hasBackgroundShell: true },
    {},
  ];
  for (const view of views) {
    assert.ok(!laneCloseBlockers(view, NOW).includes('pinned'), `never 'pinned': ${JSON.stringify(view)}`);
  }
  // The documented subset is exactly these three.
  const all = laneCloseBlockers({
    liveStatus: 'working', hasPendingApproval: true, hasPendingInput: true, queueDepth: 3,
    pinned: true, composerDraft: 'text', lastUserInputAt: NOW, hasBackgroundShell: true,
  }, NOW);
  assert.deepEqual([...new Set(all)].sort(), ['background-shell', 'draft-recent', 'running']);
});

test('a composer draft 11 min old is STALE and does not block; a recent one does', () => {
  const draft = { liveStatus: 'idle', composerDraft: 'text' };
  assert.deepEqual(
    laneCloseBlockers({ ...draft, lastUserInputAt: NOW - LANE_CLOSE_GRACE_MS - 60_000 }, NOW), [],
    'a draft older than the grace is a stale program delivery — its text is copied and the close proceeds',
  );
  assert.deepEqual(
    laneCloseBlockers({ ...draft, lastUserInputAt: NOW - LANE_CLOSE_GRACE_MS + 1 }, NOW), ['draft-recent'],
    'one millisecond inside the grace still blocks',
  );
  // Exactly at the boundary the draft is already stale (the comparison is strictly newer-than).
  assert.deepEqual(laneCloseBlockers({ ...draft, lastUserInputAt: NOW - LANE_CLOSE_GRACE_MS }, NOW), []);
  // An unreadable composer ('unknown') is never a draft.
  assert.deepEqual(laneCloseBlockers({ ...draft, composerDraft: 'unknown' }, NOW), []);
  assert.deepEqual(laneCloseBlockers({ ...draft, composerDraft: 'empty' }, NOW), []);
});

test('active tab, MRU, visibility grace and CPU are NOT blockers', () => {
  assert.deepEqual(laneCloseBlockers({
    liveStatus: 'idle',
    isActiveTab: true,
    isMru: true,
    visibilityGraceUntil: NOW + 600_000,
    cpuPct: 92,
    rssMB: 380,
    lastMeaningfulActivityAt: NOW,
    lastPtyOutputAt: NOW,
  }, NOW), []);
  // A missing/odd view is an empty blocker list, never a throw.
  assert.deepEqual(laneCloseBlockers(null, NOW), []);
  assert.deepEqual(laneCloseBlockers(undefined, NOW), []);
  assert.deepEqual(laneCloseBlockers({}, NOW), []);
});

// --- The closeLaneSession outcome map -------------------------------------------------------

test('state remote: a lane whose session lives on another machine is never closed here', async () => {
  const close = runtime({ state: 'closed' });
  const result = await closeLaneSession({ ctmSessionId: 'sess-tl', machineId: 'box-1' }, { closeLaneRuntime: close.fn }, { mode: 'manual' });
  assert.deepEqual(result, { state: 'remote' });
  assert.deepEqual(close.calls, [], 'no close call for a remote lane');
});

test('state no_session: a lane with no session id has nothing to close', async () => {
  const close = runtime({ state: 'closed' });
  const result = await closeLaneSession({ ctmSessionId: null, machineId: '' }, { closeLaneRuntime: close.fn }, { mode: 'manual' });
  assert.deepEqual(result, { state: 'no_session' });
  assert.deepEqual(close.calls, []);
});

test('state already_closed: a runtime that answers `absent` means the session is already gone', async () => {
  const close = runtime({ state: 'absent' });
  const result = await closeLaneSession({ ctmSessionId: 'sess-tl', machineId: '' }, { closeLaneRuntime: close.fn }, { mode: 'manual' });
  assert.deepEqual(result, { state: 'already_closed' });
  assert.deepEqual(close.calls, [['sess-tl', { now: close.calls[0][1].now }]]);
  assert.equal(typeof close.calls[0][1].now, 'number', 'the runtime is handed the gate clock');
});

test('state closed: a live local lane is closed, and the copy of a stale draft rides back', async () => {
  const plain = runtime({ state: 'closed' });
  assert.deepEqual(
    await closeLaneSession({ ctmSessionId: 'sess-tl', machineId: '' }, { closeLaneRuntime: plain.fn }, { mode: 'manual' }),
    { state: 'closed' },
  );

  const withDraft = runtime({ state: 'closed', draft: 'finish the rename then land' });
  assert.deepEqual(
    await closeLaneSession({ ctmSessionId: 'sess-tl', machineId: '' }, { closeLaneRuntime: withDraft.fn }, { mode: 'manual' }),
    { state: 'closed', draft: 'finish the rename then land' },
    'the stale draft is carried to ended_json.close.draft',
  );
});

test('state deferred: the runtime\'s blockers are carried back verbatim', async () => {
  const close = runtime({ state: 'deferred', blockers: ['running', 'draft-recent'] });
  assert.deepEqual(
    await closeLaneSession({ ctmSessionId: 'sess-tl', machineId: '' }, { closeLaneRuntime: close.fn }, { mode: 'manual' }),
    { state: 'deferred', blockers: ['running', 'draft-recent'] },
  );
  // A deferred answer with no blocker list is still deferred, with an empty one.
  const bare = runtime({ state: 'deferred' });
  assert.deepEqual(
    await closeLaneSession({ ctmSessionId: 'sess-tl', machineId: '' }, { closeLaneRuntime: bare.fn }, { mode: 'manual' }),
    { state: 'deferred', blockers: [] },
  );
});

test('state failed: a missing runtime, a null answer and a throw are three failed closes', async () => {
  // No runtime configured: a wiring gap is reported, never worked around.
  assert.deepEqual(
    await closeLaneSession({ ctmSessionId: 'sess-tl', machineId: '' }, {}, { mode: 'manual' }),
    { state: 'failed', code: 'close_unavailable' },
  );
  assert.deepEqual(
    await closeLaneSession({ ctmSessionId: 'sess-tl', machineId: '' }, { closeLaneRuntime: 'not a function' }, { mode: 'auto' }),
    { state: 'failed', code: 'close_unavailable' },
  );

  // A runtime answering nothing at all is a failure, never a silent success.
  const empty = runtime(null);
  assert.deepEqual(
    await closeLaneSession({ ctmSessionId: 'sess-tl', machineId: '' }, { closeLaneRuntime: empty.fn }, { mode: 'manual' }),
    { state: 'failed', code: 'close_failed' },
  );

  // An unknown state is reported by name.
  const odd = runtime({ state: 'something-else' });
  assert.deepEqual(
    await closeLaneSession({ ctmSessionId: 'sess-tl', machineId: '' }, { closeLaneRuntime: odd.fn }, { mode: 'manual' }),
    { state: 'failed', code: 'something-else' },
  );

  const threw = await captureWarn(() => closeLaneSession(
    { ctmSessionId: 'sess-tl', machineId: '' },
    { closeLaneRuntime: async () => { throw new Error('owner mismatch'); } },
    { mode: 'manual' },
  ));
  assert.deepEqual(threw.result, { state: 'failed', code: 'close_threw' });
  assert.equal(threw.lines.length, 1, 'a throwing runtime is REPORTED, not swallowed');
  assert.match(threw.lines[0], /owner mismatch/);
});

test('`mode` is recorded only — manual and auto take the same path, and a lane object never throws', async () => {
  const manual = runtime({ state: 'closed' });
  const auto = runtime({ state: 'closed' });
  assert.deepEqual(
    await closeLaneSession({ ctmSessionId: 'sess-tl', machineId: '' }, { closeLaneRuntime: manual.fn }, { mode: 'manual' }),
    { state: 'closed' },
  );
  assert.deepEqual(
    await closeLaneSession({ ctmSessionId: 'sess-tl', machineId: '' }, { closeLaneRuntime: auto.fn }, { mode: 'auto' }),
    { state: 'closed' },
  );
  assert.equal(manual.calls.length, 1);
  assert.equal(auto.calls.length, 1);

  // Garbage in, an answer out (never a throw): the op's caller must be able to record a verdict.
  assert.deepEqual(await closeLaneSession(null, { closeLaneRuntime: manual.fn }), { state: 'no_session' });
  assert.deepEqual(await closeLaneSession({ ctmSessionId: '   ' }, { closeLaneRuntime: manual.fn }), { state: 'no_session' });
  assert.deepEqual(await closeLaneSession({ ctmSessionId: 'sess-tl', machineId: ' box-1 ' }, { closeLaneRuntime: manual.fn }), { state: 'remote' });
});

// --- isClosedProgramLane over a temp program store ---------------------------------------------

/** An ended record with a readable `at`, exactly as `laneEnd` writes it (`program-ops.js`). */
function endedJsonAt(atMs, extra = {}) {
  return JSON.stringify({ at: new Date(atMs).toISOString(), by: 'em', outcome: 'completed', ...extra });
}

function seedLane(db, { ticketId, ctmSessionId, machineId = '', endedJson }) {
  db.prepare(`INSERT INTO program_lanes
    (ticket_id, program_id, slug, title, lane_class, why_session, scope_md, source_md, repo_root,
     ctm_session_id, machine_id, model_choice_json, ended_json, created_at, updated_at)
    VALUES (?, 'prg_test', ?, ?, 'implementation', 'multi_wp', 's', '', '', ?, ?, '{}', ?, '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z')`)
    .run(ticketId, ticketId, ticketId, ctmSessionId, machineId, endedJson);
}

test('an ended, local program lane is closed; a remote one and an open one are not', () => {
  const db = openStore();
  seedLane(db, { ticketId: 'lane_a', ctmSessionId: 'sess-a', endedJson: endedJsonAt(D7_NOW - 2 * 60 * 60_000) });
  seedLane(db, { ticketId: 'lane_c', ctmSessionId: 'sess-c', machineId: 'box-1', endedJson: endedJsonAt(D7_NOW - 2 * 60 * 60_000) });
  seedLane(db, { ticketId: 'lane_d', ctmSessionId: 'sess-d', endedJson: null });

  assert.equal(isClosedProgramLane(db, 'sess-a', D7_NOW), true, 'ended + local + past any keep window');
  assert.equal(isClosedProgramLane(db, 'sess-c', D7_NOW), false, 'a remote lane is not closed from here');
  assert.equal(isClosedProgramLane(db, 'sess-d', D7_NOW), false, 'an open lane is not ended at all');
  assert.equal(isClosedProgramLane(db, 'sess-unknown', D7_NOW), false);
  assert.equal(isClosedProgramLane(null, 'sess-a'), false, 'no handle: fail closed');
  assert.equal(isClosedProgramLane(db, '', D7_NOW), false, 'no id: fail closed');
});

test('keep_session holds for the promised hour — and not one millisecond longer', () => {
  const db = openStore();
  seedLane(db, { ticketId: 'lane_kept', ctmSessionId: 'sess-kept', endedJson: endedJsonAt(D7_NOW, { keep_session: true }) });
  seedLane(db, { ticketId: 'lane_plain', ctmSessionId: 'sess-plain', endedJson: endedJsonAt(D7_NOW) });

  assert.equal(isClosedProgramLane(db, 'sess-kept', D7_NOW + 59 * 60_000), false, '+59 min: still the SA\'s lane');
  assert.equal(isClosedProgramLane(db, 'sess-kept', D7_NOW + LANE_KEEP_MAX_MS - 1), false, 'one ms inside the hour');
  assert.equal(isClosedProgramLane(db, 'sess-kept', D7_NOW + LANE_KEEP_MAX_MS), true, '+60 min: the hour is up, the lane is closed again');
  assert.equal(isClosedProgramLane(db, 'sess-kept', D7_NOW + 61 * 60_000), true, '+61 min: long past');
  // The window is the ONLY thing `now` changes: a lane that did not ask to be kept is closed at once.
  assert.equal(isClosedProgramLane(db, 'sess-plain', D7_NOW), true, 'no keep_session: closed the moment it ended');
  // …and the default clock is `Date.now()`, so the drift pass needs no clock of its own.
  assert.equal(isClosedProgramLane(db, 'sess-plain'), true);
});

test('a kept record with no readable `at` cannot measure a window and stays closed', () => {
  const db = openStore();
  seedLane(db, { ticketId: 'lane_bad', ctmSessionId: 'sess-bad', endedJson: JSON.stringify({ by: 'em', keep_session: true }) });
  assert.equal(isClosedProgramLane(db, 'sess-bad', D7_NOW), true);
});

test('an ended lane row whose ended_json is corrupt is treated as NOT kept (stay closed)', () => {
  const db = openStore();
  seedLane(db, { ticketId: 'lane_e', ctmSessionId: 'sess-e', endedJson: '{not json' });
  assert.equal(isClosedProgramLane(db, 'sess-e', D7_NOW), true);
});

test('an unreadable handle answers false and REPORTS, never throws into the drift loop', async () => {
  const { result, lines } = await captureWarn(async () => isClosedProgramLane({
    prepare() { throw new Error('no such table: program_lanes'); },
  }, 'sess-a'));
  assert.equal(result, false);
  assert.equal(lines.length, 1, 'the read failure is REPORTED');
  assert.match(lines[0], /program_lanes/);
});

// --- The follow-through's conditional writer -------------------------------------------------

test('the predicate is true only when the state or the blocker set changed', () => {
  const recorded = { at: 'x', close: { state: 'deferred', at: 'x', blockers: ['running'] } };
  assert.equal(laneCloseOutcomeChanged(recorded, { state: 'deferred', blockers: ['running'] }), false,
    'the same verdict with the same blockers writes nothing');
  assert.equal(laneCloseOutcomeChanged(recorded, { state: 'deferred', blockers: [] }), true, 'blockers cleared');
  assert.equal(laneCloseOutcomeChanged(recorded, { state: 'deferred', blockers: ['running', 'background-shell'] }), true, 'a new blocker');
  assert.equal(laneCloseOutcomeChanged(recorded, { state: 'closed' }), true, 'the state itself changed');
  assert.equal(laneCloseOutcomeChanged({ at: 'x' }, { state: 'closed' }), true, 'no verdict recorded yet');
  assert.equal(laneCloseOutcomeChanged({ at: 'x', close: null }, { state: 'closed' }), true, 'a null verdict is no verdict');
  assert.equal(laneCloseOutcomeChanged(null, { state: 'closed' }), true, 'a lane with no ended record has nothing recorded');
  // A draft is not part of the comparison: it rides along with an unchanged state without a rewrite.
  assert.equal(laneCloseOutcomeChanged(recorded, { state: 'deferred', blockers: ['running'], draft: 'stale text' }), false);
});

test('recordLaneCloseOutcomeIfChanged writes through the caller op only on a change', async () => {
  const writes = [];
  const mutate = async (op, args) => { writes.push({ op, args }); };
  const lane = { ticketId: 'tk-1' };
  const nowIso = new Date(NOW).toISOString();

  // First verdict: no `close` recorded → the write happens, with the recorded shape.
  assert.equal(await recordLaneCloseOutcomeIfChanged(mutate, lane, { at: nowIso }, { state: 'deferred', blockers: ['running'] }, nowIso), true);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], {
    op: 'programLaneUpdate',
    args: { ticketId: 'tk-1', endedJson: JSON.stringify({ at: nowIso, close: { state: 'deferred', at: nowIso, blockers: ['running'] } }), updatedAt: nowIso },
  });

  // The same verdict next tick: nothing is written.
  const after = { at: nowIso, close: { state: 'deferred', at: nowIso, blockers: ['running'] } };
  assert.equal(await recordLaneCloseOutcomeIfChanged(mutate, lane, after, { state: 'deferred', blockers: ['running'] }, nowIso), false);
  assert.equal(writes.length, 1, 'no write per tick for a lane that stays deferred with the same blockers');

  // The outcome moves on: the record is rewritten, and the earlier `close.at` is replaced.
  assert.equal(await recordLaneCloseOutcomeIfChanged(mutate, lane, after, { state: 'closed' }, nowIso), true);
  assert.equal(writes.length, 2);
  assert.match(writes[1].args.endedJson, /"state":"closed"/);
});

// --- The meta-test — every program close goes through closeLaneRuntime -------------------
//
// The rule: "no file under packages/ctm/lib/program/ references parkSession together with a lane-close
// reason, or calls _killSessionProcess, _destroySession or handleKillAsync. Every program close goes
// through the injected closeLaneRuntime."
//
// The scanner masks comments and string literals first, so a line that only TALKS about the forbidden
// calls (this repo's design docs and header comments do, a lot) is not an offence — but a real call is.
// The lane-close reason is read from the RAW text (it IS a string literal), so a file that both papers
// over the reason and reaches for the parker is caught.

const FORBIDDEN_CALLS = ['_killSessionProcess', '_destroySession', 'handleKillAsync'];
// `program_lane_end` is LANE_CLOSE_REASON (the retire label the ONE close passes to
// closeSessionByOwner); the hyphenated form is the retired park label, kept so a stale file
// that still parks a lane is caught too.
const LANE_CLOSE_REASONS = [LANE_CLOSE_REASON, 'program-lane-closed'];

/** Blank out // line comments, block comments and string/template literals, keeping offsets. */
function maskSource(source) {
  const out = source.split('');
  const n = source.length;
  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k += 1) if (out[k] !== '\n') out[k] = ' ';
  };
  let i = 0;
  while (i < n) {
    const c = source[i];
    const d = source[i + 1];
    if (c === '/' && d === '/') {
      const end = source.indexOf('\n', i);
      blank(i, end === -1 ? n : end);
      i = end === -1 ? n : end;
      continue;
    }
    if (c === '/' && d === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < n) {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === c) { j += 1; break; }
        if (source[j] === '\n' && c !== '`') break; // an unterminated single-line string ends at the newline
        j += 1;
      }
      blank(i, j);
      i = j;
      continue;
    }
    i += 1;
  }
  return out.join('');
}

/** Every forbidden call site in one source text, in source order. */
function forbiddenCallSites(source) {
  const masked = maskSource(source);
  const sites = [];
  for (const name of FORBIDDEN_CALLS) {
    const re = new RegExp(`\\b${name}\\s*\\(`, 'g');
    for (const match of masked.matchAll(re)) {
      const line = masked.slice(0, match.index).split('\n').length;
      sites.push({ name, line });
    }
  }
  return sites.sort((a, b) => a.line - b.line);
}

/**
 * The rule's second half: a file that both reaches for the parker and carries a lane-close reason is parking
 * a LANE — exactly the behaviour the change removed. The parker reference is read from the MASKED text (a
 * comment that mentions `parkSession` is not a call), the reason from the RAW text (it is a literal).
 */
function parkReasonSites(source) {
  if (!/\bparkSession\b/.test(maskSource(source))) return [];
  const sites = [];
  source.split('\n').forEach((line, index) => {
    for (const reason of LANE_CLOSE_REASONS) {
      if (line.includes(reason)) sites.push({ name: `parkSession+'${reason}'`, line: index + 1 });
    }
  });
  return sites;
}

function scanProgramFile(source) {
  return [...forbiddenCallSites(source), ...parkReasonSites(source)];
}

test('meta-test: no lib/program/*.js kills a session or parks a lane with a lane-close reason', () => {
  const libDir = path.join(__dirname, '..', 'lib', 'program');
  const files = fs.readdirSync(libDir).filter((name) => name.endsWith('.js')).sort();
  assert.ok(files.length > 10, 'the scan found the program modules');

  const offenders = [];
  for (const name of files) {
    const file = path.join(libDir, name);
    for (const site of scanProgramFile(fs.readFileSync(file, 'utf8'))) {
      offenders.push(`lib/program/${name}:${site.line} calls ${site.name}`);
    }
  }
  assert.deepEqual(offenders, [], `program code closes only through closeLaneRuntime:\n${offenders.join('\n')}`);
});

test('meta-test: the scanner itself bites — a real call or a real park is caught, a comment is not', () => {
  // The negative fixture: each of these MUST be reported.
  const offenders = scanProgramFile([
    'async function closeIt(id) {',
    '  await _killSessionProcess({ id }, "user_close");',
    '  const gone = await handleKillAsync(ws, { id });',
    '  _destroySession(id);',
    "  await parkSession(id, { reason: 'program_lane_end' });",
    '}',
  ].join('\n'));
  assert.deepEqual(offenders, [
    { name: '_killSessionProcess', line: 2 },
    { name: 'handleKillAsync', line: 3 },
    { name: '_destroySession', line: 4 },
    { name: "parkSession+'program_lane_end'", line: 5 },
  ]);

  // The masking half: a comment, a string and a template that merely NAME the calls are not calls, and
  // a comment that names the parker is not a park — even next to the reason literal.
  const clean = [
    '// never call _killSessionProcess(id) from program code',
    '/* handleKillAsync(id) and _destroySession(id) are forbidden here */',
    "const rule = 'parkSession(';",
    'const tpl = `_killSessionProcess(`;',
    "// this file must not parkSession with 'program_lane_end' either",
    "const label = 'program_lane_end';",
    'const real = 1; // handleKillAsync(',
  ].join('\n');
  // The reason literal is still present in that text, so only the MASKED parker check keeps it clean:
  // a commented-out park is not a park.
  assert.deepEqual(scanProgramFile(clean), []);

  // …and both halves of the park rule must hold: the reason alone, or the parker alone, is not an
  // offence (lib/program/lane-close.js legitimately owns the constant).
  assert.deepEqual(scanProgramFile("const reason = 'program_lane_end';\n"), []);
  assert.deepEqual(scanProgramFile('const parker = deps.parkSession;\n'), []);
});
