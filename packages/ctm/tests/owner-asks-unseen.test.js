'use strict';
// @test-inputs: ../public/js/core/owner-asks-outcome.js ../public/js/core/owner-asks-inbox.js ../public/m/owner-asks.js

// The two
// client surfaces the alarm and the honest push count light up —
//
//   * the UNSEEN MARKER, "Not seen on any screen since HH:MM", on every card whose ask carries
//     `unseenSince` (the owning machine's sweep stamped it); and
//   * the PHONE-ALERTS-OFF notice, "Phone alerts are off on <machine>", shown when a machine row's own
//     frame said `push.subscriptions === 0` AND an ask for that machine is still pending.
//
// BOTH lines are gone from the CARDS.
// The pure helpers and the alarm path are untouched — the owning machine's sweep still stamps
// `unseenSince` and still alarms once (lib/api/owner-asks.js, its own suite) — but the inbox no longer
// draws the marker (it renders while a screen is showing the ask, so it is false the moment it is read)
// nor the phone-alerts-off notice (not about any ask, and it offers no fix on this screen). This file
// now asserts the ABSENCE on both renderers and keeps the helper-level conditions as the record of what
// the server still computes.
//
// Tier: unit. Three pure renderers and a recording double — no port, no process, no browser. Kept out of
// tests/owner-asks-inbox.test.js because that file sits at its own 1500-line cap.

const test = require('node:test');
const assert = require('node:assert/strict');

const outcome = require('../public/js/core/owner-asks-outcome.js');
const inbox = require('../public/js/core/owner-asks-inbox.js');
const phone = require('../public/m/owner-asks.js');

const BOX = 'box-a1';
const HUB = 'hub-z9';
// A fixed wall-clock string in a fixed local zone would still be zone-dependent, so the assertions below
// derive HH:MM from the same instant the helper formats — never a hard-coded wall-clock string.
const ALARM_AT = 1_766_000_000_000;

function ask(overrides = {}) {
  return Object.assign({
    id: 'grant:0a1b2c3d', kind: 'grant', machine: BOX, machineName: 'box-a1', sessionId: 'sess-1',
    sessionLabel: 'lane 1', title: 'Ship it', detail: '', createdAt: ALARM_AT - 240_000,
    expiresAt: null, actions: ['open'], ref: {},
  }, overrides || {});
}

function machineRow(overrides = {}) {
  return Object.assign({ machine: BOX, machineName: 'box-a1', stale: false, derived: false, bootId: 'b1', seq: 1 }, overrides || {});
}

function mergedOf(asks, machines) {
  return { at: ALARM_AT, machines: machines || [machineRow()], asks: asks };
}

/** The HH:MM the helper itself prints, so the test never asserts a zone-specific literal. */
function hhmmOf(ms) {
  const at = new Date(ms);
  return String(at.getHours()).padStart(2, '0') + ':' + String(at.getMinutes()).padStart(2, '0');
}

// ---------------------------------------------------------------------------------------------
// The pure text (honest wording, escaping, and the exact conditions)
// ---------------------------------------------------------------------------------------------

test('the unseen sentence is literal about what it means, and empty for a missing stamp', () => {
  assert.equal(outcome.ownerAskUnseenText(ALARM_AT), 'Not seen on any screen since ' + hhmmOf(ALARM_AT));
  assert.doesNotMatch(outcome.ownerAskUnseenText(ALARM_AT), /you have not|unread|missed/i, 'it never claims the owner saw nothing — only that no surface reported it');
  for (const none of [0, null, undefined, '', 'nonsense', -5]) {
    assert.equal(outcome.ownerAskUnseenText(none), '', `no stamp (${String(none)}): nothing is rendered, never a guessed time`);
  }
});

test('the phone-alerts-off line needs BOTH push.subscriptions === 0 and a pending ask on that machine', () => {
  const zero = machineRow({ push: { subscriptions: 0 } });
  const two = machineRow({ machine: HUB, machineName: 'hub-z9', push: { subscriptions: 2 } });
  const silentNoAsk = machineRow({ machine: 'box-b2', machineName: 'box-b2', push: { subscriptions: 0 } });
  const noField = machineRow({ machine: 'box-c3', machineName: 'box-c3' });

  assert.deepEqual(outcome.ownerAskAlertsOffLines(mergedOf([ask()], [zero])), ['Phone alerts are off on box-a1']);

  // A machine with no such field says NOTHING: an older build never claims a machine is silent.
  assert.deepEqual(outcome.ownerAskAlertsOffLines(mergedOf([ask()], [noField])), [], 'no push field: no claim');
  // A silent machine with nothing pending says nothing either — there is nothing the phone would miss.
  assert.deepEqual(
    outcome.ownerAskAlertsOffLines(mergedOf([ask()], [zero, silentNoAsk])),
    ['Phone alerts are off on box-a1'],
    'a silent machine with no pending ask is not listed',
  );
  // Subscriptions > 0 is not a warning.
  assert.deepEqual(outcome.ownerAskAlertsOffLines(mergedOf([ask({ machine: HUB, machineName: 'hub-z9' })], [two])), []);
  // One line per machine, named by its own display name.
  assert.deepEqual(
    outcome.ownerAskAlertsOffLines(mergedOf([ask(), ask({ id: 'grant:0a1b2c3e', machine: 'box-b2' })], [zero, silentNoAsk])),
    ['Phone alerts are off on box-a1', 'Phone alerts are off on box-b2'],
  );
  assert.deepEqual(outcome.ownerAskAlertsOffLines(null), [], 'no payload: no line');
  assert.deepEqual(outcome.ownerAskAlertsOffLines({ machines: 'nope', asks: 'nope' }), [], 'malformed payload: no line');
});

test('every interpolated value is escaped in both builders', () => {
  // The line is only produced when that machine is actually silent (push.subscriptions === 0) — the
  // escape test would otherwise pass vacuously, asserting over an empty string.
  const nasty = machineRow({ machineName: '<img src=x onerror="boom">', push: { subscriptions: 0 } });
  const lines = outcome.ownerAskAlertsOffLines(mergedOf([ask()], [nasty]));
  assert.equal(lines.length, 1, 'the line is produced');
  const html = outcome.ownerAskAlertsOffHtml(mergedOf([ask()], [nasty]));
  assert.doesNotMatch(html, /<img/, 'the machine name is escaped');
  assert.match(html, /&lt;img src=x onerror=&quot;boom&quot;&gt;/);
  assert.match(html, /class="owner-ask-notice" data-owner-ask-alerts-off="1"/, 'the phone stylesheet owns .owner-ask-notice');
  assert.equal(outcome.ownerAskAlertsOffHtml(mergedOf([ask()], [machineRow({ push: { subscriptions: 5 } })])), '', 'no line, no markup');
});

// ---------------------------------------------------------------------------------------------
// The two renderers: neither line is drawn any more (desktop panel/popover + phone inbox)
// ---------------------------------------------------------------------------------------------

test('the desktop inbox draws neither the marker nor the notice, even for a silent machine', () => {
  // The WORST case for the old contract — an ask stamped `unseenSince` by the sweep AND a machine whose
  // own frame said push.subscriptions === 0. Both used to render; both are gone from the card now.
  const withAlarm = mergedOf([ask({ unseenSince: ALARM_AT })], [machineRow({ push: { subscriptions: 0 } })]);
  const html = inbox.renderOwnerAskInbox(withAlarm, { now: ALARM_AT + 1000 });
  assert.doesNotMatch(html, /data-owner-ask-unseen/, 'the unseen marker is not on the card');
  assert.doesNotMatch(html, /Not seen on any screen/i, 'its sentence is not in the markup');
  assert.doesNotMatch(html, /data-owner-ask-alerts-off/, 'the phone-alerts-off notice is not in the markup');
  assert.doesNotMatch(html, /Phone alerts are off/i, 'its sentence is not in the markup');
  assert.match(html, /class="owner-ask-inbox-list"/, 'the list itself still renders');
});

test('the desktop inbox is unchanged in shape when there is no alarm and no silent machine', () => {
  const quiet = mergedOf([ask()], [machineRow({ push: { subscriptions: 1 } })]);
  const html = inbox.renderOwnerAskInbox(quiet, { now: ALARM_AT + 1000 });
  assert.doesNotMatch(html, /data-owner-ask-unseen/, 'no alarm: no marker');
  assert.doesNotMatch(html, /Phone alerts are off/);
  assert.doesNotMatch(html, /data-owner-ask-alerts-off/);
});

test('the phone host renders the SAME core markup — neither line, on the same worst case', () => {
  const payload = mergedOf([ask({ unseenSince: ALARM_AT })], [machineRow({ push: { subscriptions: 0 } })]);
  const view = phone.renderOwnerAskHost(payload, { expanded: true });
  assert.equal(view.hidden, false);
  assert.doesNotMatch(view.html, /data-owner-ask-unseen/, 'the phone card carries no marker');
  assert.doesNotMatch(view.html, /Not seen on any screen/i);
  assert.doesNotMatch(view.html, /Phone alerts are off/i, 'the notice is not inside the phone list');
  assert.doesNotMatch(view.html, /data-owner-ask-alerts-off/);
  assert.match(view.html, /data-owner-ask-phone-list/, 'one core renderer, still rendering the list');

  const quiet = phone.renderOwnerAskHost(mergedOf([ask()], [machineRow({ push: { subscriptions: 3 } })]), { expanded: true });
  assert.doesNotMatch(quiet.html, /data-owner-ask-unseen/);
  assert.doesNotMatch(quiet.html, /Phone alerts are off/);
});

// The other half: what the server still computes is untouched. `ownerAskAlertsOffLines` keeps its
// exact conditions (the inbox simply no longer calls it), and the marker's own sentence is still literal —
// so the sweep/alarm path deliberately left alone has no client-side hole either.
