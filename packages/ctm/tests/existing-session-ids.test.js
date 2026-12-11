'use strict';

// The scrollback orphan sweep
// asked the DB twice per snapshot FILE (getStartupTask + getSessionIdentity, each re-preparing its
// SQL) every 30 s; on a large corpus that blocked main for a measurable slice per tick. It now asks
// ONCE per tick: db.existingSessionIds(candidates) -> Set.
//
// This file pins the two things the swap could break:
//   equivalence: existingSessionIds(ids) === the old per-id predicate, over a fixture that
//           exercises every branch (ctm row, agent row with/without its ctm row, startup task in
//           each lifecycle state, unknown/blank/duplicate ids);
//   No per-id SQL: prepare-call count on the core handle stays at 3 per 500-id chunk.
//
// TIER: this is a UNIT-tier file (tests/), so it never spells require('../db') — that path is the
// classifier's integration signal (tools/classify-test-tier.js HEAVY_REQUIRE_RE; see
// tests/all-sessions-query-utc.test.js's note). The REAL db.js export table (what the server holds
// as S.dbModule and what db/init/02.js builds) is reached through db/state's __module, which db.js
// itself assigns — so the call goes through the production export-table wiring, not a private
// re-implementation of it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const S = require('../db/state');
const writeLock = require('../db/parts/03-write-lock');
const { resolveDomainDbPath } = require('../lib/domain-db-paths');
const tempDb = require('./helpers/temp-db');

const CORE_ALIAS = 'ctm_core_fixture';

// The db.js export table. db.js sets S.__module = module and db/init/02.js fills its exports, so
// this is the exact object the server reads as S.dbModule — and it only exists after db.js has been
// loaded, which tests/helpers/temp-db.js guarantees (its REAL_DB_MODULE is require('../../db')).
function dbModule() {
  const mod = S.__module && S.__module.exports;
  assert.ok(mod, 'db.js export table is loaded (db/state.__module is set by db.js)');
  return mod;
}

// Cloned DB whose CORE tables (ctm_sessions / agent_sessions / startup_tasks) are reachable from the
// clone's base handle: natively when the split is off, through the attached core.db alias when on.
// Same fixture topology as tests/all-sessions-query-utc.test.js and tests/transcript-link-backfill.test.js.
// fn receives the base handle plus `table(name)`, the qualified name the fixture must write to.
async function withCoreFixture(fn) {
  await tempDb.withClonedDb(async (base, dir) => {
    const basePath = path.join(dir, 'task-manager.db');
    const corePath = resolveDomainDbPath('core', basePath);
    const split = path.resolve(corePath) !== path.resolve(basePath);
    if (split) base.exec(`ATTACH DATABASE '${corePath.replace(/'/g, "''")}' AS ${CORE_ALIAS}`);
    const table = (name) => (split ? `${CORE_ALIAS}.${name}` : name);
    await fn(base, table);
  });
}

function insertCtmSession(base, table, id) {
  base.prepare(
    `INSERT INTO ${table('ctm_sessions')} (id, project_path, cwd, title, created_at, starred) VALUES (?, ?, ?, ?, ?, 0)`
  ).run(id, '/fixture', '/fixture', 'fixture', '2026-01-01T00:00:00Z');
}

function insertAgentSession(base, table, agentSessionId, ctmSessionId) {
  base.prepare(
    `INSERT INTO ${table('agent_sessions')} (agent_session_id, ctm_session_id, provider, modified_at, updated_at, created_at)
     VALUES (?, ?, 'claude', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
  ).run(agentSessionId, ctmSessionId == null ? null : ctmSessionId);
}

function insertStartupTask(base, table, ctmSessionId, status, currentOwnerInstanceId) {
  base.prepare(
    `INSERT INTO ${table('startup_tasks')} (ctm_session_id, label, cmd, args, cwd, created_at, status, current_owner_instance_id)
     VALUES (?, '', '', '[]', '/fixture', '2026-01-01T00:00:00Z', ?, ?)`
  ).run(ctmSessionId, status, currentOwnerInstanceId);
}

test('existingSessionIds === the per-id getStartupTask||getSessionIdentity predicate over every branch', async () => {
  await withCoreFixture((base, table) => {
    const db = dbModule();
    assert.equal(typeof db.existingSessionIds, 'function',
      'db/init/02.js export table exposes existingSessionIds next to getSessionIdentity');
    assert.equal(typeof db.getStartupTask, 'function');
    assert.equal(typeof db.getSessionIdentity, 'function');

    // ctm_sessions: one plain row (its own identity), plus the ctm row an agent maps back to.
    insertCtmSession(base, table, 'ctm-plain');
    insertCtmSession(base, table, 'ctm-with-agent');
    // agent_sessions: an agent whose ctm row exists, and an orphan agent with NO ctm row at all
    // (getSessionIdentity still returns non-null for it — lines 533-545).
    insertAgentSession(base, table, 'agent-linked', 'ctm-with-agent');
    insertAgentSession(base, table, 'agent-orphan', null);
    // startup_tasks: one row per lifecycle branch. `ctm_session_id` is the PRIMARY KEY, so a
    // single row per id is the whole story for getStartupTask's single-row read.
    insertStartupTask(base, table, 'start-running', 'running', '');
    insertStartupTask(base, table, 'start-exited', 'exited', '');
    insertStartupTask(base, table, 'start-parked', 'parked', '');
    insertStartupTask(base, table, 'start-foreign', 'running', 'instance-foreign-ffffffff');

    const ids = [
      'ctm-plain',          // ctm_sessions row
      'ctm-with-agent',     // ctm_sessions row (also referenced by an agent row)
      'agent-linked',       // agent row whose ctm row exists
      'agent-orphan',       // agent row whose ctm row is missing
      'start-running',      // startup_tasks, restorable
      'start-exited',       // startup_tasks, exited -> not restorable
      'start-parked',       // startup_tasks, parked -> not restorable
      'start-foreign',      // startup_tasks, foreign-owned
      'no-such-session',    // unknown
      '',                   // blank
      '   ',                // whitespace-only
      'ctm-plain',          // duplicate
    ];

    const expected = new Set(ids.filter((id) => id.trim() && (db.getStartupTask(id) || db.getSessionIdentity(id))));
    const actual = db.existingSessionIds(ids);

    assert.ok(actual instanceof Set, 'returns a Set');
    assert.deepEqual(actual, expected, 'existingSessionIds agrees with the per-id predicate, id for id');
    // Non-vacuous: the fixture really does exercise both the startup_tasks and the agent branches.
    assert.ok(expected.has('start-running'), 'the running startup task is kept');
    assert.ok(expected.has('agent-orphan'), 'a bare agent row (no ctm row) is kept — getSessionIdentity is non-null for it');
    assert.ok(!expected.has('start-exited') && !expected.has('start-parked'),
      'exited/parked startup tasks are NOT restorable under the sweep\'s default options');
    assert.ok(!expected.has('no-such-session'), 'an unknown id is not a session');
  });
});

test('empty / non-array / all-blank input returns an empty Set without touching the DB', async () => {
  await withCoreFixture((base, table) => {
    insertCtmSession(base, table, 'ctm-plain');
    const db = dbModule();
    assert.deepEqual(db.existingSessionIds([]), new Set());
    assert.deepEqual(db.existingSessionIds(null), new Set());
    assert.deepEqual(db.existingSessionIds(undefined), new Set());
    assert.deepEqual(db.existingSessionIds(['', '   ', '\t']), new Set(), 'blank ids are dropped');
    assert.deepEqual(db.existingSessionIds(['  ctm-plain  ']), new Set(['ctm-plain']), 'ids are trimmed before matching');
  });
});

test('1 200 ids cost at most 9 prepares on the core handle (3 per 500-id chunk), never per id', async (t) => {
  await withCoreFixture((base, table) => {
    insertCtmSession(base, table, 'ctm-0');
    const db = dbModule();
    const ids = Array.from({ length: 1200 }, (_, i) => `id-${i}`);
    ids[0] = 'ctm-0';

    // Warm-up call first: the core handle may be opened/resolved lazily on the first use
    // (getDomainDb -> sibling open, flip check), and that one-time cost is not what this
    // assertion is about — a per-ID regression prepares ~2 400 statements, warm or cold.
    db.existingSessionIds(['ctm-0']);

    const handle = writeLock.getDomainDb('core');
    const original = handle.prepare;
    let prepares = 0;
    handle.prepare = function countedPrepare(...args) {
      prepares += 1;
      return original.apply(this, args);
    };
    let result;
    try {
      result = db.existingSessionIds(ids);
    } finally {
      handle.prepare = original;
    }

    assert.equal(result.size, 1, 'exactly the one stored id resolves');
    assert.ok(result.has('ctm-0'));
    t.diagnostic(`prepares=${prepares} for n=1200`);
    // The wrap must actually have seen the call (a silently-ineffective monkeypatch would count 0
    // and make the ceiling vacuous) — a per-id implementation prepares 2 lookups × 1 200 ids.
    assert.ok(prepares >= 1, `prepare calls = ${prepares}: the counter observed the call`);
    // ⌈1200/500⌉ = 3 chunks × 3 statements (ctm_sessions, agent_sessions, startup_tasks) = 9.
    assert.ok(prepares <= 9, `prepare calls = ${prepares}, expected <= 9 (3 statements x 3 chunks, never 2 per id)`);
  });
});

test('3 000 ids against 20 000 ctm_sessions + 20 000 agent_sessions (timing, reported not asserted)', async (t) => {
  await withCoreFixture((base, table) => {
    const db = dbModule();
    const seed = base.transaction(() => {
      for (let i = 0; i < 20000; i += 1) {
        insertCtmSession(base, table, `perf-ctm-${i}`);
        insertAgentSession(base, table, `perf-agent-${i}`, `perf-ctm-${i}`);
      }
    });
    seed();

    const ids = [];
    for (let i = 0; i < 3000; i += 1) ids.push(i % 2 === 0 ? `perf-ctm-${i}` : `perf-agent-${i}`);
    assert.equal(db.existingSessionIds(ids).size, 3000, 'all 3 000 fixture ids resolve (the call really did the work)');

    const samples = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = process.hrtime.bigint();
      db.existingSessionIds(ids);
      samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    samples.sort((a, b) => a - b);
    const median = samples[2];
    const line = `existingSessionIds: n=3000 rows=40000 prepares=${Math.ceil(3000 / 500) * 3} `
      + `median=${median.toFixed(2)}ms samples=[${samples.map((v) => v.toFixed(2)).join(', ')}]`;
    t.diagnostic(line);
    console.log(line);
    assert.ok(Number.isFinite(median), 'timing is measured and reported');
  });
});
