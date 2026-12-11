'use strict';

// Machine-stamped program grouping.
//
// The bug: a box stamps `program` on its own session-list rows; the hub ingests
// them verbatim (lib/remote-machine-catalog.js recordSessionList), merges them (mergeSessionRows:
// remote rows keep/earn a non-empty `machine`, LOCAL rows get `machine: ''`), and then called
// `annotateProgramRows(merged, {})` — which stamped EVERY row from the HUB's own program_members.
// The hub has no programs, so every box row's stamp was overwritten with null, and an EM on a
// remote machine showed no grouping on the hub.
//
// The invariant: a machine stamps `program` only on rows for its own sessions. A row tagged
// `machine` (from another machine) keeps the stamp it arrived with, and no viewer recomputes
// another machine's stamp. This file pins that split, the flag, and the line the flag restores.
//
// Pure module tests -- no server, no browser, no real database (the membership map is answered by a
// fake handle, the same injection style tests/program-groups.test.js uses).

const { test } = require('node:test');
const assert = require('node:assert');

const { annotateProgramRows, programFieldForRow, invalidateProgramCache } = require('../lib/program/payload-program.js');
const { programPoolEnabled } = require('../lib/program/pool-flag.js');
const { listFlags } = require('../lib/env-flags.js');

// The row shape readMembershipMap's query returns: the label comes from the program's EM
// session title, else programs.title; the lane comes from program_lanes; `em_session_id` is the local
// column, the local program's own EM session.
const MEMBER_ROWS = [
  { session_id: 'em1', program_id: 'p1', role: 'em', ticket_id: null, program_title: 'OSS', em_title: 'Oss Program', lane_slug: null, em_session_id: 'em1' },
  { session_id: 'tl1', program_id: 'p1', role: 'tl', ticket_id: 'tk1', program_title: 'OSS', em_title: 'Oss Program', lane_slug: 'lane-one', em_session_id: 'em1' },
];

/** A throwaway handle answering MEMBER_ROWS (or nothing at all when `rows` is []). */
function fakeDb(rows = MEMBER_ROWS) {
  const calls = { prepare: 0 };
  const handle = { prepare() { calls.prepare += 1; return { all: () => rows }; } };
  return { handle, calls };
}

const EM_STAMP = { id: 'p1', label: 'Oss Program', role: 'em', ticketId: null, lane: null, emSessionId: 'em1' };
const TL_STAMP = { id: 'p1', label: 'Oss Program', role: 'tl', ticketId: 'tk1', lane: 'lane-one', emSessionId: 'em1' };
// What box-a's own CTM stamps on ITS rows (a machine stamps its own rows; the stamp travels).
const BOX_A_EM_STAMP = { id: 'box-a-prog', label: 'Example Program', role: 'em', ticketId: null, lane: null };

/** The flag, scoped to one call so a failure cannot leak the env into another test file. */
function withFlag(value, fn) {
  const previous = process.env.CTM_PROGRAM_POOL;
  if (value === undefined) delete process.env.CTM_PROGRAM_POOL;
  else process.env.CTM_PROGRAM_POOL = value;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.CTM_PROGRAM_POOL;
    else process.env.CTM_PROGRAM_POOL = previous;
  }
}

/**
 * The pre-change body of annotateProgramRows, copied verbatim from git HEAD
 * (packages/ctm/lib/program/payload-program.js:172-189) — the "current code" the test pins:
 *
 *   const map = membershipMap(deps, deps);
 *   if (map.size === 0) { for (const row of rows) if (row && typeof row === 'object') row.program = null; return rows; }
 *   for (const row of rows) { ... row.program = map.get(rowSessionId(row)) || parent match || null }
 *
 * `map` is injected here (the same membership the new code reads) so the comparison is only about
 * the ROW rule, which is the whole change.
 */
function legacyAnnotate(rows, map) {
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const id = String(row.sessionId != null ? row.sessionId : row.id != null ? row.id : '').trim();
    let program = map.get(id) || null;
    if (!program) {
      const parentId = String(row.parentAgentSessionId == null ? '' : row.parentAgentSessionId).trim();
      if (parentId) program = map.get(parentId) || null;
    }
    row.program = program || null;
  }
  return rows;
}

/** The fixture row for `id` (catalog rows key by `id`, the broadcast payload by `sessionId`). */
function rowFor(rows, id) {
  return rows.find((row) => (row.id != null ? row.id : row.sessionId) === id);
}

/** The membership map MEMBER_ROWS produces, as the legacy helper needs it. */
function localMap(entries = [['em1', EM_STAMP], ['tl1', TL_STAMP]]) {
  return new Map(entries);
}

/** The mixed fixture every AC below shares: this hub's own rows and box-a's fanned-in rows. */
function mixedFixture() {
  return [
    { id: 'em1', title: 'our EM' }, // local, a member here
    { id: 'local-stranger', title: 'our non-member' }, // local, no membership
    { id: 'em-local-untagged', title: 'local row with no machine key at all' },
    { id: 'tl1', machine: '', title: 'local row as mergeSessionRows tags it' }, // local (falsy tag)
    { sessionId: 'box-a-em', machine: 'box-a', machineName: 'Box-a', title: 'box-a EM',
      program: { ...BOX_A_EM_STAMP } }, // remote, owner-stamped
    { id: 'box-a-tl', machine: 'box-a', machineName: 'Box-a', title: 'box-a TL',
      program: { id: 'box-a-prog', label: 'Example Program', role: 'tl', ticketId: 'tk9', lane: 'transform' } },
    { id: 'box-a-plain', machine: 'box-a', machineName: 'Box-a', title: 'box-a non-member', program: null },
    // The id-collision case that proves the split: this id IS a member in the HUB's map, but the row
    // came from box-a, so box-a's answer (null) stands.
    { id: 'tl1', machine: 'box-a', machineName: 'Box-a', title: 'box-a row reusing a local id', program: null },
  ];
}

test('CTM_PROGRAM_POOL is registered bool/default-true and reads ON with no env set', () => {
  const spec = listFlags().find((entry) => entry.name === 'CTM_PROGRAM_POOL');
  assert.ok(spec, 'CTM_PROGRAM_POOL is registered in lib/env-flags.js');
  assert.strictEqual(spec.kind, 'bool');
  assert.strictEqual(spec.default, true, 'default ON in source');
  assert.match(spec.desc, /Owner-stamped program grouping/, 'desc states the grouping rule');
  withFlag(undefined, () => assert.strictEqual(programPoolEnabled(), true));
  withFlag('0', () => assert.strictEqual(programPoolEnabled(), false));
  withFlag('off', () => assert.strictEqual(programPoolEnabled(), false));
});

test('a viewer with 0 programs keeps a remote row\'s program object unchanged', () => {
  // The hub's own map is EMPTY (0 programs) -- the measured case: `program_members` has no rows.
  const { handle } = fakeDb([]);
  const rows = mixedFixture();
  const remote = rowFor(rows, 'box-a-em');
  const stamp = remote.program;
  assert.strictEqual(annotateProgramRows(rows, { db: handle }), rows, 'returns the same array');
  assert.deepStrictEqual(remote.program, BOX_A_EM_STAMP, 'the box row keeps the stamp it arrived with');
  assert.strictEqual(remote.program, stamp, 'the very object, not a copy');
  // ... and the local rows of the same list are still "no program" (the hub owns none)
  assert.strictEqual(rows[0].program, null);
  assert.strictEqual(rows[1].program, null);
  // a remote row that arrived with nothing stays null (never invented, never omitted)
  assert.strictEqual(rowFor(rows, 'box-a-plain').program, null);
  assert.ok(Object.prototype.hasOwnProperty.call(rowFor(rows, 'box-a-plain'), 'program'));
});

test('a hub with 0 programs, no handle at all: a box stamp still survives', () => {
  // The early `map.size === 0` branch must follow the same split (map.size is 0 here twice over:
  // no handle and an empty table).
  const rows = [{ id: 'box-a-em', machine: 'box-a', program: { ...BOX_A_EM_STAMP } }];
  annotateProgramRows(rows, { db: null });
  assert.deepStrictEqual(rows[0].program, BOX_A_EM_STAMP);
  const { handle } = fakeDb([]);
  const more = [{ id: 'box-a-tl', machine: 'box-a', program: TL_STAMP }, { id: 'local' }];
  annotateProgramRows(more, { db: handle });
  assert.strictEqual(more[0].program, TL_STAMP);
  assert.strictEqual(more[1].program, null);
});

test('a local row is never stamped from a remote machine\'s data', () => {
  const { handle } = fakeDb();
  const rows = [
    // local row that already carries a (stale/foreign) stamp: the viewer recomputes locals, so this
    // is overwritten by the LOCAL map result -- null, because this id is not a local member.
    { id: 'local-with-stale-stamp', program: { id: 'box-a-prog', label: 'Example Program', role: 'em' } },
    // local row whose id IS a local member: the local map wins over whatever it arrived with.
    { id: 'em1', program: { id: 'box-a-prog', label: 'Example Program', role: 'em' } },
    // a local row carrying the merge seam's local tag ('') is local too.
    { id: 'tl1', machine: '', program: { id: 'box-a-prog', label: 'Example Program', role: 'tl' } },
    { id: 'local-sessionId-shape', sessionId: 'tl1', program: null },
  ];
  annotateProgramRows(rows, { db: handle });
  assert.strictEqual(rows[0].program, null, 'a local non-member is null, whatever it arrived with');
  // This list carries the program's EM row (`em1`, unpinned), so its LOCAL member rows also gain
  // `emPinned:false` — the pin rides every local member row, not just the EM's.
  assert.deepStrictEqual(rows[1].program, { ...EM_STAMP, emPinned: false }, 'the local map decides a local row');
  assert.deepStrictEqual(rows[2].program, { ...TL_STAMP, emPinned: false }, 'machine:"" is a LOCAL row (the merge seam\'s tag)');
  assert.deepStrictEqual(rows[3].program, { ...TL_STAMP, emPinned: false }, 'sessionId is read like id');
});

test('a remote row is never stamped from the local map, even for an id the map holds', () => {
  const { handle } = fakeDb();
  const rows = [
    // 'tl1' IS in this viewer's map, but the row is box-a's: the local entry must be ignored.
    { id: 'tl1', machine: 'box-a', machineName: 'Box-a', program: null },
    // ... and a remote row with its own stamp keeps ITS stamp, not the local one.
    { id: 'tl1', machine: 'box-a', machineName: 'Box-a', program: { id: 'box-a-prog', label: 'Example Program', role: 'tl' } },
    // a whitespace-only tag is not a machine (falsy after trim) -> local rules apply.
    { id: 'em1', machine: '   ', program: null },
  ];
  annotateProgramRows(rows, { db: handle });
  assert.strictEqual(rows[0].program, null, 'the local map entry for a remote id is ignored');
  assert.deepStrictEqual(rows[1].program, { id: 'box-a-prog', label: 'Example Program', role: 'tl' });
  assert.deepStrictEqual(rows[2].program, { ...EM_STAMP, emPinned: false }, 'a blank tag is local');
});

test('workers -- a local worker inherits its local lead, a remote worker keeps its own stamp', () => {
  const { handle } = fakeDb();
  const rows = [
    { id: 'w-local', parentAgentSessionId: 'tl1', title: 'our worker' },
    { id: 'w-local-native', parentId: 'em1' },
    { id: 'w-remote', machine: 'box-a', parentAgentSessionId: 'tl1', program: { id: 'box-a-prog', label: 'Example Program', role: 'tl', ticketId: 'tk9', lane: 'transform' } },
    // A REMOTE worker never inherits the LOCAL lead it names -- that lead is not on this row's machine.
    { id: 'w-remote-orphan', machine: 'box-a', parentAgentSessionId: 'tl1', program: null },
  ];
  annotateProgramRows(rows, { db: handle });
  // `w-local-native` is LOCAL and its inherited stamp has role 'em' (it is a worker OF the EM), so
  // the program's pin is known from that row and rides both local member rows here.
  assert.deepStrictEqual(rows[0].program, { ...TL_STAMP, emPinned: false }, 'unchanged except emPinned: a local worker is a member through its lead');
  assert.deepStrictEqual(rows[1].program, { ...EM_STAMP, emPinned: false }, 'parentId is read like parentAgentSessionId');
  assert.deepStrictEqual(rows[2].program, { id: 'box-a-prog', label: 'Example Program', role: 'tl', ticketId: 'tk9', lane: 'transform' });
  assert.strictEqual(rows[3].program, null, 'the local lead is never applied to a remote worker row');
});

test('CTM_PROGRAM_POOL=0 reproduces the pre-change line exactly on a mixed fixture', () => {
  const { handle, calls } = fakeDb();
  const rows = mixedFixture();
  withFlag('0', () => annotateProgramRows(rows, { db: handle }));
  // The pre-change body, run over a pristine copy of the same fixture with the same membership map.
  const expected = legacyAnnotate(mixedFixture(), localMap());
  assert.deepStrictEqual(rows, expected, 'flag OFF is byte-for-byte today\'s behaviour');
  assert.strictEqual(calls.prepare, 1, 'still ONE membership read for the whole list');
  // The regression this change fixes, made explicit: with the flag OFF the box's own stamp is destroyed.
  assert.strictEqual(rowFor(rows, 'box-a-em').program, null);
});

test('flag OFF vs ON, row by row on the mixed fixture (local map unchanged, emPinned ON-only, remote preserved)', () => {
  const off = mixedFixture();
  withFlag('0', () => annotateProgramRows(off, { db: fakeDb().handle }));
  const on = mixedFixture();
  withFlag('1', () => annotateProgramRows(on, { db: fakeDb().handle }));
  // The fixture's local rows (indices 0-3: no key, no key, no key, machine:''): the viewer's own map
  // decides under BOTH settings -- that half of today's behaviour is untouched. The change then rides
  // `emPinned` on the LOCAL member rows under ON only (this list carries the local EM row `em1`,
  // unpinned): OFF is the pre-change line, which has no `emPinned` key at all.
  assert.deepStrictEqual(on[0].program, { ...EM_STAMP, emPinned: false });
  assert.deepStrictEqual(off[0].program, EM_STAMP, 'OFF: the EM row carries no emPinned');
  assert.strictEqual(on[1].program, null);
  assert.strictEqual(off[1].program, null);
  assert.strictEqual(on[2].program, null);
  assert.strictEqual(off[2].program, null);
  assert.deepStrictEqual(on[3].program, { ...TL_STAMP, emPinned: false });
  assert.deepStrictEqual(off[3].program, TL_STAMP, 'OFF: the TL row carries no emPinned');
  // The remote rows (indices 4-7). OFF = the measured bug: the hub's 0 programs null every box stamp.
  assert.strictEqual(off[4].program, null, 'OFF: box-a\'s EM stamp is destroyed');
  assert.deepStrictEqual(on[4].program, BOX_A_EM_STAMP, 'ON: it survives');
  assert.strictEqual(off[5].program, null);
  assert.deepStrictEqual(on[5].program, { id: 'box-a-prog', label: 'Example Program', role: 'tl', ticketId: 'tk9', lane: 'transform' });
  assert.strictEqual(off[6].program, null, 'a remote non-member stays null under both');
  assert.strictEqual(on[6].program, null);
  // The id-collision row: OFF stamps it with the HUB's local entry (the bug in its purest form);
  // ON keeps box-a's answer, null.
  assert.deepStrictEqual(off[7].program, TL_STAMP, 'OFF: the local map is applied to another machine\'s row');
  assert.strictEqual(on[7].program, null, 'ON: the local entry is ignored for a remote id');
});

test('the EMPTY map (map.size === 0) follows the same split, in both flag states', () => {
  // The measured hub: its program_members table is empty, which is precisely what destroyed every
  // box stamp. ON must keep the box rows' stamps; OFF must reproduce the pre-change early branch
  // (every object row = null) byte-for-byte.
  const empty = () => [{ id: 'box-a-em', machine: 'box-a', program: { ...BOX_A_EM_STAMP } },
    { id: 'box-a-plain', machine: 'box-a', program: null },
    { id: 'hub-1', machine: '', program: { id: 'stale' } }];
  const { handle } = fakeDb([]);
  const on = empty();
  withFlag('1', () => annotateProgramRows(on, { db: handle }));
  assert.deepStrictEqual(on[0].program, BOX_A_EM_STAMP);
  assert.strictEqual(on[1].program, null);
  assert.strictEqual(on[2].program, null, 'a local row is null when the viewer has no programs');
  const off = empty();
  withFlag('0', () => annotateProgramRows(off, { db: handle }));
  assert.deepStrictEqual(off, legacyAnnotate(empty(), new Map()), 'flag OFF = the pre-change empty-map branch');
  assert.ok(off.every((row) => row.program === null));
});

// The lane stamp also names the lane's LATEST `program_reports` state, read through the row's own
// `ticket_id` on the SAME statement -- so a phone lane row can say "Ready"/"Blocked" instead of
// looking like any other idle row. An EM row, a claim row and an ended lane never carry it,
// and a lane with no reports is byte-for-byte the stamp it was before.

/** MEMBER_ROWS plus `lane_report_state`: the column the same statement now carries. */
function memberRowsWithReport(reportState, endedJson = null) {
  return [
    { session_id: 'em1', program_id: 'p1', role: 'em', ticket_id: null, program_title: 'OSS', em_title: 'Oss Program', lane_slug: null, lane_ended_json: null, lane_report_state: null, em_session_id: 'em1' },
    { session_id: 'tl1', program_id: 'p1', role: 'tl', ticket_id: 'tk1', program_title: 'OSS', em_title: 'Oss Program', lane_slug: 'lane-one', lane_ended_json: endedJson, lane_report_state: reportState, em_session_id: 'em1' },
  ];
}

/** The ended-lane stamp `laneEndedFields` produces. */
const ENDED_TL_STAMP = { id: 'p1', label: 'Oss Program', role: 'tl', ticketId: 'tk1', lane: 'lane-one', emSessionId: 'em1', ended: true };

test('a TL lane whose latest report is ready/blocked/failed stamps report:<state>', () => {
  for (const state of ['ready', 'blocked', 'failed']) {
    const rows = [{ id: 'tl1' }];
    annotateProgramRows(rows, { db: fakeDb(memberRowsWithReport(state)).handle });
    assert.deepStrictEqual(rows[0].program, { ...TL_STAMP, report: state }, `${state} rides the stamp`);
  }
});

test('a report state the phone does not draw (progress/waiting/dropped) is never stamped', () => {
  for (const state of ['progress', 'waiting', 'dropped']) {
    const rows = [{ id: 'tl1' }];
    annotateProgramRows(rows, { db: fakeDb(memberRowsWithReport(state)).handle });
    assert.deepStrictEqual(rows[0].program, TL_STAMP, `${state} leaves the stamp byte-for-byte as it was`);
    assert.ok(!('report' in rows[0].program), 'the key is absent, not null');
  }
});

test('an EM row and an ended lane never carry report', () => {
  // The EM row of the same statement: role 'em', so `report` is never added even with a state in hand.
  const em = [{ id: 'em1' }];
  annotateProgramRows(em, { db: fakeDb(memberRowsWithReport('ready')).handle });
  // Adds `emPinned` to a LOCAL member row of a program whose EM row is in the list — orthogonal to
  // `report`, which an EM row still never carries.
  assert.deepStrictEqual(em[0].program, { ...EM_STAMP, emPinned: false }, 'an EM row carries no report, and the pin is false here');
  assert.ok(!('report' in em[0].program));
  // An ENDED lane: the row says `Ended`, so the report state is not read at all.
  const ended = [{ id: 'tl1' }];
  annotateProgramRows(ended, { db: fakeDb(memberRowsWithReport('ready', '{"keep_session":false}')).handle });
  assert.deepStrictEqual(ended[0].program, ENDED_TL_STAMP, 'an ended lane keeps `ended`, never `report`');
  assert.ok(!('report' in ended[0].program));
});

test('a CLAIM row never carries report (its lane lives on the home machine)', () => {
  // Rung 1's claim branch pads the column with NULL; a handler that answers a claim row shaped like
  // one (src: 'claim') must still produce the claim stamp, with no `report` key.
  const claim = { src: 'claim', session_id: 'tl-remote', program_id: 'p1', role: 'tl', ticket_id: 'tk9', lane_slug: 'transform', claim_label: 'Example Program', home_instance_id: 'box-a', q_blocking: null, q_state: null };
  const { handle } = fakeDb([claim]);
  const rows = [{ id: 'tl-remote' }];
  annotateProgramRows(rows, { db: handle });
  assert.deepStrictEqual(rows[0].program, {
    id: 'p1', label: 'Example Program', role: 'tl', ticketId: 'tk9', lane: 'transform', home: 'box-a', emSessionId: null,
  });
  assert.ok(!('report' in rows[0].program));
});

test('a lane with no reports is byte-identical to the base stamp, and still ONE read per TTL', () => {
  const { handle, calls } = fakeDb(memberRowsWithReport(null));
  const rows = [{ id: 'em1' }, { id: 'tl1' }];
  annotateProgramRows(rows, { db: handle });
  assert.deepStrictEqual(rows[0].program, { ...EM_STAMP, emPinned: false });
  assert.deepStrictEqual(rows[1].program, { ...TL_STAMP, emPinned: false }, 'no reports = the pre-change stamp plus emPinned');
  assert.ok(!('report' in rows[1].program));
  assert.strictEqual(calls.prepare, 1, 'still ONE membership statement for the whole list');
});

test('REAL schema: the LATEST program_reports row decides, and a later progress clears it', () => {
  // The fake handle above answers the column; this one runs the REAL SQL against the REAL DDL
  // (lib/migrations/v64-program-store.js), so the max-id subquery and its `ticket_id` join are proven.
  const { createProgramStore } = require('../lib/storage/program-store');
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  try {
    // The membership query's LEFT JOIN reaches ctm_sessions for the label (v64 program tables sit
    // beside ctm_sessions, so one core handle serves the feature).
    db.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
    db.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?,?)').run('em1', 'Oss Program');
    const store = createProgramStore({ getCoreDb: () => db });
    const programId = store.mutate('programCreate', {
      slug: 'prog-one', title: 'Program One', emCtmSessionId: 'em1', charterJson: '{}', createdAt: '2026-11-28T00:00:00.000Z',
    }).id;
    const ticketId = store.mutate('programLaneCreate', {
      programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
      ctmSessionId: 'tl1', createdAt: '2026-11-28T00:00:00.000Z',
    }).ticket_id;
    store.mutate('programMemberUpsert', { ctmSessionId: 'em1', programId, role: 'em', ticketId: null, joinedAt: '2026-11-28T00:00:00.000Z' });
    store.mutate('programMemberUpsert', { ctmSessionId: 'tl1', programId, role: 'tl', ticketId, joinedAt: '2026-11-28T00:00:00.000Z' });
    const report = (state, at) => store.mutate('programReportAppend', { ticketId, ctmSessionId: 'tl1', state, summary: '', at });
    const stampFor = (id) => {
      // The membership map is cached per handle for PROGRAM_FIELD_TTL_MS, so each read here starts from a
      // dropped cache -- otherwise every call after the first would answer from the pre-report map.
      invalidateProgramCache({ db });
      const rows = [{ id }];
      annotateProgramRows(rows, { db });
      return rows[0].program;
    };
    // No reports at all -> the pre-change stamp.
    assert.ok(!('report' in stampFor('tl1')), 'a lane with no reports carries no report key');
    // The latest row is READY.
    report('progress', '2026-11-28T00:01:00.000Z');
    report('ready', '2026-11-28T00:02:00.000Z');
    assert.strictEqual(stampFor('tl1').report, 'ready');
    // A LATER progress report clears it (the max-id row wins).
    report('progress', '2026-11-28T00:03:00.000Z');
    assert.ok(!('report' in stampFor('tl1')), 'the newest row decides, and progress says nothing');
    // blocked and failed likewise
    report('blocked', '2026-11-28T00:04:00.000Z');
    assert.strictEqual(stampFor('tl1').report, 'blocked');
    report('failed', '2026-11-28T00:05:00.000Z');
    assert.strictEqual(stampFor('tl1').report, 'failed');
    // The EM row of the same program never carries it...
    assert.strictEqual(stampFor('em1').report, undefined);
    // ... and neither does the lane once its lane has ENDED (the row says Ended instead).
    db.prepare('UPDATE program_lanes SET ended_json = ? WHERE ticket_id = ?').run('{"keep_session":false}', ticketId);
    const ended = stampFor('tl1');
    assert.strictEqual(ended.ended, true);
    assert.ok(!('report' in ended), 'an ended lane never grows report');
  } finally {
    db.close();
  }
});

// A LOCAL row's payload/card — and so its `titleView` — is built BEFORE this pass
// stamps `program`, and that builder resolved the view membership-less (its db read is a ctm_sessions
// join carrying no lane), so a local lane worker's view kept `prefix:''` with the lane still inside
// `base`. Once the row carries its lane stamp, `annotateProgramRows` re-resolves the view with the SAME
// helper the payload/card site uses, so the two surfaces cannot drift.
test('a LOCAL lane worker row is re-resolved WITH its lane once program is stamped', () => {
  const { handle } = fakeDb();
  // The exchange/standup builder leaves a LOCAL worker row membership-less (`prefix:''`); the lane the
  // writer stamped at delegation is still inside `base`.
  const workerTitleView = { text: 'lane-one: Fix the widget', base: 'lane-one: Fix the widget', prefix: '' };
  // A local non-member and a local TL: the TL has no prefix (role 'tl'), the non-member no lane at all.
  const nonMemberTitleView = { text: 'stranger', base: 'stranger', prefix: '' };
  const tlTitleView = { text: 'lane-one: Fix the widget', base: 'Fix the widget', prefix: 'lane-one: ' };
  const rows = [
    // A payload row carries the stored title and its source (`_titleFieldsFor`); a program-titled
    // worker's source is `program` (rank 40) — lib/session-create/provider-process/parts/02-create-provider.js.
    { id: 'w-local', parentAgentSessionId: 'tl1', agentRole: 'worker', title: 'lane-one: Fix the widget', titleSource: 'program', titleView: workerTitleView },
    { id: 'stranger', title: 'stranger', titleView: nonMemberTitleView },
    { id: 'tl1', agentRole: 'tl', title: 'lane-one: Fix the widget', titleSource: 'program', titleView: tlTitleView },
  ];
  assert.strictEqual(annotateProgramRows(rows, { db: handle }), rows, 'returns the same array');
  // The lane worker's view is RE-resolved: base loses the lane it was carrying, prefix now names it.
  assert.strictEqual(rows[0].titleView.text, 'lane-one: Fix the widget');
  assert.strictEqual(rows[0].titleView.base, 'Fix the widget');
  assert.strictEqual(rows[0].titleView.prefix, 'lane-one: ');
  // A non-member row is the very object it was -- untouched.
  assert.strictEqual(rows[1].titleView, nonMemberTitleView, 'a non-member row keeps its own object');
  // A TL row has no prefix, so it is untouched too (same object, text unchanged).
  assert.strictEqual(rows[2].titleView, tlTitleView, 'a TL row keeps its own object');
  assert.strictEqual(rows[2].titleView.text, 'lane-one: Fix the widget');
});

test('the re-resolution only fires for a lane membership (extra shapes)', () => {
  const { handle } = fakeDb();
  // A lane worker with NO titleView yet: the helper mints one from the stored title.
  const noView = { id: 'w-local', parentAgentSessionId: 'tl1', agentRole: 'worker', title: 'lane-one: Fix the widget', titleSource: 'program' };
  // A worker of the program's EM (program.lane is null): membershipForRow is null -> untouched.
  const emWorkerTitleView = { text: 'no lane', base: 'no lane', prefix: '' };
  const emWorker = { id: 'w-em', parentAgentSessionId: 'em1', agentRole: 'worker', title: 'no lane', titleSource: 'program', titleView: emWorkerTitleView };
  // A worker whose stored title is ALREADY unprefixed (the writer did not stamp): base is unchanged.
  const unprefixed = { id: 'w-local', parentAgentSessionId: 'tl1', agentRole: 'worker', title: 'Fix the widget', titleSource: 'program' };
  const rows = [noView, emWorker, unprefixed];
  annotateProgramRows(rows, { db: handle });
  assert.deepStrictEqual(
    { base: noView.titleView.base, prefix: noView.titleView.prefix, text: noView.titleView.text },
    { base: 'Fix the widget', prefix: 'lane-one: ', text: 'lane-one: Fix the widget' },
    'a lane worker without a view mints the resolved one',
  );
  assert.strictEqual(emWorker.titleView, emWorkerTitleView, 'a worker of a lane-less program is untouched');
  assert.deepStrictEqual(
    { base: unprefixed.titleView.base, prefix: unprefixed.titleView.prefix },
    { base: 'Fix the widget', prefix: 'lane-one: ' },
    'an already-unprefixed stored title is not mangled',
  );
  // Idempotent: a second pass over the SAME rows yields the same view (no double prefix).
  annotateProgramRows(rows, { db: handle });
  assert.strictEqual(rows[0].titleView.base, 'Fix the widget');
  assert.strictEqual(rows[0].titleView.prefix, 'lane-one: ');
});

test('payload helper: the non-member/one-read/robustness properties are unchanged', () => {
  const { handle, calls } = fakeDb();
  const rows = [{ id: 'em1' }, { id: 'stranger' }, null, 'not-a-row'];
  assert.strictEqual(annotateProgramRows(rows, { db: handle }), rows);
  assert.strictEqual(calls.prepare, 1, 'one read for the whole list');
  assert.deepStrictEqual(rows[0].program, { ...EM_STAMP, emPinned: false });
  assert.strictEqual(rows[1].program, null);
  assert.strictEqual(rows[2], null, 'a null entry is left alone');
  assert.strictEqual(rows[3], 'not-a-row');
  assert.deepStrictEqual(annotateProgramRows([], { db: handle }), []);
  // an unreadable handle degrades to "no program" for local rows, never throws -- and still keeps a
  // remote row's stamp (the hub cannot read its own table, the box's answer is not ours to drop).
  const throwing = { prepare() { throw new Error('no such table: program_members'); } };
  const degraded = [{ id: 'em1' }, { id: 'box-a-em', machine: 'box-a', program: { ...BOX_A_EM_STAMP } }];
  assert.strictEqual(annotateProgramRows(degraded, { db: throwing }), degraded);
  assert.strictEqual(degraded[0].program, null);
  assert.deepStrictEqual(degraded[1].program, BOX_A_EM_STAMP);
});

// --- `program.emPinned` rides every
// LOCAL member row of a program whose EM row is in the SAME list. The value is copied from the EM row's
// own `lifecyclePinned` (the box that owns the program is the only one that knows it); an ABSENT EM row
// leaves the key ABSENT (never defaulted to false), so a client can tell "EM here, unpinned" from "EM not
// in this list". A remote row is never touched — it keeps whatever its own machine delivered. ----------

test('the pin rides every LOCAL member row — pinned true, unpinned false, EM absent means no key', () => {
  const { handle } = fakeDb();

  // (1) the EM row is present and PINNED: both local member rows carry emPinned:true.
  const pinned = [{ id: 'em1', lifecyclePinned: true }, { id: 'tl1' }];
  annotateProgramRows(pinned, { db: handle });
  assert.deepStrictEqual(pinned[0].program, { ...EM_STAMP, emPinned: true }, 'the EM row carries the pin');
  assert.deepStrictEqual(pinned[1].program, { ...TL_STAMP, emPinned: true }, 'the TL row carries the same pin');

  // (2) the EM row is present and UNPINNED: false on both (the client can tell this from case 3).
  const unpinned = [{ id: 'em1' }, { id: 'tl1' }];
  annotateProgramRows(unpinned, { db: handle });
  assert.deepStrictEqual(unpinned[0].program, { ...EM_STAMP, emPinned: false });
  assert.deepStrictEqual(unpinned[1].program, { ...TL_STAMP, emPinned: false });

  // (3) the EM row is NOT in the list: the key is ABSENT on the TL row, never defaulted to false.
  const noEm = [{ id: 'tl1' }];
  annotateProgramRows(noEm, { db: handle });
  assert.deepStrictEqual(noEm[0].program, TL_STAMP, 'no EM row in the list -> the pre-change stamp, key for key');
  assert.ok(!('emPinned' in noEm[0].program), 'the field is absent, not false');

  // (4) the snake_case alias `lifecycle_pinned` reads the same as `lifecyclePinned`.
  const snake = [{ id: 'em1', lifecycle_pinned: true }, { id: 'tl1' }];
  annotateProgramRows(snake, { db: handle });
  assert.deepStrictEqual(snake[1].program, { ...TL_STAMP, emPinned: true }, 'lifecycle_pinned is read too');
});

test('a remote row keeps the program (incl. emPinned) its own machine delivered, byte-for-byte', () => {
  const { handle } = fakeDb();
  const delivered = { id: 'box-a-prog', label: 'Example Program', role: 'tl', ticketId: 'tk9', lane: 'transform', emPinned: true };
  const deliveredFalse = { id: 'box-a-prog', label: 'Example Program', role: 'tl', emPinned: false };
  const deliveredEm = { id: 'box-a-prog', label: 'Example Program', role: 'em', emPinned: true };
  const rows = [
    { id: 'box-a-tl', machine: 'box-a', program: delivered },
    { id: 'box-a-tl-2', machine: 'box-a', program: deliveredFalse },
    // a remote row that reuses the LOCAL EM's id: box-a's own delivered value must survive, even though
    // the LOCAL row below makes the hub believe the program is pinned.
    { id: 'em1', machine: 'box-a', program: deliveredEm },
    { id: 'em1', lifecyclePinned: true }, // the LOCAL EM row (program p1), pinned
  ];
  annotateProgramRows(rows, { db: handle });
  assert.strictEqual(rows[0].program, delivered, 'the very object, not a copy');
  assert.strictEqual(rows[1].program, deliveredFalse, 'an arrived false stays false');
  assert.strictEqual(rows[2].program, deliveredEm, 'a remote row reusing a local id is not recomputed');
  assert.deepStrictEqual(rows[3].program, { ...EM_STAMP, emPinned: true }, 'only the LOCAL row is stamped');
});

test('the single-row helper stamps emPinned on the EM row only, never on a TL row', () => {
  const { handle } = fakeDb();
  // The EM row: its own pin IS known here, so it is stamped.
  assert.deepStrictEqual(
    programFieldForRow({ id: 'em1', lifecyclePinned: true }, { db: handle }),
    { ...EM_STAMP, emPinned: true },
  );
  // A TL row: the pin lives on the EM's row, which this helper never sees -> the key stays ABSENT.
  const tl = programFieldForRow({ id: 'tl1' }, { db: handle });
  assert.deepStrictEqual(tl, TL_STAMP);
  assert.ok(!('emPinned' in tl), 'the single-row path never guesses the pin for a non-EM row');
  // A non-member is still null.
  assert.strictEqual(programFieldForRow({ id: 'stranger' }, { db: handle }), null);
});
