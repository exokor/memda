'use strict';

// The live-session COUNT limit is REMOVED -- and so is the code that read it. `lifecycleConfigFromEnv`
// no longer carries a `maxLiveSessions` key at all (the env value is ignored, and
// `ignoredLiveSessionCapNotice()` is the one boot line that says so), so:
//   * server/parts/26-record-lifecycle.js#_reserveLifecycleWakeSlot -> admits, never refuses, never parks
//   * server/parts/26-record-lifecycle.js#_enforceLifecycleCap / #_scheduleLifecycleCapRetry -> deleted
//   * server/parts/54-start-deferred.js (prewarm admission)        -> no live-cap skip
//   * server/parts/27-state-sync.js (critical pressure target)     -> a fixed memory-pressure target
// Memory-pressure parking (the CTM_PARK_* tiers, swap/free-memory sweeps, the RSS budget) is
// untouched and remains the protection; this file only proves the COUNT gate is gone.
//
// Tier: unit. Nothing binds a port, spawns a process, or touches the user's data dir.

const test = require('node:test');
const assert = require('node:assert/strict');

const S = require('../server/state');
const recordLifecycle = require('../server/parts/26-record-lifecycle');
const wsOutbound = require('../server/parts/01-ws-outbound');
const markServer = require('../server/parts/19-mark-server');
const stateSync = require('../server/parts/27-state-sync');
const scheduleRecent = require('../server/parts/17-schedule-recent');
const { lifecycleConfigFromEnv, automaticParkSweepPolicy } = require('../lib/session-lifecycle');

// The bare split part loads with an EMPTY `S` (server/state.js is Object.create(null)); the
// lifecycle view it builds for the wake path below needs these collaborators. None of them is the
// subject under test -- the count gate is simply absent.
function installHost({ liveCount }) {
  const sessions = new Map();
  for (let index = 0; index < liveCount; index += 1) {
    sessions.set(`live-${index}`, {
      id: `live-${index}`, ptyProcess: {}, createdAt: 1, clients: [{ readyState: 1 }], cmd: '',
    });
  }
  const parked = [];
  S.sessions = sessions;
  S.wss = { clients: new Set() };
  S._lifecycleConfig = lifecycleConfigFromEnv({});
  S._lifecycleWakeReservations = new Map();
  S._lifecycleWakeAdmissionQueue = { items: [], push(_lane, item) { this.items.push(item); }, pop() { return this.items.shift(); } };
  S._lifecycleWakeAdmissionPumping = false;
  S.RESUME_PRIORITY_LANE_ENABLED = false;
  S._lifecycleVisibilityGrace = new Map();
  S.sessionPark = {
    parkSession: async (id, options = {}) => {
      parked.push({ id, reason: options.reason });
      const session = sessions.get(id);
      if (session) session._exited = true;
      return { ok: true };
    },
  };
  // Victim ranking is someone else's contract; this file owns the wake admission, so the selector
  // hands back the first view it is offered.
  S.selectParkVictim = (views) => views[0] || null;
  S.automaticParkSweepPolicy = automaticParkSweepPolicy;
  S.queueEngine = { getState: () => null };
  S.autoApprovalBuffers = new Map();
  S.detectAgentType = () => 'shell';
  S.canResumeAgent = () => false;
  S.getResumeSpec = () => null;
  S.sessionPolicy = () => ({ parkable: false });
  S._statusLedgerFor = () => null;
  S.restoreRuntime = { restoreStartingActive: () => false };
  markServer._standupWaitingReason = () => null;
  markServer._standupLiveStatusForSession = () => 'idle';
  markServer._standupIsBlockingWaitingReason = () => false;
  markServer._backgroundAgentsActive = () => false;
  stateSync._sessionIsDeclaredShown = () => false;
  scheduleRecent._inRestoreStorm = () => false;
  return { parked, sessions };
}

function captureWsSend() {
  const sent = [];
  const original = wsOutbound._wsSend;
  wsOutbound._wsSend = (client, data) => { sent.push({ client, data: JSON.parse(data) }); };
  return { sent, restore: () => { wsOutbound._wsSend = original; } };
}

test('the config object carries no count limit at all', () => {
  assert.equal('maxLiveSessions' in lifecycleConfigFromEnv({}), false, 'the key is gone, not pinned to 0');
  assert.equal('maxLiveSessions' in lifecycleConfigFromEnv({ CTM_MAX_LIVE_SESSIONS: '50' }), false);
  assert.equal('maxLiveSessions' in lifecycleConfigFromEnv({ CTM_MAX_LIVE_SESSIONS: '4' }), false);
});

test('with 55 live sessions and none parkable, the wake slot still reserves: no live_session_cap', async () => {
  const { parked } = installHost({ liveCount: 55 });
  const capture = captureWsSend();
  let result;
  try {
    result = await recordLifecycle._reserveLifecycleWakeSlot('waking-1', { origin: 'user-click' });
  } finally {
    capture.restore();
  }
  assert.deepEqual(result, { ok: true }, 'the reservation is admitted, not refused');
  assert.equal(result.code, undefined, 'no live_session_cap code rides the admission');
  assert.deepEqual(parked, [], 'nothing was parked for count');
  assert.deepEqual(capture.sent, [], 'and no live-session-limit notice was sent to a client');
  // The reservation is pure bookkeeping now: the id is recorded (and released by the caller when
  // the activation settles) and nothing else happens.
  assert.deepEqual([...S._lifecycleWakeReservations.keys()], ['waking-1']);
  recordLifecycle._releaseLifecycleWakeSlot('waking-1');
  assert.equal(S._lifecycleWakeReservations.size, 0, 'release still empties the reservation');
});

test('the count-limit machinery is gone from the split part (no export, no cap sweep, no notice)', async () => {
  for (const name of ['_enforceLifecycleCap', '_scheduleLifecycleCapRetry', '_notifyLifecycleWakeBlocked',
    '_wakeBlockedDetail', '_wakeBlockedNoticeOwnsUi']) {
    assert.equal(name in recordLifecycle, false, `${name} must not be exported any more`);
  }
  const { parked } = installHost({ liveCount: 55 });
  // A second admission of the SAME id is idempotent and still parks nobody.
  await recordLifecycle._reserveLifecycleWakeSlot('waking-1', { origin: 'background' });
  const again = await recordLifecycle._reserveLifecycleWakeSlot('waking-1', { origin: 'background' });
  assert.deepEqual(again, { ok: true, alreadyReserved: true });
  assert.deepEqual(parked, [], 'no `reason:cap` park can happen: the count limit does not exist');
});
