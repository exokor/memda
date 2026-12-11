'use strict';
// Regression test for orphan startup_tasks rows.
//
// Before the fix, server.js did `addStartupTask(...); upsertSession(...);` in
// two separate try/catch blocks. If `upsertSession` threw E_CROSS_TAB_CLAIM
// (two CTM tabs racing for the same agent_session_id), the startup_task row
// had already been written and stayed behind as an orphan.
//
// `createSessionWithStartupTask` wraps both in one SQLite transaction, so the
// failure path leaves the DB clean.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const tempDb = require('../tests/helpers/temp-db');

let db;
let tmpDir;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-startup-atomic-'));
  process.env.CTM_DATA_DIR = tmpDir;
  delete require.cache[require.resolve('../db.js')];
  db = require('../db.js');
  db.initDb();
});

after(() => {
  try { db.closeDb && db.closeDb(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('createSessionWithStartupTask writes both rows on success', () => {
  const id = 'tab-success-0000-0000-0000-000000000001';
  const agentId = 'agent-success-0000-0000-0000-000000000001';

  db.createSessionWithStartupTask({
    sessionId: id,
    label: 'My Session',
    cmd: 'claude',
    args: ['--resume', agentId],
    cwd: '/tmp/test-cwd',
    model_id: null,
    sessionData: {
      agentSessionId: agentId,
      provider: 'claude',
      cwd: '/tmp/test-cwd',
      title: 'My Session',
      projectPath: '/tmp/test-cwd',
    },
  });

  const task = db.getStartupTask(id);
  assert.ok(task, 'startup_task row should exist');
  assert.strictEqual(task.label, 'My Session');
  assert.strictEqual(task.cmd, 'claude');
  assert.strictEqual(task.status, 'running');
  assert.ok(task.ctm_pid > 0);
  assert.ok(task.ctm_instance_id);
  assert.ok(task.last_heartbeat);

  const session = db.getDomainDb('core').prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(id);
  assert.ok(session, 'ctm_sessions row should exist');

  const agent = db.getDomainDb('core').prepare('SELECT * FROM agent_sessions WHERE agent_session_id = ?').get(agentId);
  assert.ok(agent, 'agent_sessions row should exist');
  assert.strictEqual(agent.ctm_session_id, id);
});

test('createSessionWithStartupTask rolls back BOTH rows on cross-tab claim conflict', () => {
  const sharedAgent = 'agent-conflict-0000-0000-0000-000000000001';
  const tabA = 'tab-a-conflict-0000-0000-0000-00000000001';
  const tabB = 'tab-b-conflict-0000-0000-0000-00000000001';

  // Tab A claims agent_session X successfully.
  db.createSessionWithStartupTask({
    sessionId: tabA,
    label: 'Tab A',
    cmd: 'claude',
    args: [],
    cwd: '/tmp/test-cwd-a',
    sessionData: {
      agentSessionId: sharedAgent,
      provider: 'claude',
      cwd: '/tmp/test-cwd-a',
      title: 'Tab A',
      projectPath: '/tmp/test-cwd-a',
    },
  });
  assert.ok(db.getStartupTask(tabA), 'tab A startup_task should exist');

  // Tab B tries to claim the same agent_session_id → upsertSession throws
  // E_CROSS_TAB_CLAIM. The transaction must roll back BOTH the startup_task
  // insert AND the ctm_sessions insert for tab B.
  assert.throws(
    () => db.createSessionWithStartupTask({
      sessionId: tabB,
      label: 'Tab B',
      cmd: 'claude',
      args: [],
      cwd: '/tmp/test-cwd-b',
      sessionData: {
        agentSessionId: sharedAgent,
        provider: 'claude',
        cwd: '/tmp/test-cwd-b',
        title: 'Tab B',
        projectPath: '/tmp/test-cwd-b',
      },
    }),
    (err) => err.code === 'E_CROSS_TAB_CLAIM'
  );

  // Verify rollback: NEITHER tab B's startup_task NOR its ctm_sessions row
  // should exist.
  assert.strictEqual(db.getStartupTask(tabB), null, 'tab B startup_task should NOT exist after rollback');
  const tabBSession = db.getDomainDb('core').prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(tabB);
  assert.strictEqual(tabBSession, undefined, 'tab B ctm_sessions row should NOT exist after rollback');

  // Tab A's data must be untouched.
  assert.ok(db.getStartupTask(tabA), 'tab A startup_task should still exist');
  const tabASession = db.getDomainDb('core').prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(tabA);
  assert.ok(tabASession, 'tab A ctm_sessions row should still exist');
});

// ── startup-task origin preservation across re-creates ──
// `startup_tasks.origin_instance_id` is WRITE-ONCE, and `_insertStartupTaskRow` used a bare
// `INSERT OR REPLACE` — which DELETES and re-inserts the row, so it re-stamped the origin with
// whatever instance was running at the moment of the re-create. Every re-create (crash recovery,
// restoring an exited session, an import that overwrites) therefore destroyed the only record of
// WHERE the session was first created. That column is what the hub's machine routing keys on
// (`machines.instance_id` is the box's minted identity, and a foreign origin is the
// evidence a session belongs to another box), so clobbering it silently re-homes another host's
// sessions onto this one. The fix preserves a recorded origin and fills from this instance only
// when the column is blank — the same fill-if-blank shape the sync/ownership writers use.
//
// NOTE: the regression is observable only for a FOREIGN (or re-minted) origin: on the ordinary
// single-instance path "preserve" and "re-stamp" write the same value, which is why no existing
// test caught it. Both halves are asserted below.
test('a re-created startup task keeps its recorded origin_instance_id', () => {
  const id = 'tab-origin-0000-0000-0000-000000000001';
  const core = db.getDomainDb('core');
  const rowOf = () => core.prepare('SELECT origin_instance_id, current_owner_instance_id FROM startup_tasks WHERE ctm_session_id = ?').get(id);

  // 1) The first create stamps this instance as the origin (unchanged behaviour).
  db.addStartupTask(id, 'first create', 'claude', [], '/tmp/origin');
  const first = rowOf();
  assert.ok(first, 'the first create writes the row');
  assert.ok(first.origin_instance_id, 'the first create stamps an origin');
  const localInstanceId = db.getCurrentHostedInstanceId();
  assert.strictEqual(first.origin_instance_id, localInstanceId, 'a brand-new row\'s origin is this instance');

  // 2) A FOREIGN origin (the session was created on another box, or this database's identity was
  //    re-minted since) must survive a re-create. Pre-fix, INSERT OR REPLACE re-stamped it, so
  //    this assertion failed with the local id.
  core.prepare('UPDATE startup_tasks SET origin_instance_id = ? WHERE ctm_session_id = ?')
    .run('ctm-box-origin-0001', id);
  db.addStartupTask(id, 're-create', 'claude', [], '/tmp/origin');
  assert.strictEqual(
    rowOf().origin_instance_id, 'ctm-box-origin-0001',
    'a re-create must NOT re-stamp a recorded origin — the hub routes a session by it'
  );
  assert.equal(
    core.prepare('SELECT COUNT(*) n FROM startup_tasks WHERE ctm_session_id = ?').get(id).n, 1,
    'the re-create replaces in place (still exactly one row)'
  );

  // 3) The other half of fill-if-blank: a BLANK origin is still filled from this instance, so a
  //    legacy row (pre-origin schema, or one whose origin was never recorded) is not left
  //    permanently un-attributed.
  core.prepare("UPDATE startup_tasks SET origin_instance_id = '' WHERE ctm_session_id = ?").run(id);
  db.addStartupTask(id, 're-create blank', 'claude', [], '/tmp/origin');
  assert.strictEqual(
    rowOf().origin_instance_id, localInstanceId,
    'a blank origin is filled from this instance'
  );
});

// ── native mTLS lead owner row ──
// A brand-new native Claude session with a ROUTED subagent pick registers an mtls-v1 lead token and
// persists its `session_lead_token` row. That table's `ctm_session_id` REFERENCES ctm_sessions(id), and
// for a NEW session the ctm_sessions row is written by `createSessionWithStartupTask` — which runs AFTER
// the preparation. Writing the token row during preparation therefore failed with
// "FOREIGN KEY constraint failed" and the routed subagent was silently dropped. The row now rides the
// SAME create transaction as workerRow does, after upsertSession has written the parent row.
const NATIVE_LEAD_FINGERPRINT = 'f'.repeat(64);
const NATIVE_LEAD_SETTINGS_REF = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
// The EXACT payload prepareLeadWorkerProxy hands to the create transaction (lib/session-create/
// lead-route-launch.js: SUBAGENT_PICK_ROUTE_ID / SUBAGENT_PICK_ALIAS / WORKER_MODEL_ALIAS).
function nativeLeadTokenRow(sessionId, token, processGeneration, providerThreadId) {
  return {
    ctmSessionId: sessionId, agent: 'claude', routeId: '@subagent-pick', alias: 'anthropic-oauth',
    model: 'memda-worker', token, bindings: [], processGeneration, transitionId: null, providerThreadId,
    profileFingerprint: null, factsRevision: null,
    nativeTransport: 'mtls-v1', nativeCertFingerprint: NATIVE_LEAD_FINGERPRINT, nativeSettingsRef: NATIVE_LEAD_SETTINGS_REF,
  };
}
function sessionDataFor(sessionId, agentId, title) {
  return { agentSessionId: agentId, provider: 'claude', cwd: `/tmp/${sessionId}`, title, projectPath: `/tmp/${sessionId}` };
}
function coreRow(table, column, value) {
  return db.getDomainDb('core').prepare(`SELECT * FROM ${table} WHERE ${column} = ?`).get(value);
}

test('the preparation-time token write is the FK failure; the create transaction carries it', () => {
  const id = 'tab-native-owner-0000-0000-0000-00000000001';
  const agentId = 'agent-native-owner-0000-0000-0000000001';
  const token = `ctml_${'1'.repeat(32)}`;
  const leadTokenRow = nativeLeadTokenRow(id, token, 41, 'native-owner-thread');

  // (1) The bug: with NO ctm_sessions row yet, the preparation's own write cannot satisfy the FK.
  assert.throws(
    () => db.setSessionLeadToken(leadTokenRow),
    /FOREIGN KEY constraint failed/,
    'a brand-new session must NOT be able to write the owner row before its ctm_sessions row exists'
  );
  assert.strictEqual(db.getSessionLeadToken(id), null, 'the failed write persisted nothing');

  // (2) The fix: the SAME payload rides the create transaction and lands with the parent row.
  db.createSessionWithStartupTask({
    sessionId: id,
    label: 'Native Owner',
    cmd: 'claude',
    args: [],
    cwd: `/tmp/${id}`,
    sessionData: sessionDataFor(id, agentId, 'Native Owner'),
    leadTokenRow,
  });

  const row = db.getSessionLeadToken(id);
  assert.ok(row, 'the owner row is persisted by the create transaction');
  assert.strictEqual(row.token, token);
  assert.strictEqual(row.native_transport, 'mtls-v1');
  assert.strictEqual(row.native_cert_fingerprint, NATIVE_LEAD_FINGERPRINT);
  assert.strictEqual(row.native_settings_ref, NATIVE_LEAD_SETTINGS_REF);
  assert.strictEqual(row.process_generation, 41);
  assert.strictEqual(row.provider_thread_id, 'native-owner-thread');
  assert.strictEqual(row.agent, 'claude');
  assert.strictEqual(row.alias, 'anthropic-oauth');
  assert.strictEqual(row.model, 'memda-worker');
  assert.deepStrictEqual(row.bindings, []);
  assert.ok(coreRow('ctm_sessions', 'id', id), 'the parent row exists in the same transaction');
});

test('a failed create leaves NO owner row (the write is inside the transaction)', () => {
  // (i) A cross-tab claim conflict on the same agent_session_id — the file's existing failure trigger.
  const sharedAgent = 'agent-native-conflict-0000-00000000001';
  const tabA = 'tab-native-conflict-a-0000-00000000001';
  const tabB = 'tab-native-conflict-b-0000-00000000001';
  db.createSessionWithStartupTask({
    sessionId: tabA, label: 'Tab A', cmd: 'claude', args: [], cwd: `/tmp/${tabA}`,
    sessionData: sessionDataFor(tabA, sharedAgent, 'Tab A'),
  });

  const conflictingRow = nativeLeadTokenRow(tabB, `ctml_${'2'.repeat(32)}`, 42, 'native-conflict-thread');
  assert.throws(
    () => db.createSessionWithStartupTask({
      sessionId: tabB, label: 'Tab B', cmd: 'claude', args: [], cwd: `/tmp/${tabB}`,
      sessionData: sessionDataFor(tabB, sharedAgent, 'Tab B'),
      leadTokenRow: conflictingRow,
    }),
    (err) => err.code === 'E_CROSS_TAB_CLAIM'
  );
  assert.strictEqual(db.getSessionLeadToken(tabB), null, 'no owner row survives the rolled-back create');

  // (ii) A throw from the owner-row write ITSELF rolls the whole create back — the same contract
  //      `workerRow` has (the payload is validated by lib/storage/session-lead-route-store.js before
  //      any SQL runs, so a malformed token is a deterministic trigger).
  const poisoned = 'tab-native-poisoned-0000-00000000001';
  const poisonedAgent = 'agent-native-poisoned-0000-0000000001';
  assert.throws(
    () => db.createSessionWithStartupTask({
      sessionId: poisoned, label: 'Poisoned', cmd: 'claude', args: [], cwd: `/tmp/${poisoned}`,
      sessionData: sessionDataFor(poisoned, poisonedAgent, 'Poisoned'),
      leadTokenRow: nativeLeadTokenRow(poisoned, 'not-a-lead-token', 43, 'native-poisoned-thread'),
    }),
    /token must match ctml_/
  );
  assert.strictEqual(coreRow('ctm_sessions', 'id', poisoned), undefined, 'the ctm_sessions row rolled back with it');
  assert.strictEqual(db.getStartupTask(poisoned), null, 'and so did the startup_tasks row');
  assert.strictEqual(db.getSessionLeadToken(poisoned), null, 'and the owner row was never written');
});

test('a create without leadTokenRow writes no owner row', () => {
  const id = 'tab-native-absent-0000-0000-0000-00000000001';
  const agentId = 'agent-native-absent-0000-0000-0000000001';
  db.createSessionWithStartupTask({
    sessionId: id, label: 'No Owner', cmd: 'claude', args: [], cwd: `/tmp/${id}`,
    sessionData: sessionDataFor(id, agentId, 'No Owner'),
  });
  assert.ok(coreRow('ctm_sessions', 'id', id), 'the session itself is created normally');
  assert.strictEqual(db.getSessionLeadToken(id), null, 'no owner row is invented for an ordinary create');
});

test('createSessionWithStartupTask handles minimal sessionData (no agentSessionId)', () => {
  const id = 'tab-minimal-0000-0000-0000-000000000001';

  db.createSessionWithStartupTask({
    sessionId: id,
    label: 'Minimal',
    cmd: 'bash',
    args: [],
    cwd: '/tmp/test-cwd-minimal',
    sessionData: {
      provider: 'shell',
      cwd: '/tmp/test-cwd-minimal',
      title: 'Minimal',
      projectPath: '/tmp/test-cwd-minimal',
    },
  });

  assert.ok(db.getStartupTask(id), 'startup_task should exist');
  const session = db.getDomainDb('core').prepare('SELECT * FROM ctm_sessions WHERE id = ?').get(id);
  assert.ok(session, 'ctm_sessions row should exist even without agent_session_id');
});

test('getStartupTask hides rows marked exited', () => {
  const id = 'tab-exited-0000-0000-0000-000000000001';

  db.addStartupTask(id, 'Exited', 'claude', [], '/tmp/test-cwd-exited');
  assert.ok(db.getStartupTask(id), 'startup_task should exist before exit mark');

  db.markStartupTaskExited(id);
  assert.strictEqual(db.getStartupTask(id), null, 'exited startup_task should not be returned as restorable');
  assert.strictEqual(db.listStartupTasks().some(t => t.session_id === id), false, 'exited startup_task should not be listed for restore');
});

test('updateStartupTaskAgentSession can also rewrite durable resume args', () => {
  const id = 'tab-resume-args-0000-0000-0000-000000000001';
  const ctmId = '5e55b237-5e55-4285-82fd-38d2c7fb404b';
  const agentId = '5e55e1d7-5e55-710f-8959-5962e9ccdd42';

  db.addStartupTask(id, 'Models', 'codex', [ctmId], '/tmp/test-cwd-resume');
  db.updateStartupTaskAgentSession(id, agentId, '/tmp/codex-sessions', ['resume', agentId]);

  const cols = db.getDomainDb('core').prepare('PRAGMA table_info(startup_tasks)').all().map(c => c.name);
  assert.strictEqual(cols.includes('agent_session_id'), false, 'fresh startup_tasks schema should not duplicate provider identity');
  assert.strictEqual(cols.includes('claude_session_id'), false, 'fresh startup_tasks schema should not keep legacy provider identity');

  const task = db.getStartupTask(id);
  assert.strictEqual(task.agent_session_id, null);
  assert.strictEqual(task.agent_project_dir, null);
  assert.deepStrictEqual(task.args, ['resume', agentId]);
});

test('a startup row never resumes an uncommitted fork: only the transition commit moves that pointer', () => {
  // Live: a Codex lead fork relaunch wrote `resume <target>` here, and the commit then refused
  // "startup task does not point at the captured source provider thread".
  const id = 'tab-fork-pointer-0000-0000-0000-000000000001';
  const sourceThread = '5e558f90-5e55-7aa0-81f5-8f1e4eb37071';
  const forkThread = '5e55d792-5e55-7206-8243-994425a96e70';
  db.addStartupTask(id, 'Fork', 'codex', ['resume', sourceThread], '/tmp/test-cwd-fork');
  const core = db.getDomainDb('core');
  const fk = core.pragma('foreign_keys', { simple: true });
  core.pragma('foreign_keys = OFF');
  try {
    core.prepare(`INSERT INTO coding_model_transitions (transition_id, ctm_session_id, revision, source_generation,
      target_generation, source_recipe_id, source_recipe_json, target_recipe_id, target_recipe_json, state, created_at, updated_at)
      VALUES ('t-fork-pointer', ?, 3, 1, 2, 't:source', ?, 't:target', ?, 'awaiting_turn', ?, ?)`).run(id,
      JSON.stringify({ providerThreadId: sourceThread }), JSON.stringify({ providerThreadId: forkThread }),
      '2026-10-21T12:00:00.000Z', '2026-10-21T12:00:00.000Z');
  } finally { core.pragma(`foreign_keys = ${fk ? 'ON' : 'OFF'}`); }
  db.updateStartupTaskAgentSession(id, forkThread, '/tmp/codex-sessions', ['resume', forkThread]);
  assert.deepStrictEqual(db.getStartupTask(id).args, ['resume', sourceThread], 'the candidate fork is not the restart target yet');
  core.prepare("UPDATE coding_model_transitions SET state='failed' WHERE transition_id='t-fork-pointer'").run();
  db.updateStartupTaskAgentSession(id, forkThread, '/tmp/codex-sessions', ['resume', forkThread]);
  assert.deepStrictEqual(db.getStartupTask(id).args, ['resume', forkThread], 'a settled transition no longer guards the pointer');
});

// ── session-integrity stale-pointer repair ──
// session-integrity.js's stale-target repair (`codex_startup_resume_target_stale`) used a raw
// `UPDATE startup_tasks SET args …`. The job runs every 30 min and picks the NEWEST transcript row
// of the session — i.e. exactly the uncommitted fork of a half-switched Codex lead — so that raw
// write re-pointed the restart at a thread the lead-model transition had not committed. It now goes
// through db.updateStartupTaskAgentSession, whose `resumesCandidateFork` guard (store:719-727)
// keeps the source pointer and logs `[startup-task] kept the source pointer …`.
function stalePointerIssue(sessionId, canonicalResumeId, jsonlPath) {
  return {
    type: 'codex_startup_resume_target_stale',
    severity: 'warning',
    sessionId,
    details: {
      // The startup row still resumes the CTM tab UUID; the newest transcript row is the fork.
      startup_resume_target: sessionId,
      startup_args: JSON.stringify(['resume', sessionId]),
      agent_session_id: canonicalResumeId,
      provider_resume_id: '',
      canonical_resume_id: canonicalResumeId,
      jsonl_path: jsonlPath,
      has_empty_self_row: false,
    },
    suggestion: 'Codex startup task must restart with `codex resume <provider-thread-id>`.',
  };
}

// The transition journal row `activeCandidateForkThread` reads (store:707-711). foreign_keys is
// dropped because this session id has no ctm_sessions parent in this fixture (same as the
// pointer-guard test above).
function insertActiveTransition(core, transitionId, sessionId, sourceThread, forkThread, state) {
  const fk = core.pragma('foreign_keys', { simple: true });
  core.pragma('foreign_keys = OFF');
  try {
    core.prepare(`INSERT INTO coding_model_transitions (transition_id, ctm_session_id, revision, source_generation,
      target_generation, source_recipe_id, source_recipe_json, target_recipe_id, target_recipe_json, state, created_at, updated_at)
      VALUES (?, ?, 3, 1, 2, 't:source', ?, 't:target', ?, ?, ?, ?)`).run(transitionId, sessionId,
      JSON.stringify({ providerThreadId: sourceThread }), JSON.stringify({ providerThreadId: forkThread }), state,
      '2026-10-21T12:00:00.000Z', '2026-10-21T12:00:00.000Z');
  } finally { core.pragma(`foreign_keys = ${fk ? 'ON' : 'OFF'}`); }
}

test('during an active transition the session-integrity repair keeps the source pointer', () => {
  const id = 'tab-integrity-fork-0000-0000000000001';
  const sourceThread = '5e5535ea-5e55-748a-8dfa-c389450bc624';
  const forkThread = '5e5523f5-5e55-70e2-8550-c8972e0d77dd';
  const jsonlPath = '/tmp/ctm-codex-integrity-fork/rollout-fork.jsonl';
  const sessionIntegrity = require('../session-integrity.js');
  db.addStartupTask(id, 'Integrity Fork', 'codex', ['resume', sourceThread], '/tmp/test-cwd-integrity-fork');
  const core = db.getDomainDb('core');
  insertActiveTransition(core, 't-integrity-fork', id, sourceThread, forkThread, 'awaiting_turn');

  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...parts) => { warnings.push(parts.map(String).join(' ')); };
  let result;
  try {
    // The newest transcript row (the fork) is what detection names as the canonical target.
    result = sessionIntegrity.recoverMismatches(core, [stalePointerIssue(id, forkThread, jsonlPath)], () => []);
  } finally {
    console.warn = originalWarn;
    core.prepare("UPDATE coding_model_transitions SET state='failed' WHERE transition_id='t-integrity-fork'").run();
  }

  assert.deepStrictEqual(db.getStartupTask(id).args, ['resume', sourceThread],
    'the uncommitted fork is not the restart target');
  assert.ok(
    warnings.some((line) => line.includes('[startup-task] kept the source pointer')),
    `the guarded writer warns that it kept the source pointer (saw ${JSON.stringify(warnings)})`,
  );
  assert.strictEqual(result.fixed, 0, 'the repair counts as skipped, exactly like a 0-change raw UPDATE');
  assert.strictEqual(result.skipped, 1);
});

test('with no transition the session-integrity repair re-points at the newest transcript row', () => {
  const id = 'tab-integrity-plain-0000-000000000001';
  const staleThread = '5e5536d7-5e55-7ac1-8cd1-60f3ecdeeb6d';
  const newestThread = '5e55d6e4-5e55-7e80-8e39-c2929375ddd8';
  const jsonlPath = '/tmp/ctm-codex-integrity-plain/rollout-newest.jsonl';
  const sessionIntegrity = require('../session-integrity.js');
  db.addStartupTask(id, 'Integrity Plain', 'codex', ['resume', staleThread], '/tmp/test-cwd-integrity-plain');
  const core = db.getDomainDb('core');

  const result = sessionIntegrity.recoverMismatches(core, [stalePointerIssue(id, newestThread, jsonlPath)], () => []);

  assert.deepStrictEqual(db.getStartupTask(id).args, ['resume', newestThread], 'the stale pointer is re-pointed');
  assert.strictEqual(result.fixed, 1, 'the repair is counted as fixed');
  assert.strictEqual(result.skipped, 0);
  assert.match(result.actions[0], /Repaired Codex startup resume for/);
});

test('lifecycle activity and pin updates preserve a restorable running startup row', () => {
  const id = 'tab-lifecycle-0000-0000-0000-000000000001';
  const activityAt = 1_752_600_123_456;

  db.addStartupTask(id, 'Lifecycle', 'claude', ['--resume', 'agent-lifecycle'], '/tmp/test-cwd-lifecycle');
  assert.strictEqual(db.updateStartupTaskLifecycle(id, {
    lastMeaningfulActivityAt: activityAt,
    lifecyclePinned: true,
  }), 1);

  const task = db.getStartupTask(id);
  assert.ok(task, 'lifecycle update must not retire or hide the startup row');
  assert.strictEqual(task.status, 'running');
  assert.strictEqual(task.last_meaningful_activity_at, activityAt);
  assert.strictEqual(task.lifecycle_pinned, 1);

  assert.strictEqual(db.updateStartupTaskLifecycle(id, { lifecyclePinned: false }), 1);
  const unpinned = db.getStartupTask(id);
  assert.strictEqual(unpinned.status, 'running');
  assert.strictEqual(unpinned.last_meaningful_activity_at, activityAt);
  assert.strictEqual(unpinned.lifecycle_pinned, 0);
});

test('Memda activity backfill is evidence-based and idempotent', () => {
  const withRows = 'memda-backfill-rows';
  const withTranscript = 'memda-backfill-transcript';
  const unknown = 'memda-backfill-unknown';
  for (const id of [withRows, withTranscript, unknown]) {
    db.addStartupTask(id, id, '', [], '/tmp/memda-backfill', null, 'memda', `memda-${id}`);
  }
  db.getDomainDb('firehose').prepare(`INSERT INTO session_messages
    (ctm_session_id, message_index, role, content, created_at) VALUES (?,0,'user','hello',?)`)
    .run(withRows, '2026-07-20T12:00:00Z');

  const first = db.backfillMemdaStartupTaskActivity([{
    sessionId: withTranscript,
    timestamp: '2026-07-21T12:00:00Z',
  }]);
  assert.equal(first.updated, 2);
  assert.equal(db.getStartupTask(withRows).last_meaningful_activity_at, Date.parse('2026-07-20T12:00:00Z'));
  assert.equal(db.getStartupTask(withTranscript).last_meaningful_activity_at, Date.parse('2026-07-21T12:00:00Z'));
  assert.equal(db.getStartupTask(unknown).last_meaningful_activity_at, 0);

  const second = db.backfillMemdaStartupTaskActivity([{
    sessionId: withTranscript,
    timestamp: '2026-07-22T12:00:00Z',
  }]);
  assert.equal(second.updated, 0);
  assert.equal(db.getStartupTask(withTranscript).last_meaningful_activity_at, Date.parse('2026-07-21T12:00:00Z'));
});

// ── domain-split routing ────────────────────────────────────
// markStartupTaskUserPromptInput is a startup_tasks (core) writer dispatched via the
// generic runDbMutation path (dbModule = db-owner-client → runDbMutation). resolveDomain
// must unwrap payload.action to route it to the core worker; without the OP_META tag +
// CTM_WRITE_OPS membership it would fall to the base worker, whose file no longer holds
// startup_tasks post-flip. This guards that wiring (and the generic-dispatch unwrap).
test('markStartupTaskUserPromptInput is core-domain-routed, registered, and PG-backed', () => {
  const { OP_META } = require('@memda/shared/storage/contract');
  const { CTM_WRITE_OPS } = require('../lib/db-domains');
  const { resolveDomain } = require('../lib/dal');
  const { PG_HANDLERS } = require('@memda/shared/storage/pg-backend');

  assert.strictEqual(OP_META.markStartupTaskUserPromptInput?.domain, 'core');
  assert.strictEqual(OP_META.markStartupTaskUserPromptInput?.kind, 'write');
  assert.ok(CTM_WRITE_OPS.includes('markStartupTaskUserPromptInput'), 'must be in CTM_WRITE_OPS');
  // Dispatched generically → resolveDomain must unwrap payload.action to find the domain.
  assert.strictEqual(
    resolveDomain('runDbMutation', { action: 'markStartupTaskUserPromptInput' }),
    'core',
  );
  assert.strictEqual(typeof PG_HANDLERS.markStartupTaskUserPromptInput, 'function');
});

// ── createSessionWithStartupTask across the core domain split ──
// The live incident: createSessionWithStartupTask resolved its handle via bare
// getDb() instead of getDomainDb('core'), so once `core` actually flips to its own
// sibling file, the write throws "no such table: startup_tasks" against the base
// file's renamed-away table — silently, into a caller-side console.error — and the
// session survives only until the next restart, when restore's sole input
// (listStartupTasks) simply doesn't have it. This drives the REAL migration engine
// to a genuine post-flip core.db (not just a flag toggle) and proves BOTH halves of
// the fix: (1) the success path lands in the sibling, not the base file, and
// (2) a forced failure (cross-tab claim conflict) still rolls back BOTH writes —
// true atomicity is preserved across the domain split, not just pre-split.
test('createSessionWithStartupTask is domain-correct AND atomic when core is flipped', () => {
  const mig = require('../lib/domain-split-migration.js');
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-atomic-flip-'));
  const base = path.join(dir, "task-manager.db");
  let coreSib;
  try {
    process.env.CTM_DB_DOMAIN_SPLIT = '0';
    tempDb.cloneDb(path.dirname(base), { name: path.basename(base), dbModule: db });
    // Seed a row so core isn't empty — an empty domain fast-flips immediately at
    // enroll (matching the established pattern in the domain-routing
    // suites), which would skip the pre-flip behavior this test doesn't need but
    // the migration engine still expects a non-trivial enroll.
    db.createSessionWithStartupTask({
      sessionId: 'seed-session-0000-0000-000000000001',
      label: 'seed', cmd: 'echo', args: [], cwd: '/tmp',
      sessionData: {
        agentSessionId: 'seed-agent-0000-0000-000000000001', provider: 'claude', cwd: '/tmp', title: 'seed', projectPath: '/tmp',
      },
    });
    db.closeDb({ checkpointMode: 'NONE' });

    process.env.CTM_DB_DOMAIN_SPLIT = '1';
    db.initDb(base);
    const baseDb = db.getDb();

    coreSib = new Database(path.join(dir, 'core.db'));
    coreSib.pragma('foreign_keys = ON');
    mig.enrollOrFastForwardDomain(baseDb, coreSib, 'core');
    mig.runCopyToCompletion(baseDb, coreSib, 'core', { batchSize: 500 });
    const v = mig.verifyDomain(baseDb, coreSib, 'core');
    assert.ok(v.ok, `verify core: ${JSON.stringify(v)}`);
    mig.flipDomain(baseDb, 'core');
    assert.notEqual(db.getDomainDb('core'), baseDb, 'sanity: core is actually flipped for this test');

    // 1) Success path post-flip: both rows land in core.db, not the base file —
    //    the bug (bare getDb()) would have thrown "no such table: startup_tasks"
    //    here instead of writing anywhere.
    const id = 'tab-flip-success-0000-000000000001';
    const agentId = 'agent-flip-success-0000-000000001';
    db.createSessionWithStartupTask({
      sessionId: id, label: 'Flip Success', cmd: 'claude', args: ['--resume', agentId], cwd: '/tmp/flip',
      sessionData: {
        agentSessionId: agentId, provider: 'claude', cwd: '/tmp/flip', title: 'Flip Success', projectPath: '/tmp/flip',
      },
    });
    assert.equal(
      coreSib.prepare('SELECT COUNT(*) n FROM startup_tasks WHERE ctm_session_id = ?').get(id).n, 1,
      'post-flip: startup_tasks row landed in core.db sibling (not the base file)'
    );
    assert.equal(
      coreSib.prepare('SELECT COUNT(*) n FROM ctm_sessions WHERE id = ?').get(id).n, 1,
      'post-flip: ctm_sessions row landed in core.db sibling (not the base file)'
    );
    assert.equal(
      coreSib.prepare('SELECT COUNT(*) n FROM agent_sessions WHERE agent_session_id = ?').get(agentId).n, 1,
      'post-flip: agent_sessions row landed in core.db sibling'
    );

    // 2) Forced-failure path post-flip: a cross-tab claim conflict must still roll
    //    back BOTH writes, not leave an orphan startup_tasks row — the exact shape
    //    of the live incident (a durable startup_tasks-less-or-orphaned session),
    //    just reached via a different trigger than the routing bug itself.
    const tabB = 'tab-flip-conflict-0000-000000000001';
    assert.throws(
      () => db.createSessionWithStartupTask({
        sessionId: tabB, label: 'Conflict', cmd: 'claude', args: [], cwd: '/tmp/flip-b',
        sessionData: {
          agentSessionId: agentId, provider: 'claude', cwd: '/tmp/flip-b', title: 'Conflict', projectPath: '/tmp/flip-b',
        },
      }),
      (err) => err.code === 'E_CROSS_TAB_CLAIM'
    );
    assert.equal(
      coreSib.prepare('SELECT COUNT(*) n FROM startup_tasks WHERE ctm_session_id = ?').get(tabB).n, 0,
      'post-flip: conflicting tab\'s startup_tasks row rolled back (neither half left behind)'
    );
    assert.equal(
      coreSib.prepare('SELECT COUNT(*) n FROM ctm_sessions WHERE id = ?').get(tabB).n, 0,
      'post-flip: conflicting tab\'s ctm_sessions row rolled back (neither half left behind)'
    );
  } finally {
    try { if (coreSib) coreSib.close(); } catch { /* ignore */ }
    try { db.closeDb({ checkpointMode: 'NONE' }); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.CTM_DB_DOMAIN_SPLIT;
  }
});
