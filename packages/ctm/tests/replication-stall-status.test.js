'use strict';

// "replication status says what is wrong and for how long"
//
// WHY. MEASURED: one pool member's sync upload to the primary failed on 129 of 129 attempts
// and NOTHING said so — the population status exposed a counter and a `lastCode`, and a count has no
// threshold that separates a burst from a stall. Four things had to become true, and this file proves
// each of them against the REAL modules (no port, no child process, no DB, no real clock):
//
//   The outcome recorder derives a per-direction STATE and counts consecutive failures, and the
//          transport's own errno reaches it as a CLOSED cause (`ECONNREFUSED` -> `refused`);
//   A direction that has been failing past STALL_AFTER_MS while work is PENDING reads `stalled`
//          and appears in `replication.stalled[]`; with nothing pending it reads `idle` and does not;
//   While stalled, ONE line per direction per hour of fake time — never one per attempt;
//   Every one of the sixteen readiness checks names itself in a closed `readyDetail`, and
//          `readyReason` keeps the exact value it has always had;
//   No field this change adds carries a host name, an address, a URL or a path.
//
// Plus the Machines row: a peer whose direction is stalled reads `{ state: 'stalled', since }` through
// `lib/memory-sync.js#memorySyncMemberState` and `lib/api/machines/parts/01-self-hub.js#_memorySyncFor`,
// and the client label starts "sync stalled" (with whole hours when the caller passes a clock).
//
// Only invented ids and hosts appear below ('peer-a', example.test).

const test = require('node:test');
const assert = require('node:assert/strict');

const populationData = require('../lib/population-data');
const replicationOutcomes = require('../lib/replication-outcomes');
const transport = require('../lib/population-data-transport');
const memorySync = require('../lib/memory-sync');
// The split entry installs the machines module's shared state (the pairing/directory facades its
// `configure()` binds); the part carries the accessor this change extends. Loaded in this order on purpose.
require('../lib/api/machines');
const machinesPart = require('../lib/api/machines/parts/01-self-hub');
const shared = require('../public/js/machine-pool-shared.js');

const NOW = 1_760_000_000_000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const SELF = 'ctm-leaf-wp2';
const PRIMARY = 'ctm-hub-wp2';
const STANDBY = 'ctm-standby-wp2';
const SELF_BRAIN = 'brain-leaf-wp2';
const POOL = 'pool-wp2';
const DIGEST = 'c'.repeat(64);

/* ------------------------------------------------------------------------------------------------
 * The recorder seams: one fresh logger + clock per case, so no case can read another's lines.
 * ---------------------------------------------------------------------------------------------- */

function freshRecorder(clock) {
  replicationOutcomes._resetForTests();
  const lines = [];
  let at = clock === undefined ? NOW : clock;
  replicationOutcomes.configure({ log: (line) => lines.push(line), now: () => at });
  return {
    lines,
    at: () => at,
    advance(ms) { at += ms; },
  };
}

/* ------------------------------------------------------------------------------------------------
 * The producer harness (the same seams tests/population-refusal-status-observability.test.js uses): a
 * NON-PRIMARY producer whose one admitted, enabled primary row is dialable, with an injected
 * `fetchImpl` — the transport is REAL, only the socket is a stub.
 * ---------------------------------------------------------------------------------------------- */

function runtimeFacts(over = {}) {
  return {
    configured: true,
    self: SELF,
    poolId: POOL,
    roots: [PRIMARY, STANDBY],
    admittedPeerIds: [PRIMARY, STANDBY],
    assignmentDigest: DIGEST,
    acknowledgedTargets: [PRIMARY],
    revision: 1,
    ...over,
  };
}

function localBrainFront() {
  return {
    async requestJson() {
      return {
        status: 200,
        json: { instanceId: SELF_BRAIN, clockSeedDone: true, membership: { homeInstanceId: SELF_BRAIN } },
      };
    },
  };
}

async function conversationLocal(action) {
  if (action === 'conversationSyncVector') return { instanceId: SELF, seedDone: true };
  return null;
}

function producer(fetchImpl, runtimeOver = {}) {
  const facts = runtimeFacts(runtimeOver);
  const population = {
    snapshot: () => ({ ...facts }),
    isAdmittedPeer: (id) => facts.admittedPeerIds.includes(id),
  };
  const instance = populationData.createPopulationData({
    runtime: () => population,
    hubRole: () => ({
      currentMachineResponsibilities: () => ({ 'memory-home': { name: 'memory-home', assigneeInstanceId: PRIMARY } }),
    }),
    originBinding: () => ({ readOrigin: async () => ({ binding: null }), bindOrigin: async () => ({ ok: true }) }),
    db: null,
    memda: () => localBrainFront(),
    runOwnerAction: conversationLocal,
    machineRow: (peerId) => (peerId === PRIMARY ? { instanceId: PRIMARY, url: 'http://hub.example', enabled: true } : null),
    fetchImpl,
    now: () => NOW,
  });
  return { instance, population };
}

function tickOnce(harness) {
  return harness.instance.tick({ selfInstanceId: SELF, population: harness.population });
}

/** A socket that refuses every connect — the measured 129/129 case, with an address in the message. */
function refusedFetch() {
  return async () => {
    throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9 (example.test)'), { code: 'ECONNREFUSED' });
  };
}

function groupOf(snapshot, peer = PRIMARY, domain = 'brain') {
  return snapshot.groups.find((group) => group.path === 'native-upload' && group.peer === peer && group.domain === domain);
}

/**
 * A socket that ANSWERS and refuses — a brand-less non-2xx, the peer's OWN status (no brand header, so
 * the transport keeps the refusal as its code + status). Nothing here is a transport fault, so the ONLY
 * thing that can name the closed cause is the status CLASS.
 */
function peerReplyFetch(status) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify({}),
  });
}

/* ================================================================================================
 * Three failed uploads read failing / 3 / refused / null.
 * ============================================================================================== */

test('three refused uploads read state "failing", 3 consecutive failures, cause "refused", no last success', async () => {
  const clock = freshRecorder();
  const harness = producer(refusedFetch());

  for (let i = 0; i < 3; i += 1) await tickOnce(harness); // eslint-disable-line no-await-in-loop

  const snapshot = replicationOutcomes.snapshot();
  assert.deepEqual(snapshot.states, ['ok', 'failing', 'stalled', 'idle']);
  const brain = groupOf(snapshot);
  assert.equal(brain.state, 'failing', JSON.stringify(brain));
  assert.equal(brain.consecutiveFailures, 3, JSON.stringify(brain));
  assert.equal(brain.lastCause, 'refused', JSON.stringify(brain));
  assert.equal(brain.lastOkAt, null, 'the direction has never succeeded');
  assert.equal(brain.lastAttemptAt, new Date(NOW).toISOString());
  assert.equal(brain.lastCode, 'population_transport_failed');
  assert.equal(brain.count, 3);
  assert.equal(brain.failed, 3);
  assert.equal(snapshot.totals.stalled, 0, 'three failures inside a day is not a stall');
  assert.deepEqual(snapshot.stalled, []);
  assert.ok(clock.lines.length > 0, 'the state change is still logged');
  replicationOutcomes._resetForTests();
});

test('the transport maps the errno to ONE closed cause word and drops the error object', () => {
  const cases = [
    ['ENOTFOUND', 'dns'], ['EAI_AGAIN', 'dns'], ['ECONNREFUSED', 'refused'],
    ['ETIMEDOUT', 'timeout'], ['ESOCKETTIMEDOUT', 'timeout'], ['ECONNRESET', 'reset'], ['EPIPE', 'reset'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'tls'], ['DEPTH_ZERO_SELF_SIGNED_CERT', 'tls'],
    ['SOMETHING_NEW', 'unknown'],
  ];
  for (const [code, cause] of cases) {
    assert.equal(transport.causeOfError(Object.assign(new Error('x'), { code })), cause, code);
  }
  assert.equal(transport.causeOfError(Object.assign(new Error('aborted'), { name: 'AbortError' })), 'timeout');
  assert.equal(transport.causeOfError(null, 'body'), 'body', 'a code-less error keeps the caller fallback');
  const wrapped = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('self-signed'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) });
  assert.equal(transport.causeOfError(wrapped, 'unknown'), 'tls', "Node fetch's errno on err.cause.code is classified");
  assert.equal(transport.causeOfStatus(503), 'http_5xx');
  assert.equal(transport.causeOfStatus(409), 'http_4xx');
  assert.equal(transport.causeOfStatus(302), 'unknown');
  assert.deepEqual(transport.CAUSES, ['dns', 'refused', 'timeout', 'reset', 'tls', 'http_4xx', 'http_5xx', 'body', 'unknown']);
});

test('a peer that ANSWERS and refuses records the STATUS CLASS as the cause (no transport fault)', async () => {
  // The refusal has no errno — the socket connected and a peer replied — so the only honest cause is the
  // reply's class. 4xx -> http_4xx, 5xx -> http_5xx; the class is derived from the SAME status the
  // refusal already carries, through the transport's ONE mapper, so no code is left without a cause.
  for (const [status, cause] of [[403, 'http_4xx'], [503, 'http_5xx']]) {
    freshRecorder();
    const harness = producer(peerReplyFetch(status));
    await tickOnce(harness); // eslint-disable-line no-await-in-loop

    const brain = groupOf(replicationOutcomes.snapshot());
    assert.equal(brain.lastCode, `population_peer_http_${status}`, JSON.stringify(brain));
    assert.equal(brain.lastCause, cause, `status ${status} -> ${cause}: ${JSON.stringify(brain)}`);
    assert.equal(brain.state, 'failing');

    // …and the class travels as a WORD only: the status itself is a separate, allowed field.
    const serialized = JSON.stringify(brain);
    assert.equal(serialized.includes('http_'), true);
    assert.equal(/https?:\/\//.test(serialized), false, 'a cause word is never a URL');
    replicationOutcomes._resetForTests();
  }
});

/* ================================================================================================
 * A day of failure with work pending is a stall; with no work pending it is idle.
 * ============================================================================================== */

test('past STALL_AFTER_MS with work pending the direction is "stalled" and listed; with none pending it is "idle"', () => {
  const clock = freshRecorder();
  const record = (over = {}) => replicationOutcomes.record({
    path: 'native-upload', peer: 'peer-a', domain: 'brain', ok: false,
    code: 'population_transport_failed', cause: 'refused', ...over,
  });

  record();
  assert.equal(groupOf(replicationOutcomes.snapshot(), 'peer-a').state, 'failing');

  // Exactly a day is NOT yet a stall — the rule is strictly older than the threshold.
  clock.advance(DAY);
  record();
  assert.equal(groupOf(replicationOutcomes.snapshot(), 'peer-a').state, 'failing', 'a day exactly is still "failing"');

  clock.advance(1);
  record();
  const stalled = replicationOutcomes.snapshot();
  assert.equal(groupOf(stalled, 'peer-a').state, 'stalled');
  assert.equal(stalled.totals.stalled, 1);
  assert.deepEqual(stalled.stalled, [{
    path: 'native-upload', peer: 'peer-a', domain: 'brain',
    lastOkAt: null, lastCode: 'population_transport_failed', lastCause: 'refused',
    since: new Date(NOW).toISOString(),
  }]);

  // The peer's own read: the row asks this, not the list.
  const forPeer = replicationOutcomes.stalledFor('peer-a');
  assert.deepEqual(forPeer, stalled.stalled[0]);
  assert.equal(replicationOutcomes.stalledFor('peer-b'), null, 'another peer claims nothing');
  assert.equal(replicationOutcomes.stalledFor(''), null);

  // NO WORK PENDING: the caller stated this direction has nothing left to send, so it is idle, and an
  // idle direction is NOT an alarm.
  clock.advance(DAY);
  record({ pending: false, code: 'population_nothing_pending' });
  const idle = replicationOutcomes.snapshot();
  assert.equal(groupOf(idle, 'peer-a').state, 'idle');
  assert.equal(idle.totals.stalled, 0);
  assert.deepEqual(idle.stalled, []);
  assert.equal(replicationOutcomes.stalledFor('peer-a'), null);
  replicationOutcomes._resetForTests();
});

test('a direction that HAS succeeded measures the stall from its last success, and a later success clears it', () => {
  const clock = freshRecorder();

  replicationOutcomes.record({ path: 'native-upload', peer: 'peer-a', domain: 'brain', ok: true, pages: 1, applied: 1 });
  assert.equal(groupOf(replicationOutcomes.snapshot(), 'peer-a').state, 'ok');
  clock.advance(3 * HOUR);
  replicationOutcomes.record({ path: 'native-upload', peer: 'peer-a', domain: 'brain', ok: false, code: 'population_peer_http_503', cause: 'http_5xx' });
  clock.advance(DAY);
  const stalled = replicationOutcomes.snapshot();
  assert.equal(groupOf(stalled, 'peer-a').state, 'stalled');
  // `lastOkAt` is the anchor, so the row can say how long the DATA has been stuck.
  assert.equal(stalled.stalled[0].since, new Date(NOW).toISOString());
  assert.equal(stalled.stalled[0].lastOkAt, new Date(NOW).toISOString());
  assert.deepEqual(Object.keys(stalled.stalled[0]).sort(), ['domain', 'lastCause', 'lastCode', 'lastOkAt', 'path', 'peer', 'since']);

  // A success resets the failure run and the cause, so the next read is ok and nothing is stalled.
  replicationOutcomes.record({ path: 'native-upload', peer: 'peer-a', domain: 'brain', ok: true, pages: 1, applied: 1 });
  const healthy = groupOf(replicationOutcomes.snapshot(), 'peer-a');
  assert.equal(healthy.state, 'ok');
  assert.equal(healthy.consecutiveFailures, 0);
  assert.equal(healthy.lastCause, null);
  assert.deepEqual(replicationOutcomes.snapshot().stalled, []);
  replicationOutcomes._resetForTests();
});

test('the producer\'s own status publishes the stalled directions (`replication.stalled`)', async () => {
  freshRecorder();
  const harness = producer(refusedFetch());

  await tickOnce(harness);
  await tickOnce(harness);
  await tickOnce(harness);
  assert.deepEqual(harness.instance.snapshot().replication.stalled, [], 'not yet a day');

  replicationOutcomes.configure({ now: () => NOW + DAY + 1 });
  await tickOnce(harness);

  const stalled = harness.instance.snapshot().replication.stalled;
  assert.equal(stalled.length, 2, JSON.stringify(stalled));
  assert.deepEqual(stalled.map((entry) => entry.domain), ['brain', 'conversation']);
  assert.deepEqual(stalled[0], {
    path: 'native-upload', peer: PRIMARY, domain: 'brain',
    lastOkAt: null, lastCode: 'population_transport_failed', lastCause: 'refused',
    since: new Date(NOW).toISOString(),
  });
  replicationOutcomes._resetForTests();
});

/* ================================================================================================
 * One line per direction per hour of stall, never one per attempt.
 * ============================================================================================== */

test('while stalled the line appears once per hour of fake time, not once per attempt', () => {
  const clock = freshRecorder();
  const record = () => replicationOutcomes.record({
    path: 'native-upload', peer: 'peer-a', domain: 'brain', ok: false,
    code: 'population_transport_failed', cause: 'refused',
  });

  record(); // the first failure: the state-change line only
  clock.advance(25 * HOUR);
  for (let i = 0; i < 10; i += 1) { record(); clock.advance(20 * 60 * 1000); } // 10 attempts over 3 h 20 m

  const stallLines = clock.lines.filter((line) => line.includes('stalled for'));
  assert.equal(stallLines.length, 4, `${stallLines.length} stall lines for 11 attempts:\n${stallLines.join('\n')}`);
  for (const line of stallLines) {
    assert.match(line, /^\[replication\] peer-a brain native-upload: stalled for \d+ h \(failures=\d+ cause=refused\)$/);
  }
  assert.deepEqual(stallLines.map((line) => line.match(/stalled for (\d+) h/)[1]), ['25', '26', '27', '28']);
  // Nothing off the wire, and no host/address/URL/path, can reach the line.
  const joined = clock.lines.join('\n');
  for (const leak of ['http', 'example.test', '127.0.0.1', 'ECONNREFUSED', '/api', 'Error:']) {
    assert.equal(joined.includes(leak), false, `the line must not carry ${leak}: ${joined}`);
  }
  replicationOutcomes._resetForTests();
});

/* ================================================================================================
 * The sixteen checks behind homeVerified, each naming itself; `readyReason` unchanged.
 * ============================================================================================== */

const VERDICT_BASE = () => ({
  configured: true,
  stopped: false,
  role: 'primary',
  plan: { ok: true, primary: PRIMARY, standby: STANDBY, defaultReplicaTargets: [], extraOfflineReplicas: [] },
  digest: DIGEST,
  homeFenceOk: () => true,
  acknowledged: () => true,
  isReplicaHolder: () => false,
  ownUpload: {
    brain: { homeVerified: true, caughtUp: true, digest: DIGEST },
    conversation: { homeVerified: true, caughtUp: true, digest: DIGEST },
  },
  replica: { brain: { complete: true, digest: DIGEST }, conversation: { complete: true, digest: DIGEST } },
});

/**
 * The NON-PRIMARY brain path reads the brain proof TWICE: `homeVerified('brain')` needs its digest to
 * equal the assignment's, and the own-upload re-check compares the same fact again. Today's producer
 * writes both together in one assignment (lib/population-data.js:965), so the re-check can never
 * disagree — it is the ONE defensive clause of the sixteen that the producer alone cannot reach. This
 * fixture makes the record answer the home-verified proof with the assignment digest and the re-check
 * with another, so the clause can still be proved to name itself. (The conversation leg has no such
 * first read on this path, so its own re-check is isolated by an ordinary mismatched proof.)
 */
function shadowedProof() {
  let reads = 0;
  return {
    homeVerified: true,
    caughtUp: true,
    get digest() { reads += 1; return reads === 1 ? DIGEST : 'f'.repeat(64); },
  };
}

/** The sixteen fixtures: ONE check failing each, in the chain's own order. */
const VERDICT_CASES = [
  ['unconfigured', 'unconfigured', (facts) => { facts.configured = false; }],
  ['stopped', 'stopped', (facts) => { facts.stopped = true; }],
  ['invalid_configuration', 'plan_missing', (facts) => { facts.plan = null; }],
  ['invalid_configuration', 'plan_invalid', (facts) => { facts.plan = { ok: false, code: 'population_setup_required' }; }],
  ['unconfigured', 'digest_missing', (facts) => { facts.digest = ''; }],
  ['memory_home_unverified', 'memory_home_fence', (facts) => { facts.homeFenceOk = () => false; }],
  ['local_home_unverified', 'local_home_brain_unverified', (facts) => { facts.ownUpload.brain.homeVerified = false; }],
  ['local_home_unverified', 'local_home_conversation_unverified', (facts) => { facts.ownUpload.conversation.homeVerified = false; }],
  ['memory_home_unverified', 'home_brain_unverified', (facts) => { facts.role = 'leaf'; facts.ownUpload.brain.homeVerified = false; }],
  ['primary_ack_lost', 'primary_ack_lost', (facts) => { facts.role = 'leaf'; facts.acknowledged = () => false; }],
  ['own_upload_catching_up', 'own_upload_brain_caught_up', (facts) => { facts.role = 'leaf'; facts.ownUpload.brain.caughtUp = false; }],
  ['own_upload_catching_up', 'own_upload_brain_digest', (facts) => { facts.role = 'leaf'; facts.ownUpload.brain = shadowedProof(); }],
  ['own_upload_catching_up', 'own_upload_conversation_caught_up', (facts) => { facts.role = 'leaf'; facts.ownUpload.conversation.caughtUp = false; }],
  ['own_upload_catching_up', 'own_upload_conversation_digest', (facts) => { facts.role = 'leaf'; facts.ownUpload.conversation.digest = 'f'.repeat(64); }],
  ['replica_catching_up', 'replica_brain_catching_up', (facts) => { facts.role = 'leaf'; facts.isReplicaHolder = () => true; facts.replica.brain = { complete: false, digest: null }; }],
  ['replica_catching_up', 'replica_conversation_catching_up', (facts) => { facts.role = 'leaf'; facts.isReplicaHolder = () => true; facts.replica.conversation = { complete: false, digest: null }; }],
];

test('each of the sixteen checks names itself, distinctly, and readyReason keeps its own value', () => {
  assert.equal(populationData.READY_DETAILS.length, 16, 'sixteen checks behind homeVerified');
  assert.ok(Object.isFrozen(populationData.READY_DETAILS), 'the vocabulary is closed');

  const seen = new Set();
  for (const [reason, detail, break1] of VERDICT_CASES) {
    const facts = VERDICT_BASE();
    break1(facts);
    const verdict = populationData.readyVerdict(facts);
    assert.equal(verdict.detail, detail, `detail for ${detail}`);
    assert.equal(verdict.reason, reason, `reason is byte-identical to today for ${detail}`);
    assert.ok(populationData.READY_DETAILS.includes(verdict.detail), `${detail} is a member of the closed list`);
    seen.add(verdict.detail);
  }
  assert.equal(seen.size, 16, 'sixteen distinct details');
  assert.deepEqual([...seen].sort(), [...populationData.READY_DETAILS].sort(), 'the fixtures cover the whole list');

  // A healthy box has nothing to name: the fall-through is the success exit, not a seventeenth check.
  assert.deepEqual(populationData.readyVerdict(VERDICT_BASE()), { reason: 'per_node_verified', detail: null });
  // An unreadable facade is a failed check, never a crash.
  assert.deepEqual(populationData.readyVerdict({ ...VERDICT_BASE(), homeFenceOk: null }), { reason: 'memory_home_unverified', detail: 'memory_home_fence' });
});

test('the real status carries the pair, and only a member of the closed list (or null) ever appears', async () => {
  freshRecorder();

  // Unconfigured: nothing is set up, and the status says which check noticed.
  const unconfigured = producer(refusedFetch(), { configured: false });
  assert.equal(unconfigured.instance.snapshot().readyReason, 'unconfigured');
  assert.equal(unconfigured.instance.snapshot().readyDetail, 'unconfigured');

  // Invalid plan: the runtime is configured but names no usable roots.
  const invalid = producer(refusedFetch(), { roots: [] });
  assert.equal(invalid.instance.snapshot().readyReason, 'invalid_configuration');
  assert.equal(invalid.instance.snapshot().readyDetail, 'plan_invalid');

  // Stopped: the operator's own stop is its own detail.
  const stopped = producer(refusedFetch());
  stopped.instance.stop();
  assert.equal(stopped.instance.snapshot().readyReason, 'stopped');
  assert.equal(stopped.instance.snapshot().readyDetail, 'stopped');

  // A live status after a real tick: the transport refused, so the unproven check is named.
  const harness = producer(refusedFetch());
  await tickOnce(harness);
  const snapshot = harness.instance.snapshot();
  assert.equal(snapshot.readyReason, 'memory_home_unverified');
  assert.equal(snapshot.readyDetail, 'home_brain_unverified');
  assert.ok(populationData.READY_DETAILS.includes(snapshot.readyDetail));
  replicationOutcomes._resetForTests();
});

/* ================================================================================================
 * Nothing this change adds carries a host, an address, a URL or a path.
 * ============================================================================================== */

test('the serialized status carries no host, address, URL or path', async () => {
  freshRecorder();
  const harness = producer(refusedFetch());
  for (let i = 0; i < 3; i += 1) await tickOnce(harness); // eslint-disable-line no-await-in-loop
  replicationOutcomes.configure({ now: () => NOW + DAY + 1 });
  await tickOnce(harness);

  const status = harness.instance.snapshot();
  assert.equal(status.replication.stalled.length, 2, 'the fixture really is stalled');
  const serialized = JSON.stringify(status);
  for (const leak of ['http', 'example.test', 'hub.example', '127.0.0.1', 'ECONNREFUSED', 'Error:', '/api', 'localhost']) {
    assert.equal(serialized.includes(leak), false, `the status must not carry ${leak}`);
  }
  assert.equal(serialized.includes('/'), false, 'a filesystem path or a URL is never published');

  // …and the recorder's own snapshot is subject to the same rule, byte for byte.
  const recorded = JSON.stringify(replicationOutcomes.snapshot());
  for (const leak of ['http', 'example.test', '127.0.0.1', 'ECONNREFUSED', '/']) {
    assert.equal(recorded.includes(leak), false, `the recorder must not carry ${leak}: ${recorded}`);
  }
  replicationOutcomes._resetForTests();
});

/* ================================================================================================
 * The Machines row — `{ state: 'stalled', since }`, brand_mismatch keeping precedence.
 * ============================================================================================== */

test('the row reads "stalled" through memory-sync, and a held verdict still wins', () => {
  freshRecorder();
  machinesPart.configure({ memorySync: null }); // the production path: the real module singleton
  memorySync._resetMemorySyncStateForTests();

  replicationOutcomes.record({ path: 'native-upload', peer: 'peer-a', domain: 'brain', ok: false, code: 'population_transport_failed', cause: 'refused' });
  replicationOutcomes.configure({ now: () => NOW + DAY + 1 });
  replicationOutcomes.record({ path: 'native-upload', peer: 'peer-a', domain: 'brain', ok: false, code: 'population_transport_failed', cause: 'refused' });

  // The real chain: memory-sync -> the recorder's own alarm, with the same `since` the list publishes.
  assert.deepEqual(memorySync.memorySyncMemberState('peer-a'), { state: 'stalled', since: new Date(NOW).toISOString() });
  assert.deepEqual(machinesPart._memorySyncFor('peer-a'), { state: 'stalled', since: new Date(NOW).toISOString() });
  // A peer this process knows nothing about claims nothing.
  assert.equal(memorySync.memorySyncMemberState('peer-z'), null);
  assert.equal(machinesPart._memorySyncFor('peer-z'), null);

  // A state this process HOLDS keeps its line: the brand refusal is the more specific statement.
  machinesPart.configure({ memorySync: { memorySyncMemberState: (id) => (id === 'peer-a' ? { state: 'brand_mismatch' } : null) } });
  const refused = machinesPart._memorySyncFor('peer-a');
  assert.deepEqual(refused, { state: 'brand_mismatch' });
  assert.deepEqual(Object.keys(refused), ['state'], 'a held verdict keeps exactly `{ state }`');

  // An unreadable module, or one without the accessor, is "nothing known" — never a failed row.
  for (const broken of [{ memorySyncMemberState: () => { throw new Error('unreadable'); } }, {}]) {
    machinesPart.configure({ memorySync: broken });
    assert.equal(machinesPart._memorySyncFor('peer-a'), null);
  }

  // A double that names a stall passes `since` through verbatim, bounded.
  machinesPart.configure({ memorySync: { memorySyncMemberState: () => ({ state: 'stalled', since: new Date(NOW).toISOString() }) } });
  assert.deepEqual(machinesPart._memorySyncFor('peer-a'), { state: 'stalled', since: new Date(NOW).toISOString() });
  machinesPart.configure({ memorySync: null });
  replicationOutcomes._resetForTests();
});

test('the client renders the stalled line, with whole hours when it is handed a clock', () => {
  const since = new Date(NOW).toISOString();
  const row = { instanceId: 'ctm-peer-a-1', displayName: 'peer-a', memorySync: { state: 'stalled', since } };

  assert.equal(shared.MACHINE_SYNC_STALLED_STATE, 'stalled');
  assert.equal(shared.machineMemorySyncStalled(row), true);
  assert.equal(shared.machineMemorySyncPaused(row), false, 'a stall is not the brand pause');
  assert.equal(shared.machineMemorySyncStalledLabel(row, NOW + 26 * HOUR).startsWith('sync stalled'), true);
  assert.equal(shared.machineMemorySyncStalledLabel(row, NOW + 26 * HOUR), 'sync stalled 26 h');
  assert.equal(shared.machineMemorySyncStalledLabel(row, NOW + 41 * HOUR), 'sync stalled 41 h');
  assert.equal(shared.machineMemorySyncStalledLabel(row, NOW + 59 * 60 * 1000), 'sync stalled 0 h');
  // Clock-free by default, and never a negative or invented duration.
  assert.equal(shared.machineMemorySyncStalledLabel(row), 'sync stalled');
  assert.equal(shared.machineMemorySyncStalledLabel(row, NOW - HOUR), 'sync stalled');
  assert.equal(shared.machineMemorySyncStalledLabel({ memorySync: { state: 'stalled' } }, NOW), 'sync stalled');

  const status = shared.machineMemorySyncPausedStatus(row);
  assert.deepEqual(status, { text: 'sync stalled', tone: 'warn', section: '' });
  const html = shared.machineMemorySyncNoteHtml(row, { now: NOW + 26 * HOUR });
  assert.match(html, /data-machine-sync-stalled="true"/);
  assert.match(html, /sync stalled 26 h/);
  assert.doesNotMatch(html, /fetch\(|XMLHttpRequest|onclick|href=|action=/);

  // The two states that already have their own line keep it: a stall never steals their row.
  assert.match(shared.machineMemorySyncNoteHtml({ memorySync: { state: 'brand_mismatch' } }, {}), /data-machine-sync-paused="true"/);
  assert.match(shared.machineMemorySyncNoteHtml({ memorySync: { state: 'excluded_window' } }, {}), /data-machine-conversation-excluded="true"/);

  // Every other row renders NOTHING and is never read as stalled.
  for (const other of [
    { instanceId: 'x', memorySync: { state: 'brand_mismatch' } },
    { instanceId: 'x', memorySync: { state: 'excluded_window' } },
    { instanceId: 'x', memorySync: { state: 'synced' } },
    { instanceId: 'x', memorySync: null },
    { instanceId: 'x' },
    null,
    undefined,
  ]) {
    assert.equal(shared.machineMemorySyncStalled(other), false);
  }
  for (const other of [
    { instanceId: 'x', memorySync: { state: 'synced' } },
    { instanceId: 'x', memorySync: null },
    { instanceId: 'x' },
    null,
    undefined,
  ]) {
    assert.equal(shared.machineMemorySyncNoteHtml(other, {}), '');
  }
  assert.equal(shared.machineMemorySyncStalled({ memorySync: { state: 7 } }), false);
});
