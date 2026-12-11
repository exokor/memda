'use strict';

// (session-overview freshness design): the standup snapshot unions the
// in-memory sessions map with DB startup-task rows whose session_id isn't in the map yet, so
// the Overview's corpus matches the sidebar's from the first snapshot after boot instead of
// catching up ~13s later as the map fills. These tests cover the pure union/dedupe/placeholder
// logic in lib/session-standup.js — no DB, no server.js, no process.env mutation.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  startupTaskPlaceholderSession,
  selectUnmatchedStartupTaskPlaceholders,
  isStandupStartupTaskSeedEnabled,
  classifySessionStandup,
  buildSessionStandupSnapshot,
} = require('../lib/session-standup');

const NOW = Date.parse('2026-07-27T12:00:00.000Z');

function startupTaskRow(overrides = {}) {
  return {
    session_id: 'task-1',
    ctm_session_id: 'task-1',
    label: 'Fix the widget',
    cmd: 'claude',
    cwd: '/repo/widget',
    branch: 'feature/widget',
    type: 'pty',
    created_at: '2026-07-27T11:00:00.000Z',
    last_meaningful_activity_at: 0,
    last_heartbeat: '',
    agent_session_id: null,
    claude_session_id: null,
    ...overrides,
  };
}

describe('startupTaskPlaceholderSession', () => {
  it('carries persisted metadata (label, cwd, branch, last activity) into a session-shaped placeholder', () => {
    const placeholder = startupTaskPlaceholderSession(startupTaskRow());
    assert.equal(placeholder.id, 'task-1');
    assert.equal(placeholder.label, 'Fix the widget');
    assert.equal(placeholder.cwd, '/repo/widget');
    assert.equal(placeholder.branch, 'feature/widget');
    assert.equal(placeholder.createdAt, '2026-07-27T11:00:00.000Z');
    assert.equal(placeholder.terminalLive, false);
    assert.equal(placeholder.restoreDeferred, true);
    assert.equal(placeholder.activeCtmSession, false);
  });

  it('falls back through last_meaningful_activity_at -> created_at for lastActivity (last_heartbeat is a liveness poll, never read as activity)', () => {
    const withActivity = startupTaskPlaceholderSession(startupTaskRow({ last_meaningful_activity_at: 1700000000000 }));
    assert.equal(withActivity.lastActivity, 1700000000000);

    // A maintenance-tick heartbeat with no real activity must NOT read back as lastActivity —
    // it is rewritten for every live session on every tick and would make every live session
    // look freshly touched.
    const withHeartbeatOnly = startupTaskPlaceholderSession(startupTaskRow({
      last_meaningful_activity_at: 0,
      last_heartbeat: '2026-07-27T11:30:00.000Z',
    }));
    assert.equal(withHeartbeatOnly.lastActivity, '2026-07-27T11:00:00.000Z', 'must fall through to created_at, not last_heartbeat');

    const createdOnly = startupTaskPlaceholderSession(startupTaskRow({ last_meaningful_activity_at: 0, last_heartbeat: '' }));
    assert.equal(createdOnly.lastActivity, '2026-07-27T11:00:00.000Z');
  });

  it('repeated heartbeat ticks with no real activity never change lastActivity (flag default ON)', () => {
    const row = startupTaskRow({ last_meaningful_activity_at: 0, last_heartbeat: '' });
    const baseline = startupTaskPlaceholderSession(row).lastActivity;
    for (let tick = 0; tick < 25; tick += 1) {
      // Simulate _heartbeatStartupTasksOnDbOwner rewriting last_heartbeat on every tick.
      row.last_heartbeat = new Date(Date.parse('2026-07-27T11:00:00.000Z') + tick * 60_000).toISOString();
      const placeholder = startupTaskPlaceholderSession(row);
      assert.equal(placeholder.lastActivity, baseline, `tick ${tick} must not move lastActivity`);
    }
  });

  it('flag-off (CTM_SIDEBAR_ACTIVITY_TRUTH=0) restores the legacy last_heartbeat fallback', () => {
    const prev = process.env.CTM_SIDEBAR_ACTIVITY_TRUTH;
    process.env.CTM_SIDEBAR_ACTIVITY_TRUTH = '0';
    delete require.cache[require.resolve('../lib/session-standup')];
    try {
      const { startupTaskPlaceholderSession: legacyPlaceholder } = require('../lib/session-standup');
      const withHeartbeat = legacyPlaceholder(startupTaskRow({
        last_meaningful_activity_at: 0,
        last_heartbeat: '2026-07-27T11:30:00.000Z',
      }));
      assert.equal(withHeartbeat.lastActivity, '2026-07-27T11:30:00.000Z');
    } finally {
      if (prev == null) delete process.env.CTM_SIDEBAR_ACTIVITY_TRUTH;
      else process.env.CTM_SIDEBAR_ACTIVITY_TRUTH = prev;
      delete require.cache[require.resolve('../lib/session-standup')];
    }
  });

  it('returns null for a falsy task or a row with no resolvable session id', () => {
    assert.equal(startupTaskPlaceholderSession(null), null);
    assert.equal(startupTaskPlaceholderSession({}), null);
    assert.equal(startupTaskPlaceholderSession({ session_id: '  ' }), null);
  });
});

describe('selectUnmatchedStartupTaskPlaceholders', () => {
  it('unions: every startup task not already in the live session list becomes a placeholder', () => {
    const existing = [{ id: 'live-1' }];
    const tasks = [startupTaskRow({ session_id: 'task-1' }), startupTaskRow({ session_id: 'task-2' })];
    const placeholders = selectUnmatchedStartupTaskPlaceholders(existing, tasks);
    assert.deepEqual(placeholders.map((p) => p.id).sort(), ['task-1', 'task-2']);
  });

  it('dedupes by id: a startup task matching an already-registered live session is skipped', () => {
    const existing = [{ id: 'task-1' }];
    const tasks = [startupTaskRow({ session_id: 'task-1' })];
    assert.deepEqual(selectUnmatchedStartupTaskPlaceholders(existing, tasks), []);
  });

  it('dedupes among the startup task rows themselves (defensive — should never happen from a real DB)', () => {
    const tasks = [startupTaskRow({ session_id: 'task-1', label: 'first' }), startupTaskRow({ session_id: 'task-1', label: 'second' })];
    const placeholders = selectUnmatchedStartupTaskPlaceholders([], tasks);
    assert.equal(placeholders.length, 1);
    assert.equal(placeholders[0].label, 'first');
  });

  it('counts parity: union of live + unmatched placeholders equals the total distinct id count', () => {
    const existing = [{ id: 'live-1' }, { id: 'live-2' }];
    const tasks = [
      startupTaskRow({ session_id: 'live-1' }), // already live — must not duplicate
      startupTaskRow({ session_id: 'task-1' }),
      startupTaskRow({ session_id: 'task-2' }),
    ];
    const placeholders = selectUnmatchedStartupTaskPlaceholders(existing, tasks);
    const merged = [...existing, ...placeholders];
    const distinctIds = new Set(merged.map((s) => s.id));
    assert.equal(merged.length, distinctIds.size);
    assert.equal(merged.length, 4); // live-1, live-2, task-1, task-2
  });

  it('ignores empty/missing inputs without throwing', () => {
    assert.deepEqual(selectUnmatchedStartupTaskPlaceholders(null, null), []);
    assert.deepEqual(selectUnmatchedStartupTaskPlaceholders([], []), []);
  });
});

describe('deferred-card classification (placeholder through the normal classifier)', () => {
  it('classifies a DB-seeded placeholder as status unknown, lifecycleState deferred, terminalLive false, restoreDeferred true', () => {
    const placeholder = startupTaskPlaceholderSession(startupTaskRow());
    const card = classifySessionStandup(placeholder, {}, NOW);
    assert.equal(card.status, 'unknown');
    assert.equal(card.lifecycleState, 'deferred');
    assert.equal(card.terminalLive, false);
    assert.equal(card.restoreDeferred, true);
    assert.equal(card.activeCtmSession, false);
    // Lands in the resumable lane via the normal classifier, not needs-user/running — there's
    // no live signal (no worktree status, no waiting/attention flags) for a bare placeholder
    // to be running, blocked, or reviewable.
    assert.equal(card.lane, 'continue_later');
    assert.equal(card.title, 'Fix the widget');
    assert.equal(card.branch, 'feature/widget');
  });

  it('buildSessionStandupSnapshot unions a live session and a seeded placeholder into one snapshot with correct counts', () => {
    const live = { id: 'live-1', label: 'Live session', standupStatus: 'running', lastActivity: NOW - 1000 };
    const placeholder = startupTaskPlaceholderSession(startupTaskRow({ session_id: 'task-1', label: 'Deferred session' }));
    const snapshot = buildSessionStandupSnapshot({ sessions: [live, placeholder], now: NOW });

    assert.equal(snapshot.counts.total, 2);
    const ids = snapshot.sessions.map((c) => c.id).sort();
    assert.deepEqual(ids, ['live-1', 'task-1']);

    const deferredCard = snapshot.sessions.find((c) => c.id === 'task-1');
    assert.equal(deferredCard.status, 'unknown');
    assert.equal(deferredCard.lifecycleState, 'deferred');
    assert.equal(deferredCard.restoreDeferred, true);

    const liveCard = snapshot.sessions.find((c) => c.id === 'live-1');
    assert.equal(liveCard.lane, 'running');
    assert.equal(liveCard.restoreDeferred, false);

    // Lane counts sum back to the total (counts parity end-to-end through the real snapshot builder).
    const laneSum = snapshot.lanes.reduce((sum, lane) => sum + lane.sessions.length, 0);
    assert.equal(laneSum, snapshot.counts.total);
  });

  it('a promoted session (now live, same id as a former placeholder) is not duplicated — union keeps the live entry authoritative', () => {
    const live = { id: 'task-1', label: 'Now live', standupStatus: 'running', lastActivity: NOW };
    const tasks = [startupTaskRow({ session_id: 'task-1', label: 'Stale DB label' })];
    const placeholders = selectUnmatchedStartupTaskPlaceholders([live], tasks);
    assert.deepEqual(placeholders, []);
    const snapshot = buildSessionStandupSnapshot({ sessions: [live, ...placeholders], now: NOW });
    assert.equal(snapshot.counts.total, 1);
    assert.equal(snapshot.sessions[0].lane, 'running');
  });
});

describe('isStandupStartupTaskSeedEnabled (flag, default)', () => {
  it('is enabled when the env var is unset (default ON in code)', () => {
    assert.equal(isStandupStartupTaskSeedEnabled({}), true);
  });

  it('is enabled for any value other than the literal string "0"', () => {
    assert.equal(isStandupStartupTaskSeedEnabled({ CTM_OVERVIEW_STANDUP_SEED_DB: '1' }), true);
    assert.equal(isStandupStartupTaskSeedEnabled({ CTM_OVERVIEW_STANDUP_SEED_DB: 'true' }), true);
  });

  it('is disabled only when explicitly set to "0" (kill switch)', () => {
    assert.equal(isStandupStartupTaskSeedEnabled({ CTM_OVERVIEW_STANDUP_SEED_DB: '0' }), false);
  });

  it('reads the passed-in env object fresh on every call (no module-load caching)', () => {
    const env = { CTM_OVERVIEW_STANDUP_SEED_DB: '0' };
    assert.equal(isStandupStartupTaskSeedEnabled(env), false);
    env.CTM_OVERVIEW_STANDUP_SEED_DB = '1';
    assert.equal(isStandupStartupTaskSeedEnabled(env), true);
  });
});
