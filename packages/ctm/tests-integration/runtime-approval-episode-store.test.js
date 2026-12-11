'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const { createApprovalEpisode, reduceApprovalEpisode } = require('../lib/approval-episode-v2');
const { recordApprovalEpisodeEvent } = require('../lib/runtime-approval-recorder');
const tempDb = require('../tests/helpers/temp-db');

function advance(state, type, patch = {}) {
  const result = reduceApprovalEpisode(state, {
    type, sequence: state.sequence + 1, atMs: 100 + state.sequence + 1, ...patch,
  });
  assert.equal(result.ok, true, result.violation);
  return result.state;
}

test('real isolated SQLite store keeps policy allow pending until provider acceptance', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-approval-v2-store-'));
  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
  try {
    let episode = createApprovalEpisode({
      approvalId: 'approval-store-1', episodeKey: 'codex:store-1',
      ctmSessionId: 'session-store-1', provider: 'codex',
      providerRequestIds: ['request-store-1'], actionHash: 'c'.repeat(32),
      requestedAtMs: 100, processGeneration: 1,
    });
    await recordApprovalEpisodeEvent(db, 'approval_episode_opened', episode);
    episode = advance(episode, 'admit');
    episode = advance(episode, 'policy_decided', { decision: 'allow' });
    await recordApprovalEpisodeEvent(db, 'approval_policy_decided', episode);
    let [row] = db.listRuntimeApprovals('session-store-1');
    assert.equal(row.status, 'pending');
    assert.equal(row.phase, 'policy_decided');
    assert.equal(row.outcome, 'none');

    episode = advance(episode, 'delivery_started', { attemptId: 'attempt-store-1' });
    episode = advance(episode, 'delivery_result', { deliveryState: 'sent', reasonCode: 'rpc_written' });
    episode = advance(episode, 'provider_resolved', { resolution: 'accepted', reasonCode: 'provider_resolved' });
    await recordApprovalEpisodeEvent(db, 'approval_episode_terminal', episode);
    [row] = db.listRuntimeApprovals('session-store-1');
    assert.equal(row.status, 'approved');
    assert.equal(row.phase, 'terminal');
    assert.equal(row.outcome, 'approved');
    assert.equal(row.deliveryState, 'acknowledged');
    assert.equal(row.sequence, episode.sequence);

    const columns = new Set(db.getDomainDb('core').prepare('PRAGMA table_info(ctm_runtime_approvals)').all().map(item => item.name));
    for (const name of ['episode_key', 'phase', 'outcome', 'delivery_state', 'sequence', 'terminal_at_ms']) {
      assert.equal(columns.has(name), true, name);
    }
  } finally {
    db.closeDb();
  }
});
