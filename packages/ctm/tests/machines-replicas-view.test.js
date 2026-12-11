// @test-inputs: ../public/js/machines-replicas-view.js ../public/js/machines-view-model.js ../public/js/machines-card-html.js ../public/js/machine-pool-shared.js ../public/js/machine-hub-presenter.js ../public/js/machine-access-shared.js ../public/js/fleet-settings-view.js ../public/index.html ../public/m/index.html ../public/m/sw.js

'use strict';

// The box-DB copy half of the Machines view model, split out into its own classic script exactly as the
// coordinator-switch half was (public/js/machines-switch-view.js). These cases moved out of tests/machines-view-model.test.js so
// that file stays under its own 1500-line cap; they exercise the moved names through BOTH the view
// model's merged surface (the `machinesViewModel` hook) and the joined module directly.
//
// The machines page reads `/api/pool/replicas` once per poll; the replicas half threads the rows onto
// the card whose box DISPLAY NAME matches (`box_name` — a card carries no box_uuid), and the card's
// Details section renders one line per DB. Fixtures are synthetic: names like test-box-a, aaaaaaaa-…
// uuids, example.com — never a real box, host or session.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const REPLICAS_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machines-replicas-view.js'), 'utf8');

const M = require('../public/js/machines-view-model.js');
const CARD_HTML = require('../public/js/machines-card-html.js');
const REPLICAS = require('../public/js/machines-replicas-view.js');

const NOW = 1750000000000;

// ── fixtures ──────────────────────────────────────────────────────────────────────────────────────
function row(id, extra) {
  return Object.assign({ instanceId: id, displayName: id, health: 'reachable' }, extra || {});
}

/** One `/api/pool/replicas` row, exactly the shape lib/box-replica-read.js emits. */
const REPLICA_ROW = (over) => Object.assign({
  box_uuid: 'aaaaaaaa-1111-4111-8111-111111111111', box_name: 'test-box-a', db_name: 'core.db',
  as_of_ms: NOW - 6 * 60000, age_ms: 6 * 60000, outcome: 'applied', error_code: '',
}, over || {});

// ── the split half's own surface ──────────────────────────────────────────────────────────────────
test('the replicas half exports its own join surface, and the view model merges it back', () => {
  assert.deepEqual(Object.keys(REPLICAS).sort(), ['machinesVmAttachReplicas', 'machinesVmPacificTime', 'machinesVmReplicasFor']);
  // The view model's public surface carries the same three names (its own merge), so a card builder
  // reads them exactly as it reads the switch half's.
  for (const name of Object.keys(REPLICAS)) assert.equal(typeof M[name], typeof REPLICAS[name], name + ' is on the view model surface');
  // The module is clock-free and DOM-free like its parent: no Date.now(), no document.
  assert.doesNotMatch(REPLICAS_SRC, /Date\.now\(|document\./);
});

test('the moved Pacific formatter still renders the ONE PT form (and passes junk through)', () => {
  // 11:38 UTC on Nov 26 is 3:38 AM in America/Los_Angeles (PST, UTC-8) — the worked example.
  const ptInstant = Date.UTC(2026, 10, 26, 11, 38);
  assert.equal(M.machinesVmPacificTime(ptInstant), 'Nov 26, 3:38 AM PT');
  assert.equal(REPLICAS.machinesVmPacificTime(ptInstant), 'Nov 26, 3:38 AM PT');
  // The failure path the formatter has always had: a non-finite / non-positive instant renders ''.
  for (const junk of [undefined, null, NaN, Infinity, 0, -1, 'not-a-number']) {
    assert.equal(REPLICAS.machinesVmPacificTime(junk), '', `${String(junk)} renders no time`);
  }
});

test('the stale card note still prints the moved formatter’s PT time through the call-time read', () => {
  const stale = row('box-z', { displayName: 'test-box-z', health: 'unreachable', lastSeenAt: NOW - 30 * 24 * 3600 * 1000 });
  const card = M.machinesViewModel(M.machinesFleetFacts({ machines: [stale] }, NOW)).cards[1];
  assert.match(card.staleNote.text, /^Not seen since [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M PT\. Remove it if it's gone for good\.$/);
  assert.equal(card.staleNote.action, 'remove');
});

test('machinesVmReplicaRows reads the bare array, the {replicas} body, or nothing', () => {
  assert.deepEqual(REPLICAS.machinesVmReplicasFor({ facts: { replicas: [REPLICA_ROW()] }, card: { name: 'test-box-a' } }).length, 1);
  // The view model hands the page's raw body straight through: either shape reads the same.
  assert.equal(REPLICAS.machinesVmReplicasFor({ facts: { replicas: { replicas: [REPLICA_ROW()] } }, card: { name: 'test-box-a' } }).length, 1);
  // No read at all, or junk, is NO rows — never a throw (no replica read is "unknown").
  for (const facts of [undefined, null, {}, { replicas: null }, { replicas: 7 }, { replicas: { replicas: 'x' } }]) {
    assert.deepEqual(REPLICAS.machinesVmReplicasFor({ facts: facts, card: { name: 'test-box-a' } }), []);
  }
});

test('the join is by box DISPLAY NAME, and a box_uuid on the card wins when it carries one', () => {
  const facts = { replicas: [REPLICA_ROW(), REPLICA_ROW({ box_name: 'test-box-b', box_uuid: 'bbbbbbbb-2222-4222-8222-222222222222', db_name: 'usage.db' })] };
  assert.deepEqual(REPLICAS.machinesVmReplicasFor({ facts: facts, card: { name: 'test-box-a' } }).map((r) => r.db_name), ['core.db']);
  // A card that carries a box_uuid joins on that, even when its name does not match anything.
  assert.deepEqual(REPLICAS.machinesVmReplicasFor({ facts: facts, card: { name: 'a-different-label', box_uuid: 'bbbbbbbb-2222-4222-8222-222222222222' } }).map((r) => r.db_name), ['usage.db']);
  // A card with no name at all matches nothing (never "everything").
  assert.deepEqual(REPLICAS.machinesVmReplicasFor({ facts: facts, card: { name: '' } }), []);
  // A malformed row inside the list is skipped, not rendered as a blank line.
  assert.deepEqual(REPLICAS.machinesVmReplicasFor({ facts: { replicas: [null, REPLICA_ROW()] }, card: { name: 'test-box-a' } }).length, 1);
});

test('machinesVmAttachReplicas threads every card in place and never throws on junk', () => {
  const cards = [{ name: 'test-box-a', self: false }, { name: 'test-box-b', self: true }];
  assert.equal(REPLICAS.machinesVmAttachReplicas({ facts: { replicas: [REPLICA_ROW()] }, cards: cards }), cards);
  assert.deepEqual(cards.map((c) => c.replicas.length), [1, 0]);
  // The failure path: no input, no cards, or a non-record card — an empty list, never a throw.
  assert.deepEqual(REPLICAS.machinesVmAttachReplicas(), []);
  assert.deepEqual(REPLICAS.machinesVmAttachReplicas({ facts: {}, cards: null }), []);
  assert.deepEqual(REPLICAS.machinesVmAttachReplicas({ facts: { replicas: [REPLICA_ROW()] }, cards: [null] }), [null]);
});

// ── the view model's ONE hook ─────────────────────────────────────────────────────────────────────
test('the card threads the box-DB copy rows by box name; no read ⇒ an empty list', () => {
  const state = { machines: [row('box-a', { displayName: 'test-box-a' })], selfInstanceId: 'hub-1', self: { instanceId: 'hub-1' }, replicas: [REPLICA_ROW()] };
  const member = M.machinesViewModel(M.machinesFleetFacts(state, NOW)).cards.find((c) => c.self === false);
  assert.equal(member.replicas.length, 1);
  assert.equal(member.replicas[0].db_name, 'core.db');
  // No replica read ⇒ every card carries an empty list (its copy block is simply absent).
  const none = M.machinesViewModel(M.machinesFleetFacts({ machines: [row('box-a', { displayName: 'test-box-a' })] }, NOW));
  assert.deepEqual(none.cards[1].replicas, []);
});

test('the join is by box name — another box’s rows never leak onto this card', () => {
  const state = {
    machines: [row('box-a', { displayName: 'test-box-a' })], selfInstanceId: 'hub-1', self: { instanceId: 'hub-1' },
    replicas: [REPLICA_ROW(), REPLICA_ROW({ box_name: 'test-box-b', db_name: 'usage.db' })],
  };
  const member = M.machinesViewModel(M.machinesFleetFacts(state, NOW)).cards.find((c) => c.self === false);
  assert.deepEqual(member.replicas.map((r) => r.db_name), ['core.db']);
});

// ── the card's own Details block ──────────────────────────────────────────────────────────────────
test('the Details block lists one line per DB; a missing db is shown plainly', () => {
  const card = {
    replicas: [
      REPLICA_ROW({ db_name: 'core.db' }),
      REPLICA_ROW({ db_name: 'telemetry.db', as_of_ms: null, age_ms: null, outcome: 'missing' }),
    ],
  };
  const html = CARD_HTML.machinesCardReplicasHtml(card, CARD_HTML.MACHINES_CARD_CLASSES);
  assert.match(html, /core\.db — copy as of [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M PT \(6m old\) — applied/);
  assert.match(html, /data-replica="telemetry\.db">telemetry\.db — no copy yet</);
  // No read / malformed card ⇒ no block at all.
  assert.equal(CARD_HTML.machinesCardReplicasHtml({ replicas: [] }, CARD_HTML.MACHINES_CARD_CLASSES), '');
  assert.equal(CARD_HTML.machinesCardReplicasHtml(null, CARD_HTML.MACHINES_CARD_CLASSES), '');
});

test('a hostile db name/outcome is escaped — no raw markup escapes the line', () => {
  const html = CARD_HTML.machinesCardReplicasHtml(
    { replicas: [REPLICA_ROW({ db_name: '<img src=x onerror=alert(1)>', outcome: '<b>bad</b>' })] },
    CARD_HTML.MACHINES_CARD_CLASSES,
  );
  assert.doesNotMatch(html, /<img|<b>/);
  assert.match(html, /&lt;img/);
});

test('the shell renders the copy block inside the Details section', () => {
  const html = CARD_HTML.machinesCardShellHtml(
    { card: { replicas: [REPLICA_ROW()] }, machineId: 'box-a', health: 'reachable', name: 'Box A', classes: CARD_HTML.MACHINES_CARD_CLASSES }, {},
  );
  const detailsAt = html.indexOf('data-section="details"');
  const replicasAt = html.indexOf('data-replicas');
  const roleAt = html.indexOf('data-section="role"');
  assert.ok(detailsAt >= 0 && replicasAt > detailsAt && replicasAt < roleAt, 'the copy block sits inside Details');
});
