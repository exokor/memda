'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const agentSessionKernel = require('../lib/agent-session-kernel');
const runtimeSession = require('../lib/runtime-session-recorder');
const tempDb = require('../tests/helpers/temp-db');

function initTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-session-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  agentSessionKernel.resetSequenceCache();
  return dir;
}

function closeTempDb(dir) {
  try { db.closeDb(); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

test('restore lifecycle records bounded authoritative restoring, degraded, and ready states', () => {
  const dir = initTempDb();
  try {
    const restoring = runtimeSession.recordRuntimeSessionLifecycle(db, {
      ctmSessionId: 'lifecycle-session', adapter: 'codex', phase: 'restoring', epoch: 700,
      timestamp: 701, reason: 'startup_restore',
    });
    const degraded = runtimeSession.recordRuntimeSessionLifecycle(db, {
      ctmSessionId: 'lifecycle-session', adapter: 'opencode', phase: 'degraded', epoch: 700,
      timestamp: 702, reason: 'provider_unavailable',
      detail: `Open /Users/example-private/project/transcript.jsonl or https://example.test/?token=secret ${'x'.repeat(2000)}`,
      retryable: true,
    });
    const ready = runtimeSession.recordRuntimeSessionLifecycle(db, {
      ctmSessionId: 'lifecycle-session', adapter: 'codex', phase: 'ready', epoch: 700,
      timestamp: 703, reason: 'provider_ready_frame',
    });

    const liveEvents = [restoring, degraded, ready];
    assert.deepEqual(liveEvents.map((event) => event.type), [
      'session.restoring', 'session.degraded', 'session.ready',
    ]);
    assert.ok(liveEvents.every((event) => event.data.authoritative === true));
    assert.ok(liveEvents.every((event) => event.source === 'ctm-control'));
    assert.ok(degraded.data.detail.length <= 500);
    assert.doesNotMatch(degraded.data.detail, /Users\/private|token=secret/);
    assert.match(degraded.data.detail, /\[redacted-path\].*\[redacted-url\]/);
    assert.equal(degraded.data.retryable, true);
    const stored = db.listRuntimeEvents('lifecycle-session', { eventType: 'canonical_ui_event' });
    assert.deepEqual(stored, []);
  } finally {
    closeTempDb(dir);
  }
});

test('live canonical cache upgrades inferred payload to native without durable trajectory rows', () => {
  const dir = initTempDb();
  try {
    const inferred = agentSessionKernel.recordCanonicalEvent(db, 'durable-fidelity', {
      id: 'same-source-event', type: 'work.updated', fidelity: 'inferred',
      data: { current: 'Guess' },
    });
    const native = agentSessionKernel.recordCanonicalEvent(db, 'durable-fidelity', {
      id: 'same-source-event', type: 'work.updated', fidelity: 'native',
      providerData: { id: 'provider-row-1' }, data: { current: 'Provider truth' },
    });
    agentSessionKernel.recordCanonicalEvent(db, 'durable-fidelity', {
      id: 'same-source-event', type: 'work.updated', fidelity: 'inferred',
      data: { current: 'Stale guess' },
    });

    assert.equal(inferred.seq, 1);
    assert.equal(native.seq, 1);
    assert.equal(db.listRuntimeEvents('durable-fidelity', { eventType: 'canonical_ui_event' }).length, 0);
    assert.equal(native.fidelity, 'native');
    assert.equal(native.data.current, 'Provider truth');
    agentSessionKernel.resetSequenceCache();
    const replay = agentSessionKernel.replayCanonicalEvents(db, 'durable-fidelity');
    assert.deepEqual(replay.events, []);
  } finally {
    closeTempDb(dir);
  }
});
