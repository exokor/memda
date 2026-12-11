'use strict';

// @test-inputs: ../public/js/core/owner-asks-cards.js ../lib/owner-asks.js ../lib/relay-ask-names.js ../public/js/core/owner-asks-inbox.js

// EVERY ask kind's
// card carries a Dismiss. Today the control exists for the kinds the dismiss module happens to know; a
// kind the renderer learns later must not be able to ship without one.
//
// The invariant is a LOOP over the producer's own kind list (`OWNER_ASK_KINDS`, lib/owner-asks.js — the
// one place the producer's kind names are spelled; `public/js/core/owner-asks-cards.js` renders them generically
// and exports no kind table), so a new kind added to that list is covered here the moment it exists, and a
// kind whose card lost its Dismiss fails. The producer's list is the authoritative source of the kind
// names: the renderer is kind-agnostic and exports no table, so the loop takes its kinds from there
// rather than a second, hand-kept copy.
//
// The Dismiss is deliberately NOT a new `owner-ask-*` class: it reuses `owner-ask-action`, which is the
// only reason the phone's class-coverage guard (tests/phone-owner-ask-cards.test.js) does not need a new
// rule. That is asserted here too, so a future rewrite to a bespoke class is caught by this file rather
// than by a phone stylesheet test.
//
// Tier: unit. Pure string renders — no DOM, no port, no process, no db.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const cards = require('../public/js/core/owner-asks-cards.js');
const inbox = require('../public/js/core/owner-asks-inbox.js');
const ownerAsks = require('../lib/owner-asks.js');
const { RELAY_KEY_SEP } = require('../lib/relay-ask-names.js');

const BOX = 'instance-box-0002';
const SESSION = '11111111-2222-3333-4444-555555555555';
const FINGERPRINT = 'f74c45ac';
const NOW = 1_700_000_000_000;

/** One ask per kind, with the actions that kind's producer actually sends. */
const KIND_FIXTURES = {
  approval: { actions: ['allow', 'deny', 'open'], ref: { approvalId: 'a1' } },
  grant: { actions: ['open'], ref: {} },
  question: { actions: ['reply', 'open'], ref: {} },
  access: { actions: ['allow', 'deny', 'open'], ref: { pendingId: 'p1', callerSessionId: SESSION } },
  choice: {
    actions: ['choose', 'open'],
    choice: { fingerprint: FINGERPRINT, options: [{ value: '1', label: 'One' }, { value: '2', label: 'Two' }] },
    ref: {},
  },
  // The `permission`
  // producer's item shape — Id/Dismiss carry the row id and the identity fingerprint; the row itself is
  // on the item, not in the session-scoped fields (sessionId/sessionLabel are '').
  permission: {
    actions: ['open', 'check', 'dismiss'],
    sessionId: '',
    sessionLabel: '',
    ref: {
      rowId: 'fda', status: 'denied', identityKind: 'bundle', identityPath: '/x/Memda.app',
      clientId: 'com.memda.app', fingerprint: FINGERPRINT, paneUrls: [],
    },
  },
  // The reverse-join card — a box asking to
  // join the pool, with Approve/Deny and the 6-digit compare code. Dismiss is the shared one.
  machine_join: {
    actions: ['allow', 'deny'],
    sessionId: '',
    sessionLabel: '',
    ref: { requestId: 'mpair_1', name: 'box-alpha', keyFingerprint: FINGERPRINT, compare: '123456' },
  },
  // The relay-traffic card (a rise or a pre-cap pace step) — no session, Open/Dismiss, and a
  // ref naming the rule/rate/peers the card renders. Dismiss is the shared one.
  traffic: {
    actions: ['open', 'dismiss'],
    sessionId: '',
    sessionLabel: '',
    ref: { rule: 'absolute', bytesPerHour: 6.5 * 2 ** 30, threshold: 2 ** 30, top: [{ feature: 'box-replica', peerId: 'ctm-peer-a', bytes: 6.5 * 2 ** 30 }], usedPct: null, resetAt: null },
  },
};

function ask(kind, overrides) {
  return Object.assign({
    id: kind + ':ask-1',
    kind: kind,
    machine: BOX,
    machineName: 'box-beta',
    sessionId: kind === 'access' ? '' : SESSION,
    sessionLabel: 'lane 1',
    title: 'T',
    detail: 'd',
    createdAt: NOW,
    ref: {},
  }, KIND_FIXTURES[kind] || {}, overrides || {});
}

function mergedOf(asks, machineExtra) {
  return {
    at: NOW,
    machines: [Object.assign({ machine: BOX, machineName: 'box-beta', reach: 'live' }, machineExtra || {})],
    asks: asks,
  };
}

/** The `.owner-ask-item` block for one id, as its own string (the unit the invariant is asserted on). */
function itemHtml(html, id) {
  const parts = html.split('<div class="owner-ask-item"').slice(1).map((part) => '<div class="owner-ask-item"' + part);
  const found = parts.find((part) => part.includes('data-owner-ask-item="' + BOX + '/' + id + '"'));
  assert.ok(found, 'no .owner-ask-item rendered for ' + id);
  return found;
}

// -------------------------------------------------------------------------------------------
// The fixture table and the producer's list agree (a new kind cannot slip by unnoticed)
// -------------------------------------------------------------------------------------------

test('every producer kind has a fixture, and every fixture a producer kind', () => {
  assert.deepEqual(ownerAsks.OWNER_ASK_KINDS.slice().sort(), Object.keys(KIND_FIXTURES).sort(),
    'a new OWNER_ASK_KINDS entry must gain a fixture here (and therefore the Dismiss assertion below)');
});

// -------------------------------------------------------------------------------------------
// The panel renderer: one Dismiss per card, for every kind
// -------------------------------------------------------------------------------------------

test('every kind\'s card carries exactly one Dismiss, with machine/id/fingerprint', () => {
  for (const kind of ownerAsks.OWNER_ASK_KINDS) {
    const card = ask(kind);
    const html = inbox.renderOwnerAskInbox(mergedOf([card]), { now: NOW, sessionOnPage: () => true });
    const item = itemHtml(html, card.id);
    const dismisses = item.match(/data-owner-ask-hide="1"/g) || [];
    assert.equal(dismisses.length, 1, kind + ': exactly one Dismiss');
    assert.match(item, new RegExp('data-owner-ask-hide="1"[^>]*data-owner-ask-machine="instance-box-0002"[^>]*data-owner-ask-id="' + kind + ':ask-1"'),
      kind + ': the Dismiss names the ask it hides');
    // The fingerprint is what makes a RE-ASK of the same id show again.
    assert.match(item, /data-owner-ask-hide="1"[^>]*data-owner-ask-fingerprint="[^"]*"/, kind + ': the Dismiss carries a fingerprint');
    assert.match(item, />Dismiss<\/button>/, kind + ': its label is Dismiss');
  }
});

test('the Dismiss reuses owner-ask-action — no new phone class, and never aria-disabled', () => {
  for (const kind of ownerAsks.OWNER_ASK_KINDS) {
    const card = ask(kind);
    const html = inbox.renderOwnerAskInbox(mergedOf([card]), { now: NOW, sessionOnPage: () => true });
    const item = itemHtml(html, card.id);
    const button = (item.match(/<button[^>]*data-owner-ask-hide="1"[^>]*>/) || [])[0];
    assert.ok(button, kind + ': the Dismiss button tag');
    assert.match(button, /class="owner-ask-action"/, kind + ': the shared class (the phone guard needs no new rule)');
    // The hide is per-browser and needs no owner proof, so the gate never dims it.
    assert.doesNotMatch(button, /aria-disabled/, kind + ': Dismiss is never aria-disabled');
    assert.doesNotMatch(button, /(?:^|[\s"'])disabled(?:[\s=>]|$)/, kind + ': and never bare `disabled`');
  }
});

// -------------------------------------------------------------------------------------------
// The raw per-kind renderer (the phone reuses `ownerAskItemHtml` directly)
// -------------------------------------------------------------------------------------------

test('ownerAskItemHtml carries the Dismiss for every kind, live and off-live', () => {
  for (const kind of ownerAsks.OWNER_ASK_KINDS) {
    for (const reach of ['live', 'link_down', 'offline']) {
      const html = cards.ownerAskItemHtml(ask(kind), reach, (value) => String(value), { now: NOW, machineName: 'box-beta' });
      assert.match(html, /data-owner-ask-hide="1"/, kind + '/' + reach + ': the card still offers Dismiss');
      assert.match(html, />Dismiss<\/button>/, kind + '/' + reach + ': labelled Dismiss');
    }
  }
});

// -------------------------------------------------------------------------------------------
// The shapes a card can take outside the plain path
// -------------------------------------------------------------------------------------------

test('the Dismiss survives the queued, derived, external, non-dismissible and grouped shapes', () => {
  const shapes = [
    ['queued', ask('access'), { queued: [{ id: 'access:ask-1', decision: 'allow', ttlSec: 600, expiresAt: NOW + 600000 }] }, {}],
    ['derived', ask('question', { derived: true }), {}, {}],
    ['external', ask('approval', { external: true }), {}, {}],
    ['non-dismissible', ask('grant', { dismissible: false }), {}, {}],
    ['grouped', ask('approval', { groupIds: ['approval:a', 'approval:b'], id: 'approval:a' }), {}, {}],
    ['offline', ask('access'), {}, { reach: 'offline' }],
  ];
  for (const [name, card, itemOpts, machineExtra] of shapes) {
    const html = inbox.renderOwnerAskInbox(mergedOf([card], machineExtra), Object.assign({ now: NOW, sessionOnPage: () => true }, itemOpts));
    assert.match(html, /data-owner-ask-hide="1"/, name + ': the Dismiss is present');
    assert.match(itemHtml(html, card.id), />Dismiss<\/button>/, name + ': labelled Dismiss');
  }
  // A non-dismissible card says so (its tooltip) but still hides locally.
  const nonDismissible = inbox.renderOwnerAskInbox(mergedOf([ask('grant', { dismissible: false })]), { now: NOW });
  assert.match(nonDismissible, /data-owner-ask-dismissible="0"/, 'the row marks itself non-dismissible');
  assert.match(nonDismissible, /title="Hides the card on this browser — the ask stays open on the machine that owns it\."/, 'and its tooltip says the ask stays open');
  // A derived/external item carries the flag the click reads to skip the POST.
  assert.match(inbox.renderOwnerAskInbox(mergedOf([ask('question', { derived: true })]), { now: NOW }), /data-owner-ask-derived="1"/);
  assert.match(inbox.renderOwnerAskInbox(mergedOf([ask('approval', { external: true })]), { now: NOW }), /data-owner-ask-external="1"/);
});

// -------------------------------------------------------------------------------------------
// The retired-target card keeps its Dismiss too
// -------------------------------------------------------------------------------------------

test('a retired-target access card offers Deny and Dismiss, no Allow, and the line', () => {
  const card = ask('access', { targetRetired: true });
  const html = inbox.renderOwnerAskInbox(mergedOf([card]), { now: NOW, sessionOnPage: () => true });
  const item = itemHtml(html, card.id);
  assert.match(item, /data-owner-ask-decision="deny"/, 'Deny is offered');
  assert.doesNotMatch(item, /data-owner-ask-decision="allow"/, 'Allow is not');
  assert.match(item, /data-owner-ask-hide="1"/, 'and Dismiss is');
  assert.match(item, /data-owner-ask-retired="1"/, 'the card carries the retired line');
  assert.ok(item.includes(cards.ACCESS_TARGET_RETIRED_TEXT), 'and its sentence is the literal text, verbatim');
});

// -------------------------------------------------------------------------------------------
// The PRODUCER marks a RETIRED target and nothing else
// -------------------------------------------------------------------------------------------
//
// `accessAsks` reads the optional `hasMachineRow(id)` reader and, when it answers `false` for the ONE
// machine this ask is about, adds `targetRetired: true` to the item. Everything else about a live target's
// item is byte for byte what it was: the key is ABSENT, not `false`. The failure paths (a reader
// that throws, a non-boolean answer, a blank id) all read "present".

const HUB_ID = 'ctm-hub-one-3456';
const HUB_NAME = 'hub-one';

/** The renderer's own id -> display-name reader, for the relay shapes below. */
function nameReader() {
  return (machineId) => (machineId === HUB_ID ? HUB_NAME : machineId === BOX ? 'box-beta' : '');
}

/** A pending access row, as lib/hub-bridge-access.js writes it. */
function pendingRow(overrides) {
  return Object.assign({
    id: 'p1', machineId: BOX, machineName: 'box-beta', callerSessionId: SESSION,
    tier: 'exec', op: 'ls', summary: 'ls', at: NOW,
  }, overrides || {});
}

/** One row through the REAL producer; `opts` carries the reader under test. */
function accessAsksWith(row, opts) {
  return ownerAsks.accessAsks(Object.assign({
    machine: BOX, machineName: 'box-beta', machineNameFor: nameReader(), listPending: () => [row],
  }, opts || {}));
}

test('a row whose target machine has no registry row is marked targetRetired', () => {
  const row = pendingRow({ machineId: BOX });
  assert.equal('targetRetired' in accessAsksWith(row, {})[0], false, 'no reader: never retired');
  assert.equal('targetRetired' in accessAsksWith(row, { hasMachineRow: () => true })[0], false, 'present: nothing added');
  const retired = accessAsksWith(row, { hasMachineRow: () => false })[0];
  assert.equal(retired.targetRetired, true, 'gone: the one flag');

  const asked = [];
  accessAsksWith(row, { hasMachineRow: (id) => { asked.push(id); return true; } });
  assert.deepEqual(asked, [BOX], 'asked about the machine the grant would be written for');
});

test('a relay row is retired when its TARGET left, not when its actor did', () => {
  const row = pendingRow({ machineId: BOX + RELAY_KEY_SEP + HUB_ID });
  const asked = [];
  const targetGone = accessAsksWith(row, { hasMachineRow: (id) => { asked.push(id); return id !== HUB_ID; } });
  assert.equal(targetGone[0].targetRetired, true, 'the relay target left');
  assert.deepEqual(asked, [HUB_ID], 'read is the relay TARGET — never the actor or the pair key');

  const actorGone = accessAsksWith(row, { hasMachineRow: (id) => id !== BOX });
  assert.equal('targetRetired' in actorGone[0], false, 'the actor leaving does not retire the target');
});

test('a live target\'s card is byte-for-byte what it was without the reader', () => {
  const without = accessAsksWith(pendingRow({ machineId: BOX }), {})[0];
  const withLive = accessAsksWith(pendingRow({ machineId: BOX }), { hasMachineRow: () => true })[0];
  assert.equal('targetRetired' in withLive, false, 'the key is absent, not false');
  assert.equal(JSON.stringify(withLive), JSON.stringify(without), 'and the whole item is identical');
});

test('unwired, throwing, non-boolean, blank and browser readers NEVER retire a live ask', () => {
  const row = pendingRow({ machineId: BOX });
  const shapes = [
    ['unwired (undefined)', undefined],
    ['null', null],
    ['non-function (true)', true],
    ['throwing', () => { throw new Error('registry down'); }],
    ['undefined answer', () => undefined],
    ['null answer', () => null],
    ['truthy string', () => 'yes'],
    ['falsy 0 (not === false)', () => 0],
    ['NaN', () => NaN],
  ];
  for (const [name, reader] of shapes) {
    assert.equal('targetRetired' in accessAsksWith(row, { hasMachineRow: reader })[0], false, name + ': never retires');
  }
  // No machine to look up at all: a blank id is never retired, even by a reader that says every id is gone.
  assert.equal('targetRetired' in accessAsksWith(pendingRow({ machineId: '' }), { hasMachineRow: () => false })[0], false);
  // The chrome DOOR (a browser ask) names no target machine: the gate never dims it as retired.
  const browser = accessAsksWith(pendingRow({ kind: 'browser', machineId: '', tier: 'browser' }), { hasMachineRow: () => false })[0];
  assert.equal('targetRetired' in browser, false, 'a browser-door ask is never target-retired');
});
