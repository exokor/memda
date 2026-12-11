'use strict';

// The red "not reachable" fleet bar is for a FRESH outage only. A machine whose health !== 'reachable' is a
// fleet issue only while it was seen inside the shared 24 h window (MACHINE_STALE_AFTER_MS,
// public/js/pool-config-shared.js, read through the view model's own presenters and never copied).
// Gone longer — or never seen — it leaves the bar and its card carries a quiet note instead.
//
// Split out of tests/machines-view-model.test.js (which hit the 1500-line cap) so the tests and
// their fixtures live on their own; the module under test is unchanged.

const test = require('node:test');
const assert = require('node:assert/strict');

const M = require('../public/js/machines-view-model.js');
const CARD_HTML = require('../public/js/machines-card-html.js');

const NOW = 1750000000000;
const STALE_DAY = 24 * 3600 * 1000;

// ── fixtures (the subset of machines-view-model.test.js the tests need) ──────────────────────
function hubBlock(overrides) {
  return Object.assign({
    configured: true,
    enabled: true,
    revision: 3,
    state: 'ready',
    historyMode: 'on-demand',
    coordinatorIds: ['hub-1'],
    capabilities: ['hub-role-v1'],
    checkedAt: NOW,
    observed: { state: 'ready', ready: true, reason: '', observedAt: NOW },
  }, overrides || {});
}

function row(id, extra) {
  return Object.assign({ instanceId: id, displayName: id, health: 'reachable' }, extra || {});
}

function selfHub(overrides) {
  return Object.assign({
    instanceId: 'hub-1',
    displayName: 'box-c',
    hub: hubBlock(),
    population: {
      configured: true,
      revision: 4,
      poolId: 'abcdefghijkl',
      assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority', revision: 2, coordinatorIds: ['hub-1'] },
    },
    traffic: { applicationBytes: 557900000, partial: true },
    bulk: { queueLength: 0, diskBytes: null },
  }, overrides || {});
}

function facts(overrides) {
  return Object.assign({
    now: NOW,
    pool: { hasPool: true, problems: [], members: [], secret: { generation: 1, of: 0, converged: 0, waiting: [] } },
    rows: [],
    selfHub: selfHub(),
    self: { instanceId: 'hub-1', settings: { displayName: 'box-c' } },
    pending: {},
  }, overrides || {});
}

// ── the red "not reachable" bar (FS-5) the rule gates ────────────────────────────────────────
test('the unreachable state names the row and offers Show <name>, always enabled', () => {
  const f = M.machinesFleetStatus(facts({ rows: [row('box-a', { displayName: 'example-laptop-a', health: 'unreachable', lastSeenAt: NOW - 300000 })] }));
  assert.equal(f.state, 'FS-5');
  assert.equal(f.sentence, 'example-laptop-a is not reachable · last seen 5m ago');
  assert.deepEqual(f.action, { id: 'show-machine', label: 'Show example-laptop-a', machineId: 'box-a' });
  assert.equal(f.tone, 'bad');
});

test('an expired rotation says "missed the new pool key" and offers Pair again', () => {
  const f = M.machinesFleetStatus(facts({
    rows: [row('box-a', { displayName: 'example-laptop-a' })],
    pool: { hasPool: true, problems: ['rotation_window_expired'], members: [], secret: { of: 2, converged: 1, waiting: ['box-a'] } },
  }));
  assert.equal(f.state, 'FS-5');
  assert.equal(f.sentence, 'example-laptop-a missed the new pool key');
  assert.equal(f.explain, 'Pair it again to bring it back.');
  assert.deepEqual(f.action, { id: 'pair-again', label: 'Pair example-laptop-a again', machineId: 'box-a' });
});

test('the unreachable state with several problems appends "+N more"', () => {
  const f = M.machinesFleetStatus(facts({
    rows: [
      row('box-a', { displayName: 'A', health: 'unreachable', lastSeenAt: NOW - 60000 }),
      row('box-b', { displayName: 'B', health: 'unreachable', lastSeenAt: NOW - 60000 }),
    ],
  }));
  assert.equal(f.sentence, 'A is not reachable · last seen 1m ago · +1 more');
});

test('a machine last seen 10 d ago — or never seen — makes no stale bar; one seen 2 h ago does', () => {
  const solo = (over) => M.machinesFleetStatus(facts({ rows: [row('box-a', Object.assign({ displayName: 'example-laptop-a', health: 'unreachable' }, over))] }));
  assert.notEqual(solo({ lastSeenAt: NOW - 10 * STALE_DAY }).state, 'FS-5', 'gone 10 d is not a fresh outage');
  assert.notEqual(solo({}).state, 'FS-5', 'never seen is not a fresh outage');
  const fresh = solo({ lastSeenAt: NOW - 2 * 3600000 });
  assert.equal(fresh.state, 'FS-5');
  assert.equal(fresh.sentence, 'example-laptop-a is not reachable · last seen 2h ago');
  assert.deepEqual(fresh.action, { id: 'show-machine', label: 'Show example-laptop-a', machineId: 'box-a' });
  // The window is the shared 24 h constant at its own boundary: exactly 24 h is stale, 1 ms inside it is fresh.
  assert.notEqual(solo({ lastSeenAt: NOW - STALE_DAY }).state, 'FS-5');
  assert.equal(solo({ lastSeenAt: NOW - STALE_DAY + 1 }).state, 'FS-5');
  // machinesVmIsStale is the ONE predicate: a reachable machine is never stale, however old its row.
  assert.equal(M.machinesVmIsStale(row('box-a', { lastSeenAt: NOW - 10 * STALE_DAY }), NOW), false);
  assert.equal(M.machinesVmIsStale(row('box-a', { health: 'unreachable', lastSeenAt: NOW - 10 * STALE_DAY }), NOW), true);
  assert.equal(M.machinesVmIsStale(row('box-a', { health: 'unreachable' }), NOW), true, 'no lastSeenAt reads never seen');
});

test('a hidden machine never makes a bar, even a fresh outage — and it carries no stale note', () => {
  const hidden = row('box-a', { displayName: 'Box A', health: 'unreachable', lastSeenAt: NOW - 60000, hidden: 1 });
  assert.notEqual(M.machinesFleetStatus(facts({ rows: [hidden] })).state, 'FS-5');
  assert.equal(M.machinesViewModel(facts({ rows: [hidden] })).cards[1].staleNote, null, 'a fresh row is not stale, hidden or not');
});

test('member problems for a stale machine do not reach the bar either (2 rows + 2 members)', () => {
  const staleRow = (id) => row(id, { displayName: id, health: 'unreachable', lastSeenAt: NOW - 10 * STALE_DAY });
  const member = (id, code) => ({ instanceId: id, name: id, problems: [code], lastSeenAt: new Date(NOW - 10 * STALE_DAY).toISOString() });
  const stale = M.machinesFleetStatus(facts({
    rows: [staleRow('box-a'), staleRow('box-b')],
    pool: { hasPool: true, problems: [], members: [member('box-a', 'no_route'), member('box-b', 'unreachable')] },
  }));
  assert.notEqual(stale.state, 'FS-5', 'no bar when the only problems are stale machines/members');
  // …but a FRESH member problem still reaches it: the guard is staleness, never membership.
  const fresh = M.machinesFleetStatus(facts({
    rows: [row('box-a')],
    pool: { hasPool: true, problems: [], members: [{ instanceId: 'box-a', name: 'box-a', problems: ['no_route'], lastSeenAt: new Date(NOW - 60000).toISOString() }] },
  }));
  assert.equal(fresh.state, 'FS-5');
});

test('a member problem with no last-seen and no matching row still reaches the bar', () => {
  // The member carries no lastSeenAt and no machine row backs it, so it cannot be judged stale — a
  // problem the hub is reporting now is a current problem, and it must reach the bar (never silently
  // dropped just because the member is unknown to the row list).
  const f = M.machinesFleetStatus(facts({
    rows: [],
    pool: { hasPool: true, problems: [], members: [{ instanceId: 'ghost', name: 'ghost', problems: ['no_route'] }] },
  }));
  assert.equal(f.state, 'FS-5');
  assert.equal(f.sentence, 'ghost — No way to reach it from here');
  assert.deepEqual(f.action, { id: 'show-machine', label: 'Show ghost', machineId: 'ghost' });
});

test('a stale card carries the PT note and the EXISTING Remove action on both surfaces', () => {
  const staleRow = (over) => row('box-a', Object.assign({ displayName: 'Box A', health: 'unreachable' }, over));
  const cardOf = (r) => M.machinesViewModel(facts({ rows: [r] })).cards[1];
  const shell = (card, phone) => CARD_HTML.machinesCardShellHtml({ card: card, machineId: 'box-a', health: 'unreachable', name: 'Box A', self: false, classes: phone ? CARD_HTML.MACHINES_CARD_CLASSES_PHONE : CARD_HTML.MACHINES_CARD_CLASSES, acts: phone ? CARD_HTML.MACHINES_CARD_ACTS.phone : undefined }, {});
  // The fixture instant (14:26 UTC) renders as 7:26 AM in Pacific time — the exact PT wording the rule asks for.
  const card = cardOf(staleRow({ lastSeenAt: Date.UTC(2025, 5, 5, 14, 26) }));
  assert.deepEqual(card.staleNote, { text: "Not seen since Jun 5, 7:26 AM PT. Remove it if it's gone for good.", action: 'remove' });
  assert.match(shell(card), /<div class="mpc-note mpc-stale" data-stale-note="1">Not seen since Jun 5, 7:26 AM PT\. Remove it if it&#39;s gone for good\. <button type="button" class="mpc-btn" onclick="machinesPageConfirmRemove\(&quot;box-a&quot;\)">Remove<\/button><\/div>/, 'desktop: the dim note + the card\'s existing inline Remove handler');
  assert.match(shell(card, true), /<div class="mp-note mp-stale" data-stale-note="1">Not seen since Jun 5, 7:26 AM PT\. Remove it if it&#39;s gone for good\. <button type="button" class="mp-btn" data-machine-remove="box-a">Remove<\/button><\/div>/, 'phone: the same words + the same delegated remove hook');
  // Never seen: the other sentence, the same dim class and the same control.
  const never = cardOf(staleRow({}));
  assert.deepEqual(never.staleNote, { text: "Never connected. Remove it if you don't need it.", action: 'remove' });
  assert.match(shell(never), /data-stale-note="1">Never connected\. Remove it if you don&#39;t need it\. <button type="button"/);
  // A live machine (seen a minute ago) has no note at all — its card is unchanged.
  assert.equal(cardOf(staleRow({ lastSeenAt: NOW - 60000 })).staleNote, null);
  assert.equal(CARD_HTML.machinesCardStaleNoteHtml({ staleNote: null }, {}, CARD_HTML.MACHINES_CARD_CLASSES), '');
});

// ── FS-1/FS-2/FS-4 count ONLY machines seen inside the 24 h window ───────────────────
// The reported bug: two stale machines (one never seen, one last seen 10 d ago) still
// made the yellow FS-2 bar "2 machines connected · not a pool yet". machinesFleetStatus now filters its
// rows through machinesVmIsStale first (machines-view-model.js ~line 462), so a stale machine is not a
// "connected" one: FS-1/FS-2/FS-4 count the live rows alone.
test('two stale rows (never seen + 10 d ago), no pool → the bare state, and the sentence never says "connected"', () => {
  const f = M.machinesFleetStatus(facts({
    pool: { hasPool: false },
    rows: [
      row('box-a', { displayName: 'example-laptop-a', health: 'unreachable' }),                                        // never seen
      row('box-b', { displayName: 'example-mini', health: 'unreachable', lastSeenAt: NOW - 10 * STALE_DAY }),     // 10 d ago
    ],
  }));
  assert.notEqual(f.state, 'FS-2', 'a stale machine is not a connected one');
  assert.equal(f.state, 'FS-1');
  assert.equal(f.sentence, 'Only this computer so far');
  assert.ok(!/connected/.test(f.sentence), 'the FS-1 sentence does not claim a connection');
});

test('one fresh reachable row + one stale row, no pool → the connected-without-pool state counts the live row alone', () => {
  const f = M.machinesFleetStatus(facts({
    pool: { hasPool: false },
    rows: [
      row('box-a', { displayName: 'example-laptop-a' }),
      row('box-b', { displayName: 'example-mini', health: 'unreachable', lastSeenAt: NOW - 10 * STALE_DAY }),
    ],
  }));
  assert.equal(f.state, 'FS-2');
  assert.equal(f.sentence, '1 machine connected · not a pool yet');
});

test('pooled and healthy, a stale row is not counted → "All 2 machines connected", not 3', () => {
  const f = M.machinesFleetStatus(facts({
    rows: [
      row('box-a', { displayName: 'example-laptop-a' }),
      row('box-b', { displayName: 'example-mini', health: 'unreachable', lastSeenAt: NOW - 10 * STALE_DAY }),
    ],
  }));
  assert.equal(f.state, 'FS-4');
  assert.equal(f.sentence, 'All 2 machines connected · box-c keeps shared history');
});
