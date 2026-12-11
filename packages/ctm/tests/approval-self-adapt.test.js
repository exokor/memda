'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const selfAdapt = require('../lib/approval-self-adapt');
const refinement = require('../lib/approval-ai-refinement');

// Fake dbModule: in-memory decisions + rule toggles + observation log.
function mkDb({ decisions = [], rules = [], observations = [] } = {}) {
  const state = { disabled: [], observations: [...observations], savedRules: [], upserts: [], rules };
  return {
    state,
    listApprovalDecisions: ({ sessionId } = {}) =>
      decisions.filter(d => !sessionId || d.session_id === sessionId),
    toggleApprovalRule: (id, enabled) => { state.disabled.push({ id, enabled }); },
    upsertApprovalRule: (r) => { state.upserts.push(r); },
    addApprovalObservation: (o) => { state.observations.push(o); return state.observations.length; },
    listApprovalObservations: () => [...state.observations].reverse(),
    listApprovalAiRefinementRules: () => rules,
    saveApprovalAiRefinementRule: (r) => { state.savedRules.push(r); },
  };
}

const NOW = 1_000_000_000_000;
function ago(ms) {
  // Render an epoch as the SQLite UTC 'YYYY-MM-DD HH:MM:SS' string.
  return new Date(NOW - ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

describe('approval-self-adapt: interrupt retires over-broad learned rule', () => {
  test('disables the rule that just auto-approved when user interrupts', () => {
    const db = mkDb({ decisions: [
      { session_id: 's1', decision: 'approved', decided_by: 'rule', rule_id: 42, command_summary: 'npm publish', created_at: ago(2000) },
    ] });
    const r = selfAdapt.learnFromInterrupt({ sessionId: 's1', dbModule: db, now: NOW });
    assert.equal(r.action, 'disabled');
    assert.equal(r.ruleId, 42);
    assert.deepEqual(db.state.disabled, [{ id: 42, enabled: false }]);
  });

  test('no-op when the last approval was not rule-based', () => {
    const db = mkDb({ decisions: [
      { session_id: 's1', decision: 'approved', decided_by: 'heuristic', rule_id: null, created_at: ago(2000) },
    ] });
    const r = selfAdapt.learnFromInterrupt({ sessionId: 's1', dbModule: db, now: NOW });
    assert.equal(r.action, 'noop');
    assert.equal(db.state.disabled.length, 0);
  });

  test('no-op when the approval is outside the interrupt window', () => {
    const db = mkDb({ decisions: [
      { session_id: 's1', decision: 'approved', decided_by: 'rule', rule_id: 7, created_at: ago(60_000) },
    ] });
    const r = selfAdapt.learnFromInterrupt({ sessionId: 's1', dbModule: db, now: NOW });
    assert.equal(r.action, 'noop');
  });
});

describe('approval-self-adapt: approve-after-escalation records a signal', () => {
  test('records an observation when user approved after a recent escalation', () => {
    const db = mkDb({ decisions: [
      { session_id: 's1', decision: 'escalated', decided_by: 'ai', command_summary: 'terraform apply', created_at: ago(5000) },
    ] });
    const r = selfAdapt.learnFromApproveAfterEscalation({ sessionId: 's1', dbModule: db, now: NOW });
    assert.equal(r.action, 'signal_recorded');
    assert.equal(db.state.observations.length, 1);
    assert.equal(db.state.observations[0].policyDecision, 'user_approved_after_escalation');
  });

  test('no-op when there was no recent escalation', () => {
    const db = mkDb({ decisions: [
      { session_id: 's1', decision: 'approved', decided_by: 'rule', created_at: ago(5000) },
    ] });
    const r = selfAdapt.learnFromApproveAfterEscalation({ sessionId: 's1', dbModule: db, now: NOW });
    assert.equal(r.action, 'noop');
    assert.equal(db.state.observations.length, 0);
  });

  test('one approval with a captured signature records evidence but creates no rule', () => {
    const db = mkDb({ decisions: [
      { session_id: 's1', decision: 'escalated', decided_by: 'ai', risk_level: 'medium',
        command_summary: 'terraform plan', command_signature: 'bash:terraform plan', created_at: ago(5000) },
    ] });
    const r = selfAdapt.learnFromApproveAfterEscalation({ sessionId: 's1', dbModule: db, now: NOW });
    assert.equal(r.action, 'signal_recorded');
    assert.equal(r.reason, 'insufficient_evidence');
    assert.equal(r.evidenceCount, 1);
    assert.equal(r.signature, 'bash:terraform plan');
    assert.equal(db.state.upserts.length, 0);
    assert.equal(db.state.observations.length, 1); // audit still recorded
  });

  test('three matching approvals create a disabled candidate for user review', () => {
    const signature = 'bash:terraform plan';
    const prior = [1, 2].map((id) => ({
      id,
      source: 'self-adapt',
      policy_decision: 'user_approved_after_escalation',
      screen_fingerprint: signature,
    }));
    const db = mkDb({
      observations: prior,
      decisions: [{
        session_id: 's1', decision: 'escalated', decided_by: 'ai', risk_level: 'medium',
        command_summary: 'terraform plan', command_signature: signature, created_at: ago(5000),
      }],
    });
    const r = selfAdapt.learnFromApproveAfterEscalation({ sessionId: 's1', dbModule: db, now: NOW });
    assert.equal(r.action, 'candidate_created');
    assert.equal(r.evidenceCount, 3);
    assert.equal(db.state.upserts.length, 1);
    assert.equal(db.state.upserts[0].commandSignature, signature);
    assert.equal(db.state.upserts[0].enabled, false);
    assert.equal(db.state.upserts[0].autoLearnedSource, 'candidate:approved_after_escalation');
  });

  test('never promotes a blocklist escalation', () => {
    const db = mkDb({ decisions: [
      { session_id: 's1', decision: 'escalated', decided_by: 'blocklist', risk_level: 'high',
        command_signature: 'bash:rm -rf <path>', created_at: ago(5000) },
    ] });
    const r = selfAdapt.learnFromApproveAfterEscalation({ sessionId: 's1', dbModule: db, now: NOW });
    assert.equal(r.action, 'signal_recorded');
    assert.equal(r.reason, 'blocklist_not_promotable');
    assert.equal(db.state.upserts.length, 0);
  });

  test('does not promote when no signature was captured', () => {
    const db = mkDb({ decisions: [
      { session_id: 's1', decision: 'escalated', decided_by: 'ai', risk_level: 'medium',
        command_summary: 'mystery', command_signature: '', created_at: ago(5000) },
    ] });
    const r = selfAdapt.learnFromApproveAfterEscalation({ sessionId: 's1', dbModule: db, now: NOW });
    assert.equal(r.action, 'signal_recorded');
    assert.equal(r.reason, 'no_signature');
    assert.equal(db.state.upserts.length, 0);
  });
});

describe('approval-self-adapt: maintenance retires unhealthy detection rules', () => {
  test('disables active rules whose patterns no longer compile/are safe', () => {
    const healthy = { fingerprint: 'fp-ok', detector_pattern: 'Allow this command\\?', yes_pattern: '1\\.\\s*Yes' };
    const corrupt = { fingerprint: 'fp-bad', detector_pattern: '(unclosed[' };          // won't compile
    const empty = { fingerprint: 'fp-empty', detector_pattern: '' };                      // no detector
    const db = mkDb({ rules: [healthy, corrupt, empty] });
    const r = selfAdapt.runSelfAdaptMaintenance({ dbModule: db, refinement, now: NOW });
    assert.equal(r.checked, 3);
    assert.equal(r.disabled, 2);
    assert.equal(r.kept, 1);
    const failedFps = db.state.savedRules.map(x => x.fingerprint).sort();
    assert.deepEqual(failedFps, ['fp-bad', 'fp-empty']);
    for (const saved of db.state.savedRules) assert.equal(saved.status, refinement.FAILED_STATUS);
  });
});

describe('approval-self-adapt: _sqliteTimeMs', () => {
  test('parses SQLite UTC datetime to epoch ms', () => {
    const ms = selfAdapt._sqliteTimeMs('2001-09-09 01:46:40');
    assert.equal(typeof ms, 'number');
    assert.ok(ms > 0);
  });
  test('returns 0 for empty/garbage', () => {
    assert.equal(selfAdapt._sqliteTimeMs(''), 0);
  });
});
