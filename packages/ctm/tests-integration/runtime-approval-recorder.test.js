'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const runtimeApprovals = require('../lib/runtime-approval-recorder');
const tempDb = require('../tests/helpers/temp-db');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-approval-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  return dir;
}

function closeTempDb(dir) {
  try { db.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('runtime approval recorder keeps canonical payloads in memory and durable state payload-free', () => {
  const dir = initTempDb();
  try {
    const requested = runtimeApprovals.recordRuntimeApprovalRequested(db, {
      approvalId: 'approval-test-1',
      ctmSessionId: 'ctm-approval',
      adapter: 'claude',
      source: 'approval-hook',
      requestId: 'req-1',
      toolName: 'Bash',
      prompt: 'Run tests?',
      riskLevel: 'medium',
      metadata: {
        promptMapping: {
          verified: true, source: 'terminal-choice', fingerprint: 'prompt-fp',
          decisions: { allow_once: { label: 'Yes', frames: ['1', '\r'] }, deny: { label: 'No', frames: ['2', '\r'] } },
        },
      },
      requestedAtMs: 100,
    });
    const duplicate = runtimeApprovals.recordRuntimeApprovalRequested(db, {
      approvalId: 'approval-test-1',
      ctmSessionId: 'ctm-approval',
      adapter: 'claude',
      source: 'approval-hook',
      requestId: 'req-1',
      toolName: 'Bash',
      prompt: 'Run tests again?',
      requestedAtMs: 101,
    });

    assert.equal(requested.approvalId, 'approval-test-1');
    assert.equal(requested.event, null);
    assert.equal(duplicate.event, null);
    assert.equal(requested.canonicalEvent.type, 'approval.requested');
    assert.equal(requested.canonicalEvent.source, 'ctm-control');
    assert.equal(requested.canonicalEvent.fidelity, 'runtime');
    let events = db.listRuntimeEvents('ctm-approval');
    assert.deepEqual(events, []);
    assert.equal(db.listRuntimeApprovals('ctm-approval', { status: 'pending' }).length, 1);

    const resolved = runtimeApprovals.recordRuntimeApprovalResolved(db, 'approval-test-1', {
      ctmSessionId: 'ctm-approval',
      adapter: 'claude',
      source: 'approval-hook-resolve',
      decision: 'allow',
      status: 'approved',
      decidedBy: 'user',
    });
    assert.equal(resolved.record.status, 'approved');
    assert.equal(resolved.record.decision, 'allow');
    assert.equal(resolved.event, null);
    assert.equal(resolved.canonicalEvent.type, 'approval.resolved');

    events = db.listRuntimeEvents('ctm-approval');
    assert.deepEqual(events, []);
    const replay = require('../lib/agent-session-kernel').replayCanonicalEvents(db, 'ctm-approval');
    assert.deepEqual(replay.events, [], 'approval prompt/tool payload is never durable runtime history');
    assert.equal(db.listRuntimeApprovals('ctm-approval', { status: 'approved' }).length, 1);

    const duplicateResolution = runtimeApprovals.recordRuntimeApprovalResolved(db, 'approval-test-1', {
      ctmSessionId: 'ctm-approval', adapter: 'claude', decision: 'deny', status: 'denied', decidedBy: 'user',
    });
    assert.equal(duplicateResolution.record, null);
    assert.equal(duplicateResolution.error, 'approval_not_pending');
    assert.equal(db.listRuntimeEvents('ctm-approval').length, 0, 'duplicate decisions emit no durable event');
  } finally {
    closeTempDb(dir);
  }
});

test('runtime approval recorder builds stable ids when provider has no request id', () => {
  const a = runtimeApprovals.stableApprovalId({
    ctmSessionId: 'ctm-stable',
    source: 'shadow',
    toolName: 'Bash',
    prompt: 'npm test',
    fingerprint: 'fp-1',
  });
  const b = runtimeApprovals.stableApprovalId({
    ctmSessionId: 'ctm-stable',
    source: 'shadow',
    toolName: 'Bash',
    prompt: 'npm test',
    fingerprint: 'fp-1',
  });
  assert.equal(a, b);
  assert.match(a, /^approval:shadow:ctm-stable:/);
});

test('runtime approval recorder normalizes non-allow decisions conservatively', () => {
  assert.equal(runtimeApprovals.approvalStatusFromDecision('allow'), 'approved');
  assert.equal(runtimeApprovals.approvalStatusFromDecision('blocked'), 'denied');
  assert.equal(runtimeApprovals.approvalStatusFromDecision('rejected'), 'denied');
  assert.equal(runtimeApprovals.approvalStatusFromDecision('expired'), 'expired');
  assert.equal(runtimeApprovals.approvalStatusFromDecision('error'), 'cancelled');
});

test('runtime approval recorder does not persist decision-trace payloads', () => {
  const dir = initTempDb();
  try {
    runtimeApprovals.recordRuntimeApprovalRequested(db, {
      approvalId: 'approval-provenance-1',
      ctmSessionId: 'ctm-provenance',
      adapter: 'memda',
      actionHash: 'a'.repeat(64),
      scope: 'once',
      degraded: true,
      trace: [{ gate: 'hard-floor', outcome: 'pass', source: 'blocklist', reason: 'safe' }],
    });

    const [record] = db.listRuntimeApprovals('ctm-provenance', { status: 'pending' });
    assert.deepEqual(record.metadata, {});
    assert.doesNotMatch(JSON.stringify(record), /hard-floor|blocklist|safe|a{64}/);
  } finally {
    closeTempDb(dir);
  }
});

test('runtime approval recorder persists only bounded recovered-prompt provenance', () => {
  const storedEvents = [];
  const fakeDb = {
    appendRuntimeEvent(event) {
      const stored = structuredClone(event);
      storedEvents.push(stored);
      return stored;
    },
    upsertRuntimeApproval(record) {
      return structuredClone(record);
    },
  };
  const result = runtimeApprovals.recordRuntimeApprovalRequested(fakeDb, {
      approvalId: 'shadow:ctm-recovered:' + 'a'.repeat(32),
      ctmSessionId: 'ctm-recovered',
      adapter: 'codex',
      prompt: 'Recovered Codex approval prompt',
      metadata: {
        recoveryState: 'LOCKED_UNVERIFIED',
        blockerCode: 'provider_prompt_unverified',
        evidenceSource: 'provider_native',
        promptKind: 'approval.network_access',
        interactionId: 'b'.repeat(32),
        policyProfile: 'google-workspace-content',
        resumeGeneration: 7,
        processGeneration: 3,
        activationEpoch: 12,
        outputGeneration: 41,
        recoveredFrameSeq: 1842,
        rawPrompt: 'blocked-egress.example.invalid',
      },
  });
  const durableMetadata = result.event.payload.metadata;
  assert.deepEqual(durableMetadata, {
      recoveryState: 'LOCKED_UNVERIFIED',
      blockerCode: 'provider_prompt_unverified',
      evidenceSource: 'provider_native',
      promptKind: 'approval.network_access',
      interactionId: 'b'.repeat(32),
      policyProfile: 'google-workspace-content',
      resumeGeneration: 7,
      processGeneration: 3,
      activationEpoch: 12,
      outputGeneration: 41,
      recoveredFrameSeq: 1842,
  });
  assert.equal(JSON.stringify(storedEvents).includes('blocked-egress'), false);
});

test('runtime approval recorder redacts secrets from durable decision traces', () => {
  const fakeDb = {
    appendRuntimeEvent: () => null,
    upsertRuntimeApproval: (record) => structuredClone(record),
  };
  const result = runtimeApprovals.recordRuntimeApprovalRequested(fakeDb, {
      approvalId: 'approval-redaction-1',
      ctmSessionId: 'ctm-redaction',
      adapter: 'memda',
      trace: [{
        gate: 'policy', outcome: 'ask', source: 'test',
        reason: 'curl -H "Authorization: Bearer secret-token" API_KEY=top-secret https://example.invalid',
      }],
    });
  assert.doesNotMatch(result.record.metadata.trace[0].reason, /secret-token|top-secret/);
  assert.match(result.record.metadata.trace[0].reason, /\[REDACTED\]/);
});
