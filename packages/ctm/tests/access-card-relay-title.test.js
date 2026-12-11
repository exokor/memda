'use strict';
// @test-inputs: ../lib/owner-asks.js ../lib/owner-ask-titles.js ../lib/relay-ask-names.js ../lib/hub-bridge-relay-ops.js ../lib/hub-bridge.js ../lib/hub-bridge-pending.js

// The relay access-card wording defect — the CARD and the REFUSAL wording.
//
// THE INCIDENT. A session on `box-alpha` ran `hub_exec`/`hub_machine_state` against `hub-one` and was
// asked for a grant. The card the owner read showed the RAW instance id (`ctm-box-alpha-3456`) and the
// internal pair key label (`box-alpha → hub-one`), and its `on …` named the REQUESTER's machine instead
// of the target — so the owner could not tell which box the command would run on. The refusal, in turn,
// named nothing the inbox showed.
//
// WHAT PINS IT. A relay ask is keyed by the PAIR (`relayKey(actor, target)` =
// `<actorId>-><targetId>`, stored as the pending row's `machineId`), so `machineNameFor(pairKey)`
// resolves nothing and every single-machine reader behind the renderer is useless for it. The card and
// the requester-side refusal must therefore render the SAME sentence, in DISPLAY NAMES only:
//
//     "<who> wants to <verb>[ and read files] on <target>"
//
// with `<target>` the relay TARGET's display name and `<who>` the caller session's title (plus the actor
// machine) when the row carries one, else the ACTOR machine's display name — never a raw instance id and
// never the "A → B" pair label. `lib/relay-ask-names.js` holds the one spelling both builders call.
//
// Hermetic: no server, no port, no socket, no wall clock — every reader and transport is injected (the
// access module is stubbed at its own `decideRelay` seam). The case below needs the name ladder,
// so it configures the label policy with an in-memory `listMachineRows` stub (no db file, no port).

const test = require('node:test');
const assert = require('node:assert/strict');

const ownerAsks = require('../lib/owner-asks');
const { accessAskTitle } = require('../lib/owner-ask-titles');
const { relayNamesFor, relayWho, relayPairParts, RELAY_KEY_SEP } = require('../lib/relay-ask-names');
// The production reader that a relay end resolves
// through, and the policy word it must never replace with a raw id.
const label = require('../lib/machine-owner-label');
const { machineNameFor } = require('../lib/hub-bridge-browser-access');
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');
const { ownerAskShortRef } = require('../lib/owner-ask-ref');
const { createRelayOp } = require('../lib/hub-bridge-relay-ops');
const hubBridge = require('../lib/hub-bridge');
// The refusal's `askExpiresAt` rider is the IDLE window, so this file reads the
// constant the store itself prunes on — never a copy of the old 24 h literal.
const { ASK_IDLE_TTL_MS } = require('../lib/hub-bridge-pending');

const ALPHA_ID = 'ctm-box-alpha-3456';
const ALPHA_NAME = 'box-alpha';
const HUB_ID = 'ctm-hub-one-3456';
const HUB_NAME = 'hub-one';
const PAIR = `${ALPHA_ID}${RELAY_KEY_SEP}${HUB_ID}`;
// A THIRD machine brokering box-alpha -> hub-one. The broker raises the pair ask only when it is NOT the
// caller: a self-brokered (local-origin) relay forwards to the target's own gate instead
// (tests/relay-self-broker-grant.test.js).
const BROKER_ID = 'ctm-hub-two-3456';
const BROKER_NAME = 'hub-two';
const SESSION = 'session-818503';
const PENDING_ID = 'pend-relay-42';
const NOW_MS = 1_700_000_000_000;

/** The reader production wires for the card (lib/api/owner-asks.js `bootOwnerAsks`): the peer ROSTER
 *  first — which holds no row for this machine — then this machine's own published display name. */
function cardNameFor(rows, self) {
  return (machineId) => {
    const id = String(machineId == null ? '' : machineId);
    const row = rows.find((candidate) => String(candidate.instanceId) === id);
    if (row) return String(row.displayName || '');
    return id === self.instanceId ? self.displayName : '';
  };
}

/** The relay op's injected deps for a BROKERED relay: this machine (hub-two) relays box-alpha's call to
 *  hub-one, both PEER rows, and the decision is stubbed so nothing is written, forwarded or dialled. */
function relayDeps(onDecision) {
  return {
    machineRows: () => [
      { instanceId: ALPHA_ID, displayName: ALPHA_NAME, enabled: true },
      { instanceId: HUB_ID, displayName: HUB_NAME, enabled: true },
    ],
    selfInstanceId: () => BROKER_ID,
    selfDisplayName: () => BROKER_NAME,
    now: () => NOW_MS,
    forward: async () => { throw new Error('the refusal must never forward'); },
    runLocalOp: async () => { throw new Error('the refusal must never run locally'); },
    access: {
      decideRelay: (request) => {
        if (onDecision) onDecision(request);
        return { allow: false, code: 'hub_grant_required', pendingId: PENDING_ID, tier: request.tier };
      },
    },
  };
}

/** The pending row a relay ask raises: keyed by the PAIR, exactly as lib/hub-bridge-access.js writes it. */
function relayRow(overrides = {}) {
  return {
    id: PENDING_ID,
    machineId: PAIR,
    machineName: `${ALPHA_NAME} → ${HUB_NAME}`,
    callerSessionId: SESSION,
    tier: 'exec',
    op: 'relay.exec',
    summary: 'relay.exec uname -a',
    at: 5,
    ...overrides,
  };
}

function cardFor(row, rows = [{ instanceId: HUB_ID, displayName: HUB_NAME, enabled: true }]) {
  return ownerAsks.accessAsks({
    machine: ALPHA_ID,
    machineName: ALPHA_NAME,
    machineNameFor: cardNameFor(rows, { instanceId: ALPHA_ID, displayName: ALPHA_NAME }),
    listPending: () => [row],
  })[0];
}

test('a relay end whose row has no name is named by its id host, never the raw id', () => {
  const PEER_ID = 'ctm-box-b-3456';
  const PEER_NAME = 'box-b';
  const PAIR_WITH_PEER = `${PEER_ID}${RELAY_KEY_SEP}${HUB_ID}`;
  // A registry row that carries NO display name at all: the name ladder yields the host parsed from the
  // id, and the production reader (`machineNameFor`) resolves both relay ends through it.
  label.configure({ db: { listMachineRows: () => [{ instanceId: PEER_ID }, { instanceId: HUB_ID }] } });
  try {
    const relay = relayNamesFor(PAIR_WITH_PEER, (id) => machineNameFor(id));
    assert.deepEqual(relay, { actorId: PEER_ID, targetId: HUB_ID, actorName: PEER_NAME, targetName: HUB_NAME });
    const title = accessAskTitle({ tier: 'exec', machineName: relay.targetName, relay });
    assert.equal(title, `${PEER_NAME} wants to run commands on ${HUB_NAME}`);
    assert.equal(looksLikeMachineId(title), false, 'the ask title never carries an id');
    assert.equal(title.includes(PEER_ID) || title.includes(HUB_ID), false, 'no raw instance id in the owner text');
  } finally {
    label.configure({});
  }
});

test('a relay card names the requester and the TARGET, never the pair key or an instance id', () => {
  const card = cardFor(relayRow());

  assert.equal(card.title, `${ALPHA_NAME} wants to run commands on ${HUB_NAME}`);
  assert.ok(card.title.endsWith(`on ${HUB_NAME}`), `the target is last: ${card.title}`);
  assert.ok(card.title.includes(ALPHA_NAME), 'the requester is named');
  for (const forbidden of [ALPHA_ID, HUB_ID, RELAY_KEY_SEP, '→']) {
    assert.ok(!card.title.includes(forbidden), `the title never carries ${forbidden}: ${card.title}`);
    assert.ok(!String(card.detail).includes(forbidden), `the detail stays a command, not a key: ${card.detail}`);
  }

  // The REQUESTER-side twin (lib/owner-ask-titles.js) renders the ONE string: drift in either spelling
  // fails here — the incident was an agent naming an ask the owner's inbox never printed.
  assert.equal(
    accessAskTitle({
      tier: 'exec',
      machineName: HUB_NAME,
      relay: { actorName: ALPHA_NAME, targetName: HUB_NAME },
    }),
    card.title,
    'the requester-side title is byte-for-byte the card title',
  );
  // The same two names through the leaf the two builders share.
  assert.equal(
    relayWho('', ALPHA_NAME),
    ALPHA_NAME,
    'no session title: the actor machine names the requester',
  );
});

test('the caller session title, when the row carries one, names the requester AND its machine', () => {
  const card = cardFor(relayRow({ callerSessionTitle: 'fix the build' }));

  assert.equal(card.title, `fix the build on ${ALPHA_NAME} wants to run commands on ${HUB_NAME}`);
  assert.equal(
    accessAskTitle({
      callerSessionTitle: 'fix the build',
      tier: 'exec',
      machineName: HUB_NAME,
      relay: { actorName: ALPHA_NAME, targetName: HUB_NAME },
    }),
    card.title,
    'both builders agree with a session title too',
  );
});

test('a merged relay card keeps the target and says both tiers', () => {
  const rows = [
    relayRow({ id: 'pend-read-7', tier: 'read', op: 'relay.fs.read', summary: 'relay.fs.read /etc/hosts', at: 4 }),
    relayRow(),
  ];
  const cards = ownerAsks.accessAsks({
    machine: ALPHA_ID,
    machineName: ALPHA_NAME,
    machineNameFor: cardNameFor([{ instanceId: HUB_ID, displayName: HUB_NAME, enabled: true }], { instanceId: ALPHA_ID, displayName: ALPHA_NAME }),
    listPending: () => rows,
  });
  assert.equal(cards.length, 1, 'one card per session per pair');
  assert.equal(cards[0].id, `access:${PENDING_ID}`, 'the exec half is the surviving card');
  assert.equal(cards[0].ref.readPendingId, 'pend-read-7', 'and it names the read half it absorbed');
  assert.equal(cards[0].title, `${ALPHA_NAME} wants to run commands and read files on ${HUB_NAME}`);
  assert.equal(
    accessAskTitle({
      tier: 'exec',
      machineName: HUB_NAME,
      mergedRead: true,
      relay: { actorName: ALPHA_NAME, targetName: HUB_NAME },
    }),
    cards[0].title,
    'the merged relay title agrees with the card',
  );
});

test('a non-relay row renders exactly as it always did (no relay names, no drift)', () => {
  const plain = cardFor(relayRow({ id: 'p-plain', machineId: HUB_ID, machineName: 'hub-one' }));
  assert.equal(plain.title, `${HUB_NAME} wants to run commands on ${ALPHA_NAME}`);
  assert.equal(
    accessAskTitle({ tier: 'exec', callerMachineName: HUB_NAME, machineName: ALPHA_NAME }),
    plain.title,
    'a single-machine row is the legacy string, byte for byte',
  );
  // The leaf itself answers null for anything that is not a pair: it never guesses a relay.
  assert.equal(relayNamesFor(HUB_ID, () => 'never called'), null);
  assert.equal(relayNamesFor('->x', () => 'never called'), null);
  assert.equal(relayNamesFor('x->', () => 'never called'), null);
  assert.equal(relayNamesFor('', () => 'never called'), null);
  assert.deepEqual(relayPairParts(PAIR), { actorId: ALPHA_ID, targetId: HUB_ID });
});

test('the relay refusal names the requester and the TARGET, and carries the card\'s own cue', async () => {
  let decision = null;
  const op = createRelayOp('exec', 'exec', relayDeps((request) => { decision = request; }));
  const ctx = { machineInstanceId: ALPHA_ID, callerSessionId: SESSION };

  await assert.rejects(
    () => op.run({ target: HUB_NAME, args: { command: 'uname -a' } }, ctx),
    (error) => {
      const ref = ownerAskShortRef(`access:${PENDING_ID}`);
      assert.equal(error.code, 'hub_grant_required');
      assert.equal(error.tier, 'exec');
      assert.equal(error.pendingId, PENDING_ID);
      // The same riders apply on the relay lane too (lib/hub-bridge.js `_gateRefusal` carries the same three).
      assert.equal(error.shortRef, ref, 'the same 8-hex cue the card carries');
      assert.equal(error.askExpiresAt, NOW_MS + ASK_IDLE_TTL_MS, 'the ask\'s own expiry: the IDLE window, 30 min past its last activity');
      assert.equal(error.askTitle, `${ALPHA_NAME} wants to run commands on ${HUB_NAME}`, 'the card title, verbatim');

      // The sentence: the card's `"<title>" (#<ref>)`, and the status read that answers where it stands.
      assert.ok(error.message.includes(`"${error.askTitle}" (#${ref})`), error.message);
      assert.ok(
        error.message.includes(`memda_owner_ask_status {"ref":"${ref}","machine":"${BROKER_NAME}"}`),
        `the ask is HELD on the broker (the pair decision runs there): ${error.message}`,
      );
      assert.ok(error.message.includes('pass wait_s'), 'the wait knob is named');
      for (const forbidden of [ALPHA_ID, HUB_ID, BROKER_ID, RELAY_KEY_SEP, '→']) {
        assert.ok(!error.message.includes(forbidden), `the refusal never carries ${forbidden}: ${error.message}`);
      }
      return true;
    },
  );

  // The refusal title is the CARD title — the two are built from one spelling, not two.
  assert.equal(
    accessAskTitle({
      tier: 'exec',
      machineName: HUB_NAME,
      relay: { actorName: ALPHA_NAME, targetName: HUB_NAME },
    }),
    `${ALPHA_NAME} wants to run commands on ${HUB_NAME}`,
  );
  // The pair decision gets display names; only the pair key carries the ids.
  assert.equal(decision.actorName, ALPHA_NAME, 'the caller is named by its display name');
  assert.equal(decision.actorId, ALPHA_ID, 'and only the pair key carries the id');
  assert.equal(decision.targetName, HUB_NAME, 'the target is the PEER display name');
});

test('the riders survive the hub bridge frame (runLocalOp copies shortRef/askTitle/askExpiresAt)', async () => {
  hubBridge._resetForTests();
  try {
    hubBridge.registerOp('relay.exec', {
      ...createRelayOp('exec', 'exec', relayDeps()),
    });
    const verdict = await hubBridge.runLocalOp('relay.exec', { target: HUB_NAME, args: { command: 'uname -a' } }, {
      machineInstanceId: ALPHA_ID,
      callerSessionId: SESSION,
    });
    assert.equal(verdict.ok, false);
    const ref = ownerAskShortRef(`access:${PENDING_ID}`);
    assert.equal(verdict.error.code, 'hub_grant_required');
    assert.equal(verdict.error.tier, 'exec');
    assert.equal(verdict.error.pendingId, PENDING_ID);
    assert.equal(verdict.error.shortRef, ref, 'the agent can match the card the owner sees');
    assert.equal(verdict.error.askTitle, `${ALPHA_NAME} wants to run commands on ${HUB_NAME}`);
    assert.equal(verdict.error.askExpiresAt, NOW_MS + ASK_IDLE_TTL_MS, 'the rider the frame copied is the IDLE window');
  } finally {
    hubBridge._resetForTests();
  }
});
