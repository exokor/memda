'use strict';

// Health assertions over the ctm_runtime_approvals ledger, run against
// a fixture DB built with the SAME schema db.js creates (SCHEMA_COLUMNS_SQL +
// idx_ctm_runtime_approvals_episode_active), seeded with redacted shapes modeled
// on the ledger-truth table (pty:/shadow:/memda: lanes, outcomes,
// delivery_reason_code) — no real session ids, prompts, or hashes.
//
// Three invariants:
//   1. zero rows with policy_decision='allow' AND outcome='approved' AND
//      delivery_state != 'acknowledged' (a kernel ALLOW must never be reported
//      approved without a keystroke actually landing)
//   2. zero duplicate delivery_attempt_id per episode_key (one attempt id must
//      never be reused across the same episode)
//   3. at most one active (non-terminal) episode per (ctm_session_id, episode_key)
//      — enforced at the schema level by idx_ctm_runtime_approvals_episode_active,
//      re-asserted here via query so the invariant is checked the same way a
//      health endpoint would check it, not just trusted to the index existing.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const runtimeApprovalV2 = require('../lib/runtime-approval-store-v2');

function fixtureDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE ctm_runtime_approvals (
      approval_id TEXT PRIMARY KEY,
      ctm_session_id TEXT NOT NULL,
      agent_session_id TEXT DEFAULT '',
      turn_id TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      ${runtimeApprovalV2.SCHEMA_COLUMNS_SQL}
      requested_at_ms INTEGER NOT NULL,
      resolved_at_ms INTEGER DEFAULT 0,
      terminal_at_ms INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX idx_ctm_runtime_approvals_episode_active
      ON ctm_runtime_approvals(ctm_session_id, episode_key)
      WHERE episode_key != '' AND phase != 'terminal';
  `);
  return db;
}

function insertApproval(db, row) {
  const merged = {
    agent_session_id: '', turn_id: '', episode_key: '', provider_request_ids_digest: '',
    action_hash: '', policy_decision: '', delivery_attempt_id: '', delivery_reason_code: '',
    preflight_attempts: 0, max_attempts: 3, next_retry_at_ms: 0, action_surface: 'none',
    process_generation: 0, sequence: 0, resolved_at_ms: 0, terminal_at_ms: 0,
    updated_at_ms: row.requested_at_ms || 0,
    status: 'pending', phase: 'received', outcome: 'none', delivery_state: 'not_attempted',
    ...row,
  };
  db.prepare(`
    INSERT INTO ctm_runtime_approvals (
      approval_id, ctm_session_id, agent_session_id, turn_id, status,
      episode_key, provider_request_ids_digest, action_hash, phase, outcome,
      policy_decision, delivery_state, delivery_attempt_id, delivery_reason_code,
      preflight_attempts, max_attempts, next_retry_at_ms, action_surface,
      process_generation, sequence, requested_at_ms, resolved_at_ms, terminal_at_ms,
      updated_at_ms
    ) VALUES (@approval_id, @ctm_session_id, @agent_session_id, @turn_id, @status,
      @episode_key, @provider_request_ids_digest, @action_hash, @phase, @outcome,
      @policy_decision, @delivery_state, @delivery_attempt_id, @delivery_reason_code,
      @preflight_attempts, @max_attempts, @next_retry_at_ms, @action_surface,
      @process_generation, @sequence, @requested_at_ms, @resolved_at_ms, @terminal_at_ms,
      @updated_at_ms)
  `).run(merged);
}

function allowApprovedUnacknowledgedRows(db) {
  return db.prepare(`
    SELECT approval_id FROM ctm_runtime_approvals
     WHERE policy_decision = 'allow' AND outcome = 'approved' AND delivery_state != 'acknowledged'
  `).all();
}

function duplicateDeliveryAttemptGroups(db) {
  return db.prepare(`
    SELECT episode_key, delivery_attempt_id, COUNT(*) AS n
      FROM ctm_runtime_approvals
     WHERE delivery_attempt_id != '' AND episode_key != ''
     GROUP BY episode_key, delivery_attempt_id
    HAVING n > 1
  `).all();
}

function multiActiveEpisodeGroups(db) {
  return db.prepare(`
    SELECT ctm_session_id, episode_key, COUNT(*) AS n
      FROM ctm_runtime_approvals
     WHERE episode_key != '' AND phase != 'terminal'
     GROUP BY ctm_session_id, episode_key
    HAVING n > 1
  `).all();
}

// Redacted shapes modeled on the ledger-truth table: pty:/shadow:/
// memda: lanes, the real outcome+delivery_reason_code combinations seen live
// (headless_writes_pending, approval_deadline_exceeded), and a terminal
// approved+acknowledged row (the PTY lane's honest happy path).
function seedHealthyLedger(db) {
  insertApproval(db, {
    approval_id: 'pty:redacted-session-1:redacted-prompt-1:2',
    ctm_session_id: 'redacted-session-1',
    episode_key: 'pty:redacted-session-1:redacted-prompt-1',
    phase: 'terminal', outcome: 'unavailable', status: 'undelivered',
    policy_decision: 'allow', delivery_state: 'not_sent',
    delivery_reason_code: 'headless_writes_pending',
    process_generation: 2, sequence: 4,
    requested_at_ms: 1000, terminal_at_ms: 1400,
  });
  insertApproval(db, {
    approval_id: 'pty:redacted-session-2:redacted-prompt-2:1',
    ctm_session_id: 'redacted-session-2',
    episode_key: 'pty:redacted-session-2:redacted-prompt-2',
    phase: 'terminal', outcome: 'unavailable', status: 'undelivered',
    policy_decision: 'allow', delivery_state: 'not_sent',
    delivery_reason_code: 'approval_deadline_exceeded',
    process_generation: 1, sequence: 3,
    requested_at_ms: 2000, terminal_at_ms: 2900,
  });
  insertApproval(db, {
    approval_id: 'pty:redacted-session-3:redacted-prompt-3:1',
    ctm_session_id: 'redacted-session-3',
    episode_key: 'pty:redacted-session-3:redacted-prompt-3',
    phase: 'terminal', outcome: 'approved', status: 'approved',
    policy_decision: 'allow', delivery_state: 'acknowledged',
    delivery_attempt_id: 'redacted-attempt-1',
    process_generation: 1, sequence: 5,
    requested_at_ms: 3000, terminal_at_ms: 3200,
  });
  insertApproval(db, {
    approval_id: 'shadow:redacted-session-4:1',
    ctm_session_id: 'redacted-session-4',
    phase: 'terminal', outcome: 'none', status: 'expired',
    requested_at_ms: 4000, terminal_at_ms: 4900,
  });
  insertApproval(db, {
    approval_id: 'memda:redacted-request-1',
    ctm_session_id: 'redacted-session-5',
    phase: 'terminal', outcome: 'denied', status: 'denied',
    policy_decision: 'deny', delivery_state: 'acknowledged',
    requested_at_ms: 5000, terminal_at_ms: 5100,
  });
  // one still-pending pty row, honestly non-terminal — must not trip any invariant
  insertApproval(db, {
    approval_id: 'pty:redacted-session-6:redacted-prompt-6:1',
    ctm_session_id: 'redacted-session-6',
    episode_key: 'pty:redacted-session-6:redacted-prompt-6',
    phase: 'awaiting_evidence', outcome: 'none', status: 'pending',
    policy_decision: 'allow', delivery_state: 'not_sent',
    process_generation: 1, sequence: 1,
    requested_at_ms: 6000,
  });
}

test('health: a redacted live-shaped ledger has zero invariant violations', () => {
  const db = fixtureDb();
  seedHealthyLedger(db);
  assert.deepEqual(allowApprovedUnacknowledgedRows(db), []);
  assert.deepEqual(duplicateDeliveryAttemptGroups(db), []);
  assert.deepEqual(multiActiveEpisodeGroups(db), []);
  db.close();
});

test('health: allow+approved+unacknowledged is caught (not vacuous)', () => {
  const db = fixtureDb();
  seedHealthyLedger(db);
  // The exact forbidden shape: kernel said allow, ledger claims approved,
  // but delivery never reached acknowledged. Inserted directly (bypassing the
  // recorder, which the episode reducer would refuse — see
  // approved_requires_acknowledged_delivery in lib/approval-episode-v2.js) to
  // prove the health query itself detects a corrupt row, not just that the
  // recorder happens to prevent one today.
  insertApproval(db, {
    approval_id: 'pty:redacted-session-7:redacted-prompt-7:1',
    ctm_session_id: 'redacted-session-7',
    episode_key: 'pty:redacted-session-7:redacted-prompt-7',
    phase: 'terminal', outcome: 'approved', status: 'approved',
    policy_decision: 'allow', delivery_state: 'sent',
    process_generation: 1, sequence: 2,
    requested_at_ms: 7000, terminal_at_ms: 7200,
  });
  const rows = allowApprovedUnacknowledgedRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].approval_id, 'pty:redacted-session-7:redacted-prompt-7:1');
  db.close();
});

test('health: a duplicate delivery_attempt_id within one episode is caught', () => {
  const db = fixtureDb();
  seedHealthyLedger(db);
  // Two terminal rows (different sessions, so the active-episode unique index
  // does not apply) sharing both episode_key and delivery_attempt_id — the
  // shape a retried delivery must never produce.
  insertApproval(db, {
    approval_id: 'pty:redacted-session-8:redacted-prompt-8:1',
    ctm_session_id: 'redacted-session-8',
    episode_key: 'shared-episode-key',
    phase: 'terminal', outcome: 'denied', status: 'denied',
    policy_decision: 'deny', delivery_state: 'acknowledged',
    delivery_attempt_id: 'shared-attempt-id',
    requested_at_ms: 8000, terminal_at_ms: 8100,
  });
  insertApproval(db, {
    approval_id: 'pty:redacted-session-9:redacted-prompt-9:1',
    ctm_session_id: 'redacted-session-9',
    episode_key: 'shared-episode-key',
    phase: 'terminal', outcome: 'denied', status: 'denied',
    policy_decision: 'deny', delivery_state: 'acknowledged',
    delivery_attempt_id: 'shared-attempt-id',
    requested_at_ms: 8500, terminal_at_ms: 8600,
  });
  const groups = duplicateDeliveryAttemptGroups(db);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].delivery_attempt_id, 'shared-attempt-id');
  assert.equal(groups[0].n, 2);
  db.close();
});

test('health: more than one active episode per (session, episode_key) is impossible — enforced at the schema layer', () => {
  const db = fixtureDb();
  seedHealthyLedger(db);
  insertApproval(db, {
    approval_id: 'pty:redacted-session-10:redacted-prompt-10:1',
    ctm_session_id: 'redacted-session-10',
    episode_key: 'active-episode-key',
    phase: 'awaiting_evidence', outcome: 'none', status: 'pending',
    policy_decision: 'allow', delivery_state: 'not_sent',
    requested_at_ms: 9000,
  });
  assert.throws(() => {
    insertApproval(db, {
      approval_id: 'pty:redacted-session-10:redacted-prompt-10:2',
      ctm_session_id: 'redacted-session-10',
      episode_key: 'active-episode-key',
      phase: 'delivering', outcome: 'none', status: 'pending',
      policy_decision: 'allow', delivery_state: 'not_sent',
      requested_at_ms: 9100,
    });
  }, /UNIQUE constraint failed/);
  // The invariant query itself also stays clean — the constraint never let a
  // second active row land, so the health check finds nothing to report.
  assert.deepEqual(multiActiveEpisodeGroups(db), []);
  db.close();
});
