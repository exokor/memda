'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildInstanceSyncStatus } = require('../lib/instance-sync-status');

// The gate is "peers configured"; the retired literal-'1' hybrid-sync enable flag
// is NOT read any more. This suite keeps the flag name in exactly two places — the two
// "ignored" tests at the bottom — so that a regression back to the flag is caught here.
const PEERS = 'ctm-edge=http://127.0.0.1:19001';

test('sync status reports ownership and outbox schema as durable when present', () => {
  const status = buildInstanceSyncStatus({
    env: {
      CTM_SYNC_MODE: 'hybrid',
      CTM_SYNC_PEERS: PEERS,
      CTM_SYNC_PEER_INSTANCE_ID: 'ctm-peer',
    },
    manifest: {
      instanceId: 'ctm-primary',
      primary: true,
      sync: { mode: 'hybrid', peerInstanceId: 'ctm-peer' },
    },
    schema: {
      ownership: {
        implemented: true,
        tables: { ctm_sessions: true, prompts: true, folders: true, synced_entities: true },
        rowCounts: { ctm_sessions: { local_only: 2 } },
      },
      outbox: {
        implemented: true,
        lastInboundSeq: 7,
        lastOutboundSeq: 11,
        pendingCount: 3,
        appliedSourceCount: 1,
      },
    },
  });

  assert.equal(status.enabled, true);
  assert.equal(status.ownership.implemented, true);
  assert.equal(status.outbox.enabled, true);
  assert.equal(status.outbox.durable, true);
  assert.equal(status.outbox.pendingCount, 3);
  assert.equal(status.phases.find((phase) => phase.name === 'transactional_outbox').status, 'available');
  assert.equal(status.phases.find((phase) => phase.name === 'prompts_preferences').status, 'enabled');
  assert.equal(status.phases.find((phase) => phase.name === 'completed_session_metadata').status, 'enabled');
  assert.deepEqual(status.warnings, []);
});

test('sync status treats master sync flag as producer opt-out gate', () => {
  const status = buildInstanceSyncStatus({
    env: {
      CTM_SYNC_PEERS: PEERS,
      CTM_SYNC_PEER_INSTANCE_ID: 'ctm-peer',
      CTM_SYNC_PROMPTS_ENABLED: '0',
    },
    manifest: {
      instanceId: 'ctm-primary',
      primary: true,
      sync: { peerInstanceId: 'ctm-peer' },
    },
    schema: {
      ownership: { implemented: true },
      outbox: { implemented: true },
    },
  });

  assert.equal(status.mode, 'hybrid');
  assert.equal(status.enabled, true);
  assert.equal(status.outbox.enabled, true);
  assert.equal(status.phases.find((phase) => phase.name === 'prompts_preferences').status, 'enabled');
  // The brain phase is no longer gated by its own opt-in flag — the peers predicate
  // above (configured here) is what enables it, so it reads 'enabled' alongside the other kinds.
  assert.equal(status.phases.find((phase) => phase.name === 'memda_memory_sources').status, 'enabled');
});

// Memories/knowledge/entities/people replicate whenever sync is configured;
// CTM_SYNC_MEMDA_MEMORY_ENABLED survives only as an explicit opt-out.
test('sync status enables the memda_memory phase from peer configuration alone', () => {
  const base = {
    manifest: { instanceId: 'ctm-primary', primary: true, sync: { peerInstanceId: 'ctm-peer' } },
    schema: { ownership: { implemented: true }, outbox: { implemented: true } },
  };
  const phaseStatus = (env) => buildInstanceSyncStatus({ env, ...base })
    .phases.find((phase) => phase.name === 'memda_memory_sources').status;

  assert.equal(phaseStatus({ CTM_SYNC_PEERS: PEERS, CTM_SYNC_PEER_INSTANCE_ID: 'ctm-peer' }), 'enabled');
  assert.equal(phaseStatus({ CTM_SYNC_PEER_INSTANCE_ID: 'ctm-peer' }), 'planned');
  assert.equal(phaseStatus({ CTM_SYNC_PEERS: PEERS, CTM_SYNC_PEER_INSTANCE_ID: 'ctm-peer', CTM_SYNC_MEMDA_MEMORY_ENABLED: '0' }), 'planned');

  const ROUND = { ok: true, members: [{ instanceId: 'ctm-box-a', state: 'synced', pulled: 2, pushed: 1 }] };
  const withWorker = buildInstanceSyncStatus({
    env: { CTM_SYNC_PEERS: PEERS, CTM_SYNC_PEER_INSTANCE_ID: 'ctm-peer' },
    ...base,
    schema: {
      ...base.schema,
      worker: {
        started: true,
        peers: 1,
        intervalMs: 15000,
        running: false,
        lastResult: { ok: true, results: [], machineProbe: { probed: 1, brainSync: ROUND } },
        push: [],
      },
    },
  });
  // The v1 brain legs are gone; the v2 memory round rides the sweep result.
  assert.deepEqual(withWorker.transport.brainSync, ROUND);
  const machinesOnly = buildInstanceSyncStatus({
    env: {},
    ...base,
    schema: { ...base.schema, worker: { started: false, reason: 'no_peers', intervalMs: 15000, machines: { probed: 1, brainSync: ROUND } } },
  });
  assert.deepEqual(machinesOnly.transport.brainSync, ROUND);
  assert.equal(buildInstanceSyncStatus({ env: {}, ...base, schema: base.schema }).transport.brainSync, null);
});

test('sync status warns when hybrid sync is enabled without peer or schema', () => {
  const status = buildInstanceSyncStatus({
    env: {
      CTM_SYNC_MODE: 'hybrid',
      CTM_SYNC_PEERS: PEERS,
    },
    manifest: { instanceId: 'ctm-primary', primary: true, sync: { mode: 'hybrid' } },
    schema: {},
  });

  assert.equal(status.enabled, true);
  assert.ok(status.warnings.includes('sync_enabled_without_peer_instance'));
  assert.ok(status.warnings.includes('sync_enabled_without_ownership_schema'));
  assert.ok(status.warnings.includes('sync_enabled_without_outbox_schema'));
});

test('sync status is enabled by peer configuration alone, and disabled with no peers', () => {
  const withPeer = buildInstanceSyncStatus({
    env: { CTM_SYNC_MODE: 'hybrid', CTM_SYNC_PEERS: PEERS, CTM_SYNC_PEER_INSTANCE_ID: 'ctm-peer' },
    manifest: { instanceId: 'ctm-primary', primary: true, sync: { mode: 'hybrid', peerInstanceId: 'ctm-peer' } },
    schema: { ownership: { implemented: true }, outbox: { implemented: true } },
  });
  const noPeer = buildInstanceSyncStatus({
    env: { CTM_SYNC_MODE: 'hybrid', CTM_SYNC_PEER_INSTANCE_ID: 'ctm-peer' },
    manifest: { instanceId: 'ctm-box-a', primary: true, sync: { mode: 'hybrid', peerInstanceId: 'ctm-peer' } },
    schema: { ownership: { implemented: true }, outbox: { implemented: true } },
  });

  assert.equal(withPeer.enabled, true);
  assert.equal(noPeer.enabled, false);
});

test('sync status reports per-peer push transport alongside the pull results', () => {
  const status = buildInstanceSyncStatus({
    env: { CTM_SYNC_MODE: 'hybrid', CTM_SYNC_PEERS: PEERS, CTM_SYNC_PEER_INSTANCE_ID: 'ctm-peer' },
    manifest: { instanceId: 'ctm-primary', primary: true, sync: { mode: 'hybrid', peerInstanceId: 'ctm-peer' } },
    schema: {
      ownership: { implemented: true },
      outbox: { implemented: true },
      worker: {
        started: true,
        peers: 1,
        intervalMs: 15000,
        running: false,
        lastResult: { ok: true, checkedAt: '2026-10-18T00:00:00.000Z', results: [{ ok: true, peer: 'ctm-box-a', fetched: 1, applied: 1 }] },
        push: [{
          peer: 'ctm-box-a',
          lastAttemptAt: '2026-10-18T00:00:00.000Z',
          lastOkAt: '2026-10-18T00:00:00.000Z',
          lastDeliveredSeq: 4,
          lastError: null,
        }],
      },
    },
  });

  assert.equal(status.transport.enabled, true);
  assert.equal(status.transport.pull.length, 1);
  assert.equal(status.transport.pull[0].peer, 'ctm-box-a');
  assert.equal(status.transport.push.length, 1);
  assert.deepEqual(status.transport.push[0], {
    peer: 'ctm-box-a',
    lastAttemptAt: '2026-10-18T00:00:00.000Z',
    lastOkAt: '2026-10-18T00:00:00.000Z',
    lastDeliveredSeq: 4,
    lastError: null,
  });
});

test('sync status ignores the retired hybrid-sync enable flag when no peers are configured', () => {
  const status = buildInstanceSyncStatus({
    env: { CTM_HYBRID_SYNC_ENABLED: '1' },
    manifest: { instanceId: 'ctm-box-a', primary: true, sync: {} },
    schema: {},
  });

  assert.equal(status.enabled, false);
});

test('sync status stays enabled when the retired hybrid-sync flag is explicitly off', () => {
  const status = buildInstanceSyncStatus({
    env: {
      CTM_HYBRID_SYNC_ENABLED: '0',
      CTM_SYNC_PEERS: PEERS,
      CTM_SYNC_PEER_INSTANCE_ID: 'ctm-peer',
    },
    manifest: { instanceId: 'ctm-primary', primary: true, sync: { peerInstanceId: 'ctm-peer' } },
    schema: { ownership: { implemented: true }, outbox: { implemented: true } },
  });

  assert.equal(status.enabled, true);
});

// The transcripts phase
// contribution is REMOVED. A `sync_transcript_replicas` table can no longer turn phase 4 on (nothing
// lands there any more) and the retired `CTM_SYNC_TRANSCRIPTS_ENABLED` flag is UNREAD. The
// completed-session kinds — or the durable sync schema — are the whole condition.
test('completed_session_metadata no longer counts a transcript replica table', () => {
  const env = {
    CTM_SYNC_PEERS: PEERS,
    CTM_SYNC_PEER_INSTANCE_ID: 'ctm-peer',
    CTM_SYNC_COMPLETED_SESSIONS_ENABLED: '0',
    CTM_SYNC_SESSIONS_ENABLED: '0',
  };
  const manifest = { instanceId: 'ctm-primary', primary: true, sync: { peerInstanceId: 'ctm-peer' } };
  const phase4 = (options = {}) => buildInstanceSyncStatus({ env, manifest, ...options })
    .phases.find((phase) => phase.name === 'completed_session_metadata');

  assert.equal(phase4({ schema: { transcripts: { implemented: true } } }).status, 'planned',
    'a transcript replica table cannot enable phase 4 any more');
  assert.equal(phase4({ schema: { transcripts: { implemented: true } } }).enabled, false);
  // The retired flag is UNREAD: on or off, with the replica table present, phase 4 stays planned.
  assert.equal(phase4({
    env: { ...env, CTM_SYNC_TRANSCRIPTS_ENABLED: '1' },
    schema: { transcripts: { implemented: true } },
  }).status, 'planned');
  assert.equal(phase4({ schema: {} }).status, 'planned');
  // The completed-session kind, or the durable sync schema, is still the whole condition.
  assert.equal(phase4({ env: { ...env, CTM_SYNC_COMPLETED_SESSIONS_ENABLED: '1' } }).status, 'enabled');
  assert.equal(phase4({ schema: { ownership: { implemented: true }, outbox: { implemented: true } } }).status, 'enabled');
});
