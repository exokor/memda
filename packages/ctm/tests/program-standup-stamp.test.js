'use strict';

// The phone standup cards — the ONLY source of the phone's home list (`/api/sessions/standup`, materialized snapshot
// + incremental cache) — must carry the `program: {id, label, role, ticketId} | null` field
// (lib/program/payload-program.js) for a member and `null` for everyone else, and the incremental
// (`since=`) diff must RE-SEND a card whose only change is `program`.
//
// The stamp lives in lib/session-standup.js `buildSessionStandupSnapshot` (the one card producer
// `server/parts/19-mark-server.js#_buildStandupSnapshot` calls and stores), not in that server part:
// tests-integration/standup-remote-machine-rows.test.js slices `_buildStandupSnapshot` into a
// `new Function(...deps)` whose fixed dep list has no `require`, so an inline require there would
// throw "require is not defined".
//
// Tier: unit. No port, no server boot, no child process: the program tables live on an in-memory
// better-sqlite3 handle installed as a db double at db.js's module path.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const { buildSessionStandupSnapshot } = require('../lib/session-standup');
const { createStandupIncrementalCache } = require('../lib/standup-incremental');
const { invalidateProgramCache } = require('../lib/program/payload-program');
const { PROGRAM_STORE_DDL } = require('../lib/migrations/v64-program-store');

const MEMBER_ID = 'ctm-standup-member';
const PLAIN_ID = 'ctm-standup-plain';
const PROGRAM_ID = 'prog-standup';
const PROGRAM_SLUG = 'standup-program';

function literalSnapshot(sessions) {
  return {
    generatedAt: '2026-11-05T10:00:00.000Z',
    counts: { total: sessions.length },
    bucketCounts: {},
    lanes: [],
    sessions,
  };
}

/** `program` is a plain data field on the CARD, so it rides along wherever the card is re-sent. */
test('AC-7b-d: the incremental diff re-sends a card whose only change is `program`', () => {
  const cache = createStandupIncrementalCache();
  const card = (program) => ({
    id: 's1', title: 'One', lane: 'running', status: 'running',
    ...(program === undefined ? {} : { program }),
  });
  const withoutProgram = cache.buildResponse(literalSnapshot([card(undefined)]));
  const asMember = cache.buildResponse(literalSnapshot([card({
    id: PROGRAM_ID, slug: PROGRAM_SLUG, role: 'tl', ticketId: null,
  })]), withoutProgram.revision);

  assert.equal(asMember.incremental, true);
  assert.equal(asMember.unchanged, false);
  assert.deepEqual(asMember.sessions.map((session) => session.id), ['s1']);
  assert.deepEqual(asMember.sessions[0].program, { id: PROGRAM_ID, slug: PROGRAM_SLUG, role: 'tl', ticketId: null });

  // And back out of the program: `null` is a change too (a client must be able to drop the group).
  const backToNull = cache.buildResponse(literalSnapshot([card(null)]), asMember.revision);
  assert.equal(backToNull.unchanged, false);
  assert.deepEqual(backToNull.sessions.map((session) => session.id), ['s1']);
  assert.equal(backToNull.sessions[0].program, null);
});

test('AC-7b-d: a real snapshot stamps `program` for a member and null for everyone else', () => {
  // The card producer calls `annotateProgramRows(cards, {})` — no deps named — so the membership
  // read routes through the production module (`defaultDeps()` -> db.js -> `dbFor('programs')`).
  // Installing a db double at db.js's own module path (the idiom tests/approval-auto-pause.test.js
  // and tests/program-board-route.test.js use) therefore exercises that real routing branch while
  // keeping the unit tier: in-memory SQLite, no ladder, no port, no child process.
  const dbPath = require.resolve('../db');
  const saved = require.cache[dbPath];
  const db = new Database(':memory:');
  db.exec(PROGRAM_STORE_DDL);
  // The payload's label JOINs the EM session's title
  // the real core handle carries ctm_sessions, so the double does too.
  db.exec('CREATE TABLE ctm_sessions (id TEXT PRIMARY KEY, title TEXT)');
  db.prepare('INSERT INTO ctm_sessions (id, title) VALUES (?, ?)').run('ctm-em', 'standup em');
  db.prepare(`
    INSERT INTO programs (id, slug, title, em_ctm_session_id, charter_json, charter_version, state, created_at, updated_at, ended_at)
    VALUES (?, ?, 'Standup Program', 'ctm-em', '{"goal_md":"go"}', 1, 'active', '2026-11-05T00:00:00Z', '2026-11-05T00:00:00Z', NULL)
  `).run(PROGRAM_ID, PROGRAM_SLUG);
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: { db, dbFor: () => db, getDomainDb: () => db },
  };

  try {
    const now = Date.parse('2026-11-05T10:00:00.000Z');
    const build = () => buildSessionStandupSnapshot({
      now,
      sessions: [
        { id: MEMBER_ID, label: 'Member', terminalLive: true, standupStatus: 'running', lastActivity: now - 1_000 },
        { id: PLAIN_ID, label: 'Plain', terminalLive: true, standupStatus: 'running', lastActivity: now - 2_000 },
      ],
    });

    // Before the session joins: everyone is a non-member, and the field is PRESENT (null), never
    // omitted — a client can tell "no program" from "not asked".
    const beforeJoin = build();
    const beforeById = new Map(beforeJoin.sessions.map((card) => [card.id, card]));
    assert.equal(beforeById.get(MEMBER_ID).program, null);
    assert.equal(beforeById.get(PLAIN_ID).program, null);
    assert.ok(beforeJoin.lanes.every((lane) => lane.sessions.every((card) => 'program' in card)),
      'the lane copies are the same card objects, so they carry it too');

    db.prepare(`
      INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id, rulings_seen_version, joined_at)
      VALUES (?, ?, 'tl', NULL, 0, '2026-11-05T00:00:00Z')
    `).run(MEMBER_ID, PROGRAM_ID);
    invalidateProgramCache({});

    const cache = createStandupIncrementalCache();
    const first = cache.buildResponse(beforeJoin);
    const afterJoin = build();
    const afterById = new Map(afterJoin.sessions.map((card) => [card.id, card]));
    assert.deepEqual(afterById.get(MEMBER_ID).program, {
      id: PROGRAM_ID, label: 'standup em', role: 'tl', ticketId: null, lane: null, emSessionId: 'ctm-em',
    });
    assert.equal(afterById.get(PLAIN_ID).program, null);

    // The phone's incremental (`since=`) response: the member card is re-sent WITH its program.
    const delta = cache.buildResponse(afterJoin, first.revision);
    assert.equal(delta.incremental, true);
    assert.equal(delta.unchanged, false);
    assert.deepEqual(delta.sessions.map((card) => card.id), [MEMBER_ID]);
    assert.deepEqual(delta.sessions[0].program, {
      id: PROGRAM_ID, label: 'standup em', role: 'tl', ticketId: null, lane: null, emSessionId: 'ctm-em',
    });
  } finally {
    if (saved) require.cache[dbPath] = saved;
    else delete require.cache[dbPath];
    try { db.close(); } catch { /* the double is done */ }
  }
});
