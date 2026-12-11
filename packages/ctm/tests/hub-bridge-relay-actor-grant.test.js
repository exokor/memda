'use strict';

// =============================================================================================
// A grant the owner holds for the ACTOR (A) covers every pair it brokers (A->B).
//
// The relay lane decides a pair (lib/hub-bridge-access.js `decideRelay`). Until this change it only ever
// consulted the grant predicate under the PAIR key (`relayKey(actor, target)`), so a member-level
// grant the owner already holds for A — a machine-scope row (`callerSessionId '*'`) or a TTL row —
// never covered `A->B` and the owner kept getting a pair card ("A wants to run commands on B").
// `decideRelay` now asks the SAME predicate (`_ttlGrants.tierLive`) for the ACTOR, so a machine the
// owner granted raises no card for the requests it relays.
//
// Keyed on the ACTOR only, so a grant for A never covers X->A or B->A, and a grant for the TARGET
// never covers A->B. The required 6 tests and 3 probes below pin all of it.
//
// Hermetic: a temp data dir, an injected clock/uuid/broadcast, nothing opens a server or a port.
// Machine ids are made up (ctm-a-3456 / ctm-b-3456) — never a real pool machine.
// =============================================================================================

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const access = require('../lib/hub-bridge-access');

const RELAY_ACTOR = 'ctm-a-3456';
const RELAY_TARGET = 'ctm-b-3456';
const RELAY_PAIR = 'ctm-a-3456->ctm-b-3456';
const CALLER = 'caller-session-1';

let tmpRoot = '';
let clock = 1_000_000;
let uuidSeq = 0;
let broadcasts = [];

/** The access module's injected seams, as the sibling hub-bridge test files install them. */
function makeDeps(overrides = {}) {
  return {
    dataDir: tmpRoot,
    now: () => clock,
    randomUUID: () => `pending-${++uuidSeq}`,
    broadcast: (frame) => broadcasts.push(frame),
    ...overrides,
  };
}

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-relay-actor-grant-'));
  broadcasts = [];
  access.configure(makeDeps());
});

test.beforeEach(() => {
  clock = 1_000_000;
  uuidSeq = 0;
  broadcasts = [];
  // Each test starts from a policy-free, audit-free data dir (the two files are the only durable state).
  fs.rmSync(path.join(tmpRoot, access.TRUST_FILE), { force: true });
  fs.rmSync(path.join(tmpRoot, access.AUDIT_FILE), { force: true });
  access._resetForTests();
  access.configure(makeDeps());
});

test.after(() => {
  access._resetForTests();
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** The `ask` pair baseline every test starts from: neither member granted, no pair entry. */
async function askPair() {
  await access.writeTrust({ default: 'ask', machines: { [RELAY_ACTOR]: 'ask', [RELAY_TARGET]: 'ask' } });
}

/** One `decideRelay` call for the pair, at tier exec. */
function relayDecision() {
  return access.decideRelay({
    actorId: RELAY_ACTOR,
    actorName: 'ctm-a-3456',
    targetId: RELAY_TARGET,
    targetName: 'ctm-b-3456',
    callerSessionId: CALLER,
    tier: 'exec',
    op: 'relay.exec',
    args: { command: 'hostname' },
  });
}

/** The same pair at tier READ — the tier a TTL read grant is probed against. */
function relayDecisionRead() {
  return access.decideRelay({
    actorId: RELAY_ACTOR,
    actorName: 'ctm-a-3456',
    targetId: RELAY_TARGET,
    targetName: 'ctm-b-3456',
    callerSessionId: CALLER,
    tier: 'read',
    op: 'relay.fs.read',
    args: { path: '/etc/hosts' },
  });
}

test('a DURABLE grant for the actor (A) covers its relay A->B — no pair ask is created', async () => {
  await askPair();
  await access.grantGrants({ machineId: RELAY_ACTOR, callerSessionId: access.ALL_SESSIONS, tier: 'exec', always: true });

  const decision = relayDecision();
  assert.deepEqual(decision, { allow: true, via: 'grant' }, 'the actor grant answers the relay');
  assert.deepEqual(access.listPending(), [], 'no pair card was raised for an already-granted machine');
});

test('an in-memory TTL grant for the actor (A) covers its relay A->B at its own tier', async () => {
  await askPair();
  await access.grantGrants({ machineId: RELAY_ACTOR, callerSessionId: access.ALL_SESSIONS, tier: 'read', ttlSec: 3600 });

  const decision = relayDecisionRead();
  assert.deepEqual(decision, { allow: true, via: 'grant' });
  assert.deepEqual(access.listPending(), []);
});

test('a grant for the TARGET (B) does NOT cover A->B — the pair still asks', async () => {
  await askPair();
  await access.grantGrants({ machineId: RELAY_TARGET, callerSessionId: access.ALL_SESSIONS, tier: 'exec', always: true });

  const decision = relayDecision();
  assert.equal(decision.allow, false, 'a grant on B is not a grant on A');
  assert.equal(decision.code, 'hub_grant_required');
  assert.ok(decision.pendingId, 'the pair ask names its row');
  const pending = access.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].machineId, RELAY_PAIR, 'the ask stays keyed by the pair');
});

test('a grant for A does NOT cover X->A or B->A — the actor is the only key', async () => {
  const OTHER_ACTOR = 'ctm-x-3456';
  await access.writeTrust({
    default: 'ask',
    machines: { [RELAY_ACTOR]: 'ask', [RELAY_TARGET]: 'ask', [OTHER_ACTOR]: 'ask' },
  });
  await access.grantGrants({ machineId: RELAY_ACTOR, callerSessionId: access.ALL_SESSIONS, tier: 'exec', always: true });

  for (const [actorId, targetId] of [[OTHER_ACTOR, RELAY_ACTOR], [RELAY_TARGET, RELAY_ACTOR]]) {
    const decision = access.decideRelay({
      actorId, actorName: 'actor', targetId, targetName: 'target',
      callerSessionId: CALLER, tier: 'exec', op: 'relay.exec', args: { command: 'hostname' },
    });
    assert.equal(decision.allow, false, `${actorId}->${targetId} is not covered by a grant on A`);
    assert.equal(decision.code, 'hub_grant_required', `${actorId}->${targetId} still asks`);
  }
  assert.equal(access.listPending().length, 2, 'each uncovered pair keeps its own ask');
});

test('a READ grant for A does NOT cover an EXEC relay (covers() semantics preserved)', async () => {
  await askPair();
  await access.grantGrants({ machineId: RELAY_ACTOR, callerSessionId: access.ALL_SESSIONS, tier: 'read', always: true });

  const decision = relayDecision(); // exec
  assert.equal(decision.allow, false, 'read does not imply exec');
  assert.equal(decision.code, 'hub_grant_required');
});

test('actor trust `never` still refuses even with a grant for A', async () => {
  await access.grantGrants({ machineId: RELAY_ACTOR, callerSessionId: access.ALL_SESSIONS, tier: 'exec', always: true });
  await access.writeTrust({ default: 'ask', machines: { [RELAY_ACTOR]: 'never' } });

  assert.deepEqual(relayDecision(), { allow: false, code: 'hub_bridge_denied' });
  assert.deepEqual(access.listPending(), [], 'a never refused before any grant read');
});

// --- probes: unlisted shapes the actor-scoped lookup must not open a hole for -----------------

test('probe: an empty caller session is refused, never answered by the actor grant', async () => {
  await askPair();
  await access.grantGrants({ machineId: RELAY_ACTOR, callerSessionId: access.ALL_SESSIONS, tier: 'exec', always: true });

  const decision = access.decideRelay({
    actorId: RELAY_ACTOR, actorName: 'ctm-a-3456', targetId: RELAY_TARGET, targetName: 'ctm-b-3456',
    callerSessionId: '', tier: 'exec', op: 'relay.exec', args: { command: 'hostname' },
  });
  assert.deepEqual(decision, { allow: false, code: 'hub_bridge_denied' }, 'a box claiming no session is refused');
  assert.deepEqual(access.listPending(), [], 'and no pending row is written for it');
});

test('probe: a caller claiming `*` is refused, never answered by the actor grant', async () => {
  await askPair();
  await access.grantGrants({ machineId: RELAY_ACTOR, callerSessionId: access.ALL_SESSIONS, tier: 'exec', always: true });

  const decision = access.decideRelay({
    actorId: RELAY_ACTOR, actorName: 'ctm-a-3456', targetId: RELAY_TARGET, targetName: 'ctm-b-3456',
    callerSessionId: access.ALL_SESSIONS, tier: 'exec', op: 'relay.exec', args: { command: 'hostname' },
  });
  assert.deepEqual(decision, { allow: false, code: 'hub_bridge_denied' }, "'*' is the machine-scope sentinel, never a caller");
  assert.deepEqual(access.listPending(), []);
});

test('probe: a SESSION-scoped grant for another session of A does not cover this caller\'s relay', async () => {
  await askPair();
  await access.grantGrants({ machineId: RELAY_ACTOR, callerSessionId: 'some-other-session', tier: 'exec', always: true });

  const decision = relayDecision();
  assert.equal(decision.allow, false, 'the grant belongs to a different session');
  assert.equal(decision.code, 'hub_grant_required');
});
