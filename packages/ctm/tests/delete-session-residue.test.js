'use strict';

// Session-delete residue in the core tables.
//
// The report found two session-scoped CORE tables that survive a CTM session delete:
//   * session_workspace_activity — created by migrations/v38-session-workspace-activity.js,
//     written by lib/storage/session-workspace-activity-store.js (UPSERT/read only, no FK);
//   * scrollback_identity — db/parts/12-run-migrations.js, previously swept only at boot
//     (db/parts/25-get-session-3.js cleanupOrphanScrollbackIdentities).
// Both belong on lib/delete-ctm-session-saga.js's CORE_CLEANUP_TABLES, which is ALSO the list
// db.js's flag-off deleteCtmSession consumes, so one entry fixes both delete paths.
//
// Real (isolated, cloned) schema, never a bare db.initDb(): the shared tests/helpers/temp-db
// fixture builds the current schema once and copies it. The core/firehose/telemetry handles come
// from db.js's own write-lock module (the same getDomainDb() the production delete path uses), so
// the fixture exercises the real topology (agent_sessions/ctm_sessions are CORE on a split clone).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const tempDb = require('./helpers/temp-db');
const writeLock = require('../db/parts/03-write-lock');
const {
  runDeleteCtmSessionSaga,
  CORE_CLEANUP_TABLES,
} = require('../lib/delete-ctm-session-saga');
const { createSessionWorkspaceActivityStore } = require('../lib/storage/session-workspace-activity-store');

function countWhere(core, table, column, value) {
  return core.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`).get(value).n;
}

test('the saga sweeps session_workspace_activity + scrollback_identity for the deleted session, keeps a second session, and writes the tombstone', async () => {
  // The list itself is the contract: a table missing from it survives every delete path.
  assert.equal(CORE_CLEANUP_TABLES.some(([table]) => table === 'session_workspace_activity'), true,
    'session_workspace_activity must be on CORE_CLEANUP_TABLES');
  assert.equal(CORE_CLEANUP_TABLES.some(([table]) => table === 'scrollback_identity'), true,
    'scrollback_identity must be on CORE_CLEANUP_TABLES');

  await tempDb.withClonedDb(async () => {
    const core = writeLock.getDomainDb('core');
    const firehose = writeLock.getDomainDb('firehose');
    const telemetry = writeLock.getDomainDb('telemetry');
    const now = new Date().toISOString();

    for (const id of ['wp7-gone', 'wp7-keep']) {
      core.prepare('INSERT INTO ctm_sessions (id, provider, created_at) VALUES (?, ?, ?)').run(id, 'claude', now);
      core.prepare('INSERT INTO session_workspace_activity (session_id, session_epoch, state_json) VALUES (?, ?, ?)')
        .run(id, 1, JSON.stringify({ sessionId: id, sessionEpoch: 1 }));
      core.prepare('INSERT INTO scrollback_identity (ctm_session_id) VALUES (?)').run(id);
    }

    runDeleteCtmSessionSaga({ core, firehose, telemetry, ctmSessionId: 'wp7-gone' });

    // The deleted session's rows are gone from both tables.
    assert.equal(countWhere(core, 'session_workspace_activity', 'session_id', 'wp7-gone'), 0,
      'session_workspace_activity row for the deleted session must be removed');
    assert.equal(countWhere(core, 'scrollback_identity', 'ctm_session_id', 'wp7-gone'), 0,
      'scrollback_identity row for the deleted session must be removed');
    assert.equal(countWhere(core, 'ctm_sessions', 'id', 'wp7-gone'), 0,
      'the authoritative ctm_sessions row must be gone');

    // A second session is untouched (no over-deletion).
    assert.equal(countWhere(core, 'session_workspace_activity', 'session_id', 'wp7-keep'), 1,
      'another session keeps its workspace-activity row');
    assert.equal(countWhere(core, 'scrollback_identity', 'ctm_session_id', 'wp7-keep'), 1,
      'another session keeps its scrollback_identity row');
    assert.equal(countWhere(core, 'ctm_sessions', 'id', 'wp7-keep'), 1,
      'another session keeps its ctm_sessions row');

    // ctm_session_tombstones is retained BY DESIGN (saga header) — the delete must have written it.
    assert.equal(countWhere(core, 'ctm_session_tombstones', 'ctm_session_id', 'wp7-gone'), 1,
      'the delete writes a durable tombstone for the removed session');
  });
});

test('the epoch fence still rejects a callback for a deleted session — no row is resurrected', async () => {
  await tempDb.withClonedDb(async () => {
    const core = writeLock.getDomainDb('core');
    const firehose = writeLock.getDomainDb('firehose');
    const telemetry = writeLock.getDomainDb('telemetry');
    const store = createSessionWorkspaceActivityStore(() => core);
    const id = 'wp7-fence';
    core.prepare('INSERT INTO ctm_sessions (id, provider, created_at) VALUES (?, ?, ?)').run(id, 'claude', new Date().toISOString());
    const begun = store.beginSessionWorkspaceEpoch(id);
    assert.equal(begun.sessionEpoch, 1, 'the epoch starts at 1');
    assert.equal(countWhere(core, 'session_workspace_activity', 'session_id', id), 1);

    runDeleteCtmSessionSaga({ core, firehose, telemetry, ctmSessionId: id });
    assert.equal(countWhere(core, 'session_workspace_activity', 'session_id', id), 0, 'row removed by the delete');

    // A late in-flight callback for the now-deleted session: the store reads no prior row and
    // rejects with epoch_not_started, so nothing is written back — the strongest form of the
    // fence (absence rejects every epoch, not just a stale one).
    const applied = store.applySessionWorkspaceActivity({ sessionId: id, sessionEpoch: 1 });
    assert.equal(applied.accepted, false);
    assert.equal(applied.reason, 'epoch_not_started');
    assert.equal(countWhere(core, 'session_workspace_activity', 'session_id', id), 0,
      'a post-delete callback must not resurrect the row');
  });
});
