'use strict';

// startup_tasks
// reconciliation sweep + restore-side backstop.
//
// server.js's reconcileMissingStartupTasks() (the side-effecting wrapper: live sessions Map,
// real DB writes, console logging) is not require-able in isolation — server.js is the live
// entrypoint, not a module other tests import (grepped: nothing in tests/ requires it
// directly). Two things ARE testable in isolation, and together they prove the sweep's
// contract end to end:
//   1. lib/startup-task-reconciliation.js's planStartupTaskReconciliation — the PURE decision
//      (which sessions need a row recreated) — with no DB, no timers, no PTYs.
//   2. The real db.js primitives the wrapper calls (addStartupTask / getStartupTask /
//      addSessionDiagnostic / findSessionsMissingStartupTask) against an isolated temp DB,
//      proving the round-trip the plan feeds into actually persists and reads back correctly.
//
// A true E2E proof (spawn a real server.js, delete a startup_tasks row by hand, wait a sweep
// tick, confirm it's back) is covered as a manual dev-instance verification step in the
// test plan, not duplicated here as a new heavy E2E case.

const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { planStartupTaskReconciliation } = require('../lib/startup-task-reconciliation');

// ── 1. Pure decision logic ────────────────────────────────────────────────

function fakeSession(overrides = {}) {
  return {
    ptyProcess: { pid: 4242 },
    title: 'My Session',
    cmd: 'claude',
    args: ['--resume', 'agent-1'],
    cwd: '/tmp/proj',
    model_id: null,
    ...overrides,
  };
}

test('planStartupTaskReconciliation: a live-PTY session with no startup_tasks row is planned for recreation', () => {
  const sessions = new Map([['tab-1', fakeSession()]]);
  const plan = planStartupTaskReconciliation(sessions, {
    hasStartupTask: () => false,
    isClosing: () => false,
  });
  assert.strictEqual(plan.toRecreate.length, 1);
  assert.strictEqual(plan.toRecreate[0].id, 'tab-1');
  assert.strictEqual(plan.toRecreate[0].label, 'My Session');
  assert.strictEqual(plan.toRecreate[0].cmd, 'claude');
  assert.deepStrictEqual(plan.toRecreate[0].args, ['--resume', 'agent-1']);
  assert.strictEqual(plan.toRecreate[0].cwd, '/tmp/proj');
  assert.strictEqual(plan.skippedClosing, 0);
  assert.strictEqual(plan.skippedNoPty, 0);
  assert.strictEqual(plan.alreadyHasRow, 0);
  assert.strictEqual(plan.checked, 1);
});

test('planStartupTaskReconciliation: a session that already has a startup_tasks row is left alone', () => {
  const sessions = new Map([['tab-1', fakeSession()]]);
  const plan = planStartupTaskReconciliation(sessions, {
    hasStartupTask: () => true,
    isClosing: () => false,
  });
  assert.strictEqual(plan.toRecreate.length, 0);
  assert.strictEqual(plan.alreadyHasRow, 1);
  assert.strictEqual(plan.checked, 1);
});

test('planStartupTaskReconciliation: a session with no PTY (placeholder / deferred restore) is never a candidate', () => {
  const sessions = new Map([['tab-1', fakeSession({ ptyProcess: null })]]);
  const plan = planStartupTaskReconciliation(sessions, {
    hasStartupTask: () => false,
    isClosing: () => false,
  });
  assert.strictEqual(plan.toRecreate.length, 0);
  assert.strictEqual(plan.skippedNoPty, 1);
  // No-PTY sessions are excluded before either DB check runs at all.
  assert.strictEqual(plan.checked, 0);
});

test('planStartupTaskReconciliation: a closing session is never resurrected, even with no row', () => {
  const sessions = new Map([['tab-1', fakeSession()]]);
  const plan = planStartupTaskReconciliation(sessions, {
    hasStartupTask: () => false,
    isClosing: () => true,
  });
  assert.strictEqual(plan.toRecreate.length, 0);
  assert.strictEqual(plan.skippedClosing, 1);
});

test('planStartupTaskReconciliation: a failed existence check must not manufacture a recreate (caller convention)', () => {
  // Mirrors server.js's own contract: hasStartupTask() that throws internally must be wrapped by
  // the CALLER to return true (treat as "has a row") rather than false, so a transient DB hiccup
  // during the check can never cause a spurious recreate attempt. This test locks in that the
  // decision function trusts whatever hasStartupTask() returns — it is the caller's job to fail
  // safe, not this function's.
  const sessions = new Map([['tab-1', fakeSession()]]);
  const plan = planStartupTaskReconciliation(sessions, {
    hasStartupTask: () => true, // caller's fail-safe wrapper already converted the throw to `true`
    isClosing: () => false,
  });
  assert.strictEqual(plan.toRecreate.length, 0);
  assert.strictEqual(plan.alreadyHasRow, 1);
});

test('planStartupTaskReconciliation: mixed sessions map — only the genuinely-missing, live, non-closing one is planned', () => {
  const sessions = new Map([
    ['tab-has-row', fakeSession()],
    ['tab-no-pty', fakeSession({ ptyProcess: null })],
    ['tab-closing', fakeSession()],
    ['tab-missing', fakeSession({ title: 'Needs Repair' })],
  ]);
  const hasRow = new Set(['tab-has-row']);
  // isClosing's contract (see the module JSDoc) receives only the session object, not its id —
  // identify the closing one by object identity instead.
  const closingSession = sessions.get('tab-closing');
  const plan = planStartupTaskReconciliation(sessions, {
    hasStartupTask: (id) => hasRow.has(id),
    isClosing: (session) => session === closingSession,
  });
  assert.strictEqual(plan.toRecreate.length, 1);
  assert.strictEqual(plan.toRecreate[0].id, 'tab-missing');
  assert.strictEqual(plan.toRecreate[0].label, 'Needs Repair');
  assert.strictEqual(plan.skippedNoPty, 1);
  assert.strictEqual(plan.skippedClosing, 1);
  assert.strictEqual(plan.alreadyHasRow, 1);
});

// ── 2. Real db.js primitives the wrapper relies on ────────────────────────

let db;
let tmpDir;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-startup-task-recon-'));
  process.env.CTM_DATA_DIR = tmpDir;
  delete require.cache[require.resolve('../db.js')];
  db = require('../db.js');
  db.initDb();
});

after(() => {
  try { db.closeDb && db.closeDb(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('sweep round-trip: addStartupTask recreates the row the plan identified, and it is now visible to getStartupTask', () => {
  const id = 'tab-repair-0000-0000-0000-000000000001';
  assert.strictEqual(db.getStartupTask(id), null, 'sanity: no row yet');

  const sessions = new Map([['tab-repair-0000-0000-0000-000000000001', fakeSession({ title: 'Repair Me' })]]);
  const plan = planStartupTaskReconciliation(sessions, {
    hasStartupTask: (sid) => !!db.getStartupTask(sid),
    isClosing: () => false,
  });
  assert.strictEqual(plan.toRecreate.length, 1);

  for (const item of plan.toRecreate) {
    db.addStartupTask(item.id, item.label, item.cmd, item.args, item.cwd, item.modelId, 'pty', null);
  }

  const recreated = db.getStartupTask(id);
  assert.ok(recreated, 'row exists after the sweep recreated it');
  assert.strictEqual(recreated.label, 'Repair Me');
  assert.strictEqual(recreated.cmd, 'claude');
});

test('session-startup-task-write-failed diagnostic (loud-failure contract) round-trips', () => {
  const id = 'tab-loud-failure-0000-0000-000000000001';
  db.addSessionDiagnostic(id, 'session-startup-task-write-failed', {
    error: 'no such table: startup_tasks', code: 'SQLITE_ERROR', attempt: 8, via: 'createSessionWithStartupTask',
  });
  const rows = db.listSessionDiagnostics(id);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].event, 'session-startup-task-write-failed');
  assert.strictEqual(rows[0].code, 'SQLITE_ERROR');
  assert.strictEqual(rows[0].via, 'createSessionWithStartupTask');
});

// ── 3. Restore-side backstop (findSessionsMissingStartupTask) ────────────
// Seeding uses db.getDomainDb('core') (not a bare getDb()) for ctm_sessions/agent_sessions —
// both are core-domain tables, so this stays correct whether or not the ambient environment
// already has CTM_DB_DOMAIN_SPLIT set (a fresh/empty core domain fast-forward-flips at enroll,
// same as any other DB in this suite — see db.js's migrateToV18 / enrollOrFastForwardDomain).

test('findSessionsMissingStartupTask: a ctm_sessions row with no startup_tasks row and a live-looking transcript is surfaced, and does not throw', () => {
  const sessionId = 'backstop-session-0000-0000-000000000001';
  const agentId = 'backstop-agent-0000-0000-0000-000000001';
  db.getDomainDb('core').prepare(
    "INSERT INTO ctm_sessions (id, title, updated_at) VALUES (?, ?, datetime('now'))"
  ).run(sessionId, 'Backstop Session');
  db.getDomainDb('core').prepare(`
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, file_size)
    VALUES (?, ?, 'claude', '/tmp/transcript.jsonl', 4096)
  `).run(agentId, sessionId);
  // No startup_tasks row inserted for this session — exactly the incident shape this sweep guards.

  let candidates;
  assert.doesNotThrow(() => { candidates = db.findSessionsMissingStartupTask(''); });
  const found = candidates.find((c) => c.sessionId === sessionId);
  assert.ok(found, 'the missing-startup-task session is surfaced');
  assert.strictEqual(found.title, 'Backstop Session');
  assert.strictEqual(found.agentSessionId, agentId);

  // Recording the notice's diagnostic must not throw either, and must round-trip.
  assert.doesNotThrow(() => {
    db.addSessionDiagnostic(sessionId, 'restore-missing-startup-task', {
      title: found.title, updatedAt: found.updatedAt, agentSessionId: found.agentSessionId, previousBootAt: '',
    });
  });
  const diagRows = db.listSessionDiagnostics(sessionId);
  assert.ok(diagRows.some((r) => r.event === 'restore-missing-startup-task'));
});

test('findSessionsMissingStartupTask: a session WITH a startup_tasks row is never flagged', () => {
  const sessionId = 'backstop-has-row-0000-0000-00000001';
  db.createSessionWithStartupTask({
    sessionId, label: 'Has Row', cmd: 'claude', args: [], cwd: '/tmp',
    sessionData: { agentSessionId: 'backstop-has-row-agent-000001', provider: 'claude', cwd: '/tmp', title: 'Has Row', projectPath: '/tmp' },
  });
  const candidates = db.findSessionsMissingStartupTask('');
  assert.strictEqual(candidates.some((c) => c.sessionId === sessionId), false);
});

test('findSessionsMissingStartupTask: a bare ctm_sessions stub with NO agent transcript is not flagged (no live-looking evidence)', () => {
  const sessionId = 'backstop-bare-stub-0000-0000-00001';
  db.getDomainDb('core').prepare(
    "INSERT INTO ctm_sessions (id, title, updated_at) VALUES (?, ?, datetime('now'))"
  ).run(sessionId, 'Bare Stub');
  const candidates = db.findSessionsMissingStartupTask('');
  assert.strictEqual(candidates.some((c) => c.sessionId === sessionId), false);
});

test('findSessionsMissingStartupTask: respects the sinceIso cutoff', () => {
  const sessionId = 'backstop-old-session-0000-0000-0001';
  const agentId = 'backstop-old-agent-0000-0000-00001';
  db.getDomainDb('core').prepare(
    "INSERT INTO ctm_sessions (id, title, updated_at) VALUES (?, ?, '2020-01-01 00:00:00')"
  ).run(sessionId, 'Old Session');
  db.getDomainDb('core').prepare(`
    INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path, file_size)
    VALUES (?, ?, 'claude', '/tmp/old.jsonl', 2048)
  `).run(agentId, sessionId);
  const candidatesNoCutoff = db.findSessionsMissingStartupTask('');
  assert.ok(candidatesNoCutoff.some((c) => c.sessionId === sessionId), 'no cutoff: old session is still visible');
  const candidatesWithCutoff = db.findSessionsMissingStartupTask('2025-01-01 00:00:00');
  assert.strictEqual(candidatesWithCutoff.some((c) => c.sessionId === sessionId), false, 'cutoff excludes a session updated before it');
});
