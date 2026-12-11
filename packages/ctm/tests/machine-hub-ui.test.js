'use strict';

// @test-inputs: ../public/js/machine-hub-presenter.js ../public/js/machine-hub-switch-words.js ../public/js/machine-hub-controls.js ../public/js/machine-access-shared.js ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/js/fleet-settings-view.js ../public/js/machine-pool-shared.js ../public/js/app/machines-page.js ../public/m/machines.js ../public/index.html ../public/m/index.html ../public/m/sw.js ../public/css/machine-hub.css ../public/css/machine-access.css ../public/js/machines-card-html.js ../public/js/index/

// The Machines desktop+phone Hub surface, unit tier.
//
// Both REAL modules run in a vm classic-script context (exactly how public/index.html and
// public/m/index.html load them — the presenter first, then the controller, both before the parent),
// with a fake DOM, an injected clock and a scripted request adapter. Nothing here is a source-only
// assertion: every case drives the shipped code and asserts what it produced or sent.
//
// Runtime behaviour in a real browser (layout, native focus, real fetch) is UNMEASURED here — the
// lead's isolated-browser pass owns that.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// The fake DOM, the vm realm (both REAL modules), the canonical-row builders and the shipped page
// sources all live in the shared fixture, which tests/machine-hub-dialog.test.js requires too — that
// file is the one that touches production source text (reads + execution), so this suite stays pure
// assertions. The dialog cases moved to that file; what stays here is the presenter surface
// and the controller/page seams.
const {
  NOW, makeDom, makePanel, PAGE, P,
  hubBlock, machineRow, selfHub, listData, adapterFor, controllerFor, flushMicrotasks, plain,
  INDEX_SRC, PHONE_INDEX_SRC, SW_SRC, ACCESS_CSS_SRC, DESKTOP_PAGE_SRC, PHONE_PAGE_SRC,
} = require('./helpers/machine-hub-ui-fixture.js');

// ── the fleet-first redesign ────────
// The bottom "Fleet traffic setup" toolbar is deleted; its two facts — the coordinators line
// and the traffic sentence — are rendered by the Fleet settings section now, from the
// view model's own `settings`. These cases load the SHIPPED modules that produce it (the shared
// presenters, machines-view-model.js and fleet-settings-view.js, in public/index.html's own order)
// into one vm realm, so the assertions still drive the code rather than a copy of it.
const HUB_UI_ROOT = path.join(__dirname, '..');
function fleetRealm() {
  const context = vm.createContext({ console, URL, TextEncoder });
  for (const rel of [
    'public/js/machine-pool-hub-bridge.js',
    'public/js/machine-pool-shared.js',
    'public/js/machines-view-model.js',
    // The view model's coordinator-switch
    // half, then its card HTML builders — index.html's own run of tags.
    'public/js/machines-switch-view.js',
    'public/js/machines-card-html.js',
    'public/js/fleet-settings-view.js',
    'public/js/machine-access-shared.js',
    'public/js/machine-hub-presenter.js',
    // And the presenter's own switch words, right after the presenter.
    'public/js/machine-hub-switch-words.js',
  ]) {
    vm.runInContext(fs.readFileSync(path.join(HUB_UI_ROOT, rel), 'utf8'), context, { filename: rel });
  }
  assert.equal(typeof context.FLEET_SETTINGS_VIEW.html, 'function', 'the realm really carries the Fleet settings module');
  return context;
}

/** The Fleet settings markup for a set of page facts, rendered by the shipped modules. */
function fleetHtmlFor(context, facts) {
  const view = context.machinesViewModel(facts);
  const model = context.FLEET_SETTINGS_VIEW.model(facts, view, { selfInstanceId: 'hub-1' });
  return { view: view, model: model, html: context.FLEET_SETTINGS_VIEW.html(model, {}) };
}

// public/index.html loads machines-view-model.js BEFORE the presenter and the controls
// (both word a server code through its map), so the fixture's shared realm is given the same file —
// without it `machineHubPlainReason` degrades to the raw code, which is what the earlier realm did.
vm.runInContext(
  fs.readFileSync(path.join(HUB_UI_ROOT, 'public', 'js', 'machines-view-model.js'), 'utf8'),
  PAGE, { filename: 'js/machines-view-model.js' },
);
// The card HTML builders split out into their
// own classic script, which index.html loads IMMEDIATELY AFTER the view model.
vm.runInContext(
  fs.readFileSync(path.join(HUB_UI_ROOT, 'public', 'js', 'machines-card-html.js'), 'utf8'),
  PAGE, { filename: 'js/machines-card-html.js' },
);
// The view model's coordinator-switch half and
// the presenter's switch words are their own classic scripts now — the page's own pair of extra tags.
vm.runInContext(
  fs.readFileSync(path.join(HUB_UI_ROOT, 'public', 'js', 'machines-switch-view.js'), 'utf8'),
  PAGE, { filename: 'js/machines-switch-view.js' },
);
vm.runInContext(
  fs.readFileSync(path.join(HUB_UI_ROOT, 'public', 'js', 'machine-hub-switch-words.js'), 'utf8'),
  PAGE, { filename: 'js/machine-hub-switch-words.js' },
);
assert.equal(typeof PAGE.machinesErrorText, 'function', 'the shared realm carries the error map, as index.html ships it');

// The presenter's progress line asks the coordinator surface for its words
// (`machinesSwitchProgressText`). That surface is folded into public/js/fleet-settings-view.js — the
// same file the page loads right after the view model — so the realm gets it there.
vm.runInContext(
  fs.readFileSync(path.join(HUB_UI_ROOT, 'public', 'js', 'fleet-settings-view.js'), 'utf8'),
  PAGE, { filename: 'js/fleet-settings-view.js' },
);
// And the pending trio rides public/js/machine-access-shared.js, loaded after it.
vm.runInContext(
  fs.readFileSync(path.join(HUB_UI_ROOT, 'public', 'js', 'machine-access-shared.js'), 'utf8'),
  PAGE, { filename: 'js/machine-access-shared.js' },
);
assert.equal(typeof PAGE.machinesSwitchProgressText, 'function', 'the shared realm can word a progress line');

// ── the presenter ───────────────────────────────────────────────────────────────────────────────

test('a legacy row with no hub block reads "Box (older version …)" as its ROLE and never Ready', () => {
  const hub = P.normalize(undefined, { now: NOW });
  assert.equal(hub.present, false);
  assert.equal(hub.capability, 'none');
  const readiness = P.readiness(hub, { now: NOW });
  assert.equal(readiness.ready, false);
  // The forbidden word is gone from the face — the ROLE sentence carries it instead, and
  // this state has no status sentence of its own (so no pill is painted).
  assert.equal(readiness.label, '');
  assert.match(readiness.reason, /no hub-role block/);
  assert.equal(P.roleSentence(hub, {}), 'Box (older version — update to change its role)');
});

test('a malformed hub block reads as malformed and is never rendered Ready', () => {
  const bad = P.normalize(hubBlock({ enabled: 'yes' }), { now: NOW });
  assert.equal(bad.malformed, true);
  assert.equal(bad.enabled, false);
  assert.equal(P.readiness(bad, { now: NOW }).ready, false);
  const three = P.normalize(hubBlock({ coordinatorIds: ['a', 'b', 'c'] }), { now: NOW });
  assert.equal(three.malformed, true);
  assert.deepEqual(plain(three.coordinatorIds), []);
  const unknownState = P.normalize(hubBlock({ state: 'chief' }), { now: NOW });
  assert.equal(unknownState.malformed, true);
  assert.equal(unknownState.state, 'unknown');
});

test('a hub block without the hub-role-v1 capability is an older build, never inferred authority', () => {
  const older = P.normalize(hubBlock({ capabilities: [] }), { now: NOW });
  assert.equal(older.present, true);
  assert.equal(older.capability, 'older');
  const readiness = P.readiness(older, { now: NOW });
  assert.equal(readiness.ready, false);
  assert.equal(readiness.label, '');
  assert.equal(P.roleSentence(older, {}), 'Box (older version — update to change its role)');
});

test('a desired enabled hub with no observed proof is pending, not Ready, and says "Not heard from yet"', () => {
  const hub = P.normalize(hubBlock({ observed: undefined, state: 'promoting' }), { now: NOW });
  const readiness = P.readiness(hub, { now: NOW });
  assert.equal(readiness.ready, false);
  assert.equal(readiness.tone, 'pending');
  assert.equal(readiness.label, 'Not heard from yet');
});

test('a stale observed proof is never Ready, and names how long ago it was heard', () => {
  const hub = P.normalize(hubBlock({ observed: { state: 'ready', ready: true, observedAt: NOW - 4 * 60000 } }), { now: NOW });
  const readiness = P.readiness(hub, { now: NOW });
  assert.equal(readiness.ready, false);
  assert.equal(readiness.tone, 'warn');
  assert.equal(readiness.label, 'Not heard from in 4m');
  assert.match(readiness.reason, /stale/);
});

test('observed degraded is surfaced with its reason even when the desired role is enabled', () => {
  const hub = P.normalize(hubBlock({ observed: { state: 'degraded', ready: false, reason: 'no shared memory home', observedAt: NOW } }), { now: NOW });
  const readiness = P.readiness(hub, { now: NOW });
  assert.equal(readiness.ready, false);
  // A reason the closed map does not know rides the map's own pass-through — the
  // LIVE reason vocabulary (lib/hub-role-lifecycle.js READINESS_REASONS) always has a sentence.
  assert.equal(readiness.label, 'no shared memory home');
  assert.equal(readiness.tone, 'warn');
  assert.equal(readiness.reason, 'no shared memory home');
});

test('a fresh observed ready proof is the only path to Ready', () => {
  const readiness = P.readiness(P.normalize(hubBlock({}), { now: NOW }), { now: NOW });
  assert.equal(readiness.ready, true);
  assert.equal(readiness.tone, 'ok');
  assert.equal(readiness.label, 'Ready');
});

test('history: existing inside a configured population is effective on demand, offline is an opt-in extra', () => {
  const existing = P.historyView(P.normalize(hubBlock({ historyMode: 'existing', enabled: true }), { now: NOW }), {});
  assert.equal(existing.effective, 'on-demand');
  assert.equal(existing.extraCopies, false);
  assert.match(existing.note, /kept but may be stale/);
  const offline = P.historyView(P.normalize(hubBlock({ historyMode: 'offline' }), { now: NOW }), {});
  assert.equal(offline.extraCopies, true);
  // The two cost terms are asserted SEPARATELY, so the copy can be reworded without losing the claim.
  assert.match(offline.note, /extra disk/);
  assert.match(offline.note, /network traffic/);
  assert.match(offline.note, /two maintained default copies/);
  assert.match(offline.acknowledgeLabel, /offline copies/);
  const box = P.historyView(P.normalize(hubBlock({ historyMode: 'existing' }), { now: NOW }), {});
  assert.equal(box.label, 'On demand');
});

test('the role request carries only contract fields, defaults a new role to on-demand and keeps an existing choice', () => {
  const fresh = P.normalize(hubBlock({ configured: false, enabled: false }), { now: NOW });
  const promote = P.roleRequest(fresh, { enabled: true });
  assert.deepEqual(plain(promote), { enabled: true, historyMode: 'on-demand', expectedRevision: 3 });
  const configured = P.normalize(hubBlock({ historyMode: 'existing' }), { now: NOW });
  assert.equal(P.roleRequest(configured, { enabled: true }).historyMode, 'on-demand');
  const offline = P.roleRequest(configured, { enabled: false, historyMode: 'offline' });
  assert.equal(offline.historyMode, 'offline');
  assert.equal(Object.prototype.hasOwnProperty.call(offline, 'acknowledgeLocalOnly'), false);
  const acked = P.roleRequest(configured, { enabled: false, acknowledgeLocalOnly: true });
  assert.equal(acked.acknowledgeLocalOnly, true);
  const withCoordinators = P.roleRequest(configured, { enabled: true, coordinatorIds: ['hub-1', 'box-a'] });
  assert.deepEqual(plain(withCoordinators.coordinatorIds), ['hub-1', 'box-a']);
});

test('unknown metrics are unknown, and the two data coordinators stay bounded at 2 whatever the hub count', () => {
  assert.equal(P.bytesText(null), 'unknown');
  assert.equal(P.bytesText(undefined), 'unknown');
  assert.equal(P.bytesText(4096), '4 KB');
  const rows = [
    machineRow('box-a', hubBlock({})),
    machineRow('box-b', hubBlock({})),
    machineRow('box-c', hubBlock({})),
    machineRow('box-d', hubBlock({})),
    machineRow('legacy-1', undefined),
  ];
  const traffic = P.trafficView(selfHub({ traffic: null, bulk: null }), rows);
  assert.equal(traffic.enabledHubCount, 5);
  assert.equal(traffic.coordinatorCount, 2);
  assert.equal(traffic.maxCoordinators, 2);
  assert.equal(traffic.applicationBytes, null);
  assert.equal(traffic.queueLength, null);
  assert.equal(traffic.wireBytes, null);
  assert.match(traffic.label, /wire overhead unknown/);
  // The deleted toolbar's two lines live in the Fleet settings section now — the traffic
  // sentence is the view model's own `settings.trafficText` and the coordinators line is the
  // section's. Same claims, rendered by the shipped modules instead of the removed toolbar.
  const context = fleetRealm();
  const render = fleetHtmlFor(context, {
    pool: { hasPool: true, poolId: 'abcdefghijkl' }, rows, selfHub: selfHub({ traffic: null, bulk: null, displayName: 'hub-1' }), pending: {}, now: NOW,
  });
  assert.match(render.view.settings.trafficText, /CTM data exchanged with other machines since CTM started: unknown \(approximate\)/);
  assert.match(render.html, /CTM data exchanged with other machines since CTM started: unknown \(approximate\)/);
  assert.match(render.model.coordinatorsLine, /^Main machine: hub-1 · Backup: box-a$/);
  assert.ok(!/Data coordinators/.test(render.html), 'the access-hub count is dropped, not reworded');
  assert.match(render.html, /abcdefghijkl/);
});

// The dead-end "No active pool — Pair a machine first" sentence is gone; the line states
// the fact plainly, and the enablement rule is the pool FILE (`/api/pool/status.poolId`, handed
// down by the controller), never the hub's own un-told population block.
test('without an active pool the Fleet settings form is inert and cannot be applied', () => {
  const context = fleetRealm();
  const render = fleetHtmlFor(context, {
    pool: { hasPool: false }, rows: [], selfHub: selfHub({ population: { configured: false, revision: 0, poolId: '', assignment: null } }), pending: {}, now: NOW,
  });
  assert.match(render.html, /<select id="mpc-fleet-main" data-fleet-field="main" disabled aria-disabled="true">/);
  assert.match(render.html, /data-fleet-settings-action="apply-main" disabled/);
  assert.ok(!/Pair a machine first/.test(render.html), 'the dead-end sentence is gone');
});

test('a minted pool the hub has not been told about still enables Apply, and the pool file is the one source', () => {
  const context = fleetRealm();
  const render = fleetHtmlFor(context, {
    pool: { hasPool: true, poolId: 'abcdefghijkl' },
    rows: [],
    selfHub: selfHub({ population: { configured: false, revision: 0, poolId: '', assignment: null } }),
    pending: {}, now: NOW,
  });
  assert.match(render.html, /<select id="mpc-fleet-main" data-fleet-field="main">/);
  assert.match(render.html, /data-fleet-settings-action="apply-main">/);
  assert.ok(!/data-fleet-settings-action="apply-main"[^>]*disabled/.test(render.html), 'Apply must be pressable');
  // The pool id is stated ONLY inside the Technical-details disclosure...
  assert.match(render.html, /<details class="mpc-technical" data-technical>[\s\S]*abcdefghijkl[\s\S]*<\/details>/);
  const visible = render.html.split('<details class="mpc-technical"')[0];
  assert.equal(visible.indexOf('abcdefghijkl'), -1, 'and never above it');
  // ...and the hub's OWN population block still wins when it has one (never a second source of truth).
  const own = fleetHtmlFor(context, { pool: { hasPool: true, poolId: 'zzzzzzzzzzzz' }, rows: [], selfHub: selfHub(), pending: {}, now: NOW });
  assert.match(own.html, /abcdefghijkl/);
  assert.equal(own.html.indexOf('zzzzzzzzzzzz'), -1, 'the hub block is the single answer, not the pool file');
});

test('a missing shared memory home warns why a hub stays pending, and a different home requires migration', () => {
  const missing = P.configSummary(selfHub({ responsibilities: [] }), { selfInstanceId: 'hub-1' });
  assert.equal(missing.memoryHomeMissing, true);
  assert.match(missing.setupWarning, /stays pending\/degraded/);
  const other = P.configSummary(selfHub({
    responsibilities: [{ name: 'memory-home', assigneeInstanceId: 'box-z', revision: 3, updatedAt: 1 }],
  }), { selfInstanceId: 'hub-1' });
  assert.equal(other.migrationRequired, true);
  const rows = P.responsibilities(selfHub({
    responsibilities: [{ name: 'memory-home', assigneeInstanceId: 'box-z', revision: 3, updatedAt: 1 }],
  }), { selfInstanceId: 'hub-1' });
  assert.equal(rows[0].migrationRequired, true);
  assert.equal(rows[1].assigned, false);
});

// `GET /api/machines` sends `selfHub.responsibilities` as a NAME-KEYED OBJECT
// (lib/api/machines.js `_responsibilitiesForSelf`), not the array this suite's own fixture used — so a
// real page read every real assignment as "not set". The presenter must read BOTH shapes.
test('responsibilities read the server\'s name-keyed object as well as the array', () => {
  // The presenter runs in its own vm realm, so collect into HOST arrays before comparing.
  const pick = (rows, key) => Array.from(rows, (row) => row[key]);
  const serverShape = P.responsibilities(selfHub({
    responsibilities: {
      'memory-home': { name: 'memory-home', assigneeInstanceId: 'dev-peer', revision: 3, updatedAt: 1 },
      'fleet-updates': { name: 'fleet-updates', assigneeInstanceId: 'dev-peer', revision: 3, updatedAt: 1 },
    },
  }), { selfInstanceId: 'hub-1' });
  assert.equal(serverShape.length, 2, 'both responsibilities are still rows');
  assert.deepEqual(pick(serverShape, 'name'), ['memory-home', 'fleet-updates'], 'in the presenter\'s own order');
  assert.deepEqual(pick(serverShape, 'assigned'), [true, true], 'a present value is an assignment');
  assert.deepEqual(pick(serverShape, 'assigneeInstanceId'), ['dev-peer', 'dev-peer']);
  assert.deepEqual(pick(serverShape, 'revision'), [3, 3]);

  const unassigned = P.responsibilities(selfHub({ responsibilities: { 'memory-home': null, 'fleet-updates': null } }), { selfInstanceId: 'hub-1' });
  assert.deepEqual(pick(unassigned, 'assigned'), [false, false], 'a null value is not assigned');
  // A missing key, or a value that is not a row, is not assigned either — never a crash.
  assert.deepEqual(pick(P.responsibilities(selfHub({ responsibilities: {} }), {}), 'assigned'), [false, false]);
  assert.deepEqual(pick(P.responsibilities(selfHub({ responsibilities: { 'memory-home': 'box-a' } }), {}), 'assigned'), [false, false]);
  // A keyed row that omits its own `name` answers to the key it was filed under.
  const unnamed = P.responsibilities(selfHub({ responsibilities: { 'fleet-updates': { assigneeInstanceId: 'dev-9', revision: 1, updatedAt: 1 } } }), { selfInstanceId: 'hub-1' });
  assert.deepEqual(pick(unnamed, 'assigned'), [false, true], 'the key names the responsibility');
  assert.equal(unnamed[1].assigneeInstanceId, 'dev-9');

  // The array contract is unchanged...
  const arrayShape = P.responsibilities(selfHub({
    responsibilities: [{ name: 'memory-home', assigneeInstanceId: 'box-z', revision: 3, updatedAt: 1 }],
  }), { selfInstanceId: 'hub-1' });
  assert.deepEqual(pick(arrayShape, 'assigned'), [true, false]);
  assert.equal(arrayShape[0].assigneeInstanceId, 'box-z');
  // ...and anything else is still "no rows", exactly as before.
  for (const raw of [null, undefined, 'nonsense', 7]) {
    assert.deepEqual(pick(P.responsibilities(selfHub({ responsibilities: raw }), {}), 'assigned'), [false, false],
      'a non-row `responsibilities` value (' + String(raw) + ') means no rows');
  }
});

test('a settings URL is validated: no credentials, no javascript:, no untrusted redirect, always #machines', () => {
  assert.equal(P.safeSettingsUrl({ url: 'javascript:alert(1)' }, {}), '');
  assert.equal(P.safeSettingsUrl({ url: 'http://user:pass@192.0.2.9:3456/' }, {}), '');
  // A query string (the likeliest place for a token) is dropped rather than copied to another origin.
  assert.equal(P.safeSettingsUrl({ url: 'http://192.0.2.9:3456/?token=secret' }, {}), 'http://192.0.2.9:3456/#machines');
  assert.equal(P.safeSettingsUrl({ url: 'http://192.0.2.9:3456/' }, { trustedOrigins: ['http://192.0.2.10:3456'] }), '');
  const safe = P.safeSettingsUrl({ url: 'http://192.0.2.9:3456/setup' }, { trustedOrigins: ['http://192.0.2.9:3456'] });
  assert.equal(safe, 'http://192.0.2.9:3456/setup#machines');
  assert.equal(safe.indexOf('token'), -1);
  assert.equal(P.safeSettingsUrl({ publicOrigin: 'https://box-a.invalid' }, {}), 'https://box-a.invalid/#machines');
});

test('every injected label and id is escaped in the card section', () => {
  const hostile = machineRow('box-<img src=x onerror=alert(1)>', hubBlock({ coordinatorIds: ['"><script>bad()</script>'] }), {
    displayName: '<script>alert("nick")</script>',
  });
  const html = P.cardHtml(P.normalize(hostile.hub, { now: NOW }), { instanceId: hostile.instanceId, name: hostile.displayName, now: NOW });
  assert.equal(/<script/i.test(html), false);
  assert.equal(/<img/i.test(html), false);
  assert.match(html, /&lt;script&gt;/);
});

test('the owner-channel failure explains the refusal and offers only a safe settings link', () => {
  const failure = P.channelFailure('owner_channel_required', {});
  assert.match(failure.title, /Owner channel unavailable/);
  assert.match(failure.detail, /loopback/);
  const html = P.channelHtml(failure, 'http://192.0.2.9:3456/#machines');
  assert.match(html, /http:\/\/192\.0\.2\.9:3456\/#machines/);
  assert.equal(/token=/.test(html), false);
  assert.match(P.channelFailure('machine_unreachable', {}).title, /could not be reached/);
});

test('the phone and the desktop produce the same presenter output for the same canonical row', () => {
  const row = machineRow('box-a', hubBlock({ observed: { state: 'degraded', ready: false, reason: 'coordinator missing', observedAt: NOW } }));
  const view = P.normalize(row.hub, { now: NOW });
  const desktopHtml = P.cardHtml(view, { instanceId: 'box-a', name: 'box-a', now: NOW });
  const phoneHtml = P.cardHtml(P.normalize(JSON.parse(JSON.stringify(row.hub)), { now: NOW }), { instanceId: 'box-a', name: 'box-a', now: NOW });
  assert.equal(desktopHtml, phoneHtml);
  // The pill is the STATUS SENTENCE — never the internal state word.
  assert.match(desktopHtml, /machine-hub-pill[^>]*>coordinator missing</);
  assert.equal(/Degraded/.test(desktopHtml), false, 'the internal state word left the face');
  assert.match(desktopHtml, /coordinator missing/);
});

// ── the controller ──────────────────────────────────────────────────────────────────────────────

test('acceptMachines caches the batch facts and hands the SAME rows back', () => {
  const doc = makeDom();
  const record = adapterFor(doc, () => ({ ok: true, status: 200, data: {} }));
  const controller = controllerFor('desktop', record);
  const rows = [machineRow('box-a', hubBlock({}))];
  const returned = controller.acceptMachines(listData(rows), record.adapter);
  assert.equal(returned, rows);
  assert.equal(controller.state().selfHub.population.poolId, 'abcdefghijkl');
  assert.equal(controller.state().selfInstanceId, 'hub-1');
  assert.equal(record.calls.length, 0);
});

test('paint appends ONE role section per card, mounts NO setup-toolbar host, and a second paint adds none', () => {
  const doc = makeDom();
  const record = adapterFor(doc, () => ({ ok: true, status: 200, data: {} }));
  const controller = controllerFor('desktop', record);
  const panel = makePanel(doc, ['box-a', 'box-b']);
  // machine-pool-shared.js renders its access block INSIDE the card as `<div data-machine-id>` (the
  // SAME id, with its own controls). Those nested nodes are not cards and must never be painted.
  const firstCard = panel.querySelectorAll('[data-machine-id]')[0];
  const accessBlock = doc.createElement('div');
  accessBlock.className = 'machine-access-block';
  accessBlock.setAttribute('data-machine-id', 'box-a');
  const accessControl = doc.createElement('button');
  accessControl.setAttribute('id', 'machine-access-trust-box-a');
  accessBlock.appendChild(accessControl);
  firstCard.appendChild(accessBlock);
  controller.acceptMachines(listData([machineRow('box-a', hubBlock({})), machineRow('box-b', undefined)]), record.adapter);
  controller.paint(panel, record.adapter);
  controller.paint(panel, record.adapter);
  const hosts = panel.querySelectorAll('.machine-hub-host');
  assert.equal(hosts.length, 2, 'only the two real ARTICLE cards get a role section');
  // The bottom "Fleet traffic setup" toolbar is not mounted any more — its form is the
  // Fleet settings section, which the desktop page renders itself.
  assert.equal(panel.querySelectorAll('.machine-hub-setup-host').length, 0);
  assert.equal((hosts[0].innerHTML.match(/data-machine-hub-role=/g) || []).length, 1);
  assert.equal((hosts[1].innerHTML.match(/data-machine-hub-role=/g) || []).length, 1);
  const card = panel.querySelectorAll('[data-machine-id]')[0];
  assert.equal(card, firstCard);
  assert.equal(card.querySelectorAll('.machine-hub-host').length, 1, 'a repaint replaces the ONE section, never appends a second');
  assert.equal(accessBlock.querySelectorAll('.machine-hub-host').length, 0, 'the nested access block inside the card gets NO role host');
  assert.equal(accessBlock.innerHTML, '', 'the nested access block is left exactly as the page rendered it');
  assert.equal(accessBlock.querySelectorAll('[data-machine-hub-role]').length, 0);
  assert.equal(record.calls.length, 0, 'repeated paint with no pending operation performs ZERO network reads');
  assert.equal(doc.__ctmMachineHubClickBound, true);
  assert.equal(doc.__ctmMachineHubKeyBound, true);
});

test('role dialog: preflight -> confirm sends the exact CAS body, and 202 is pending, never ready', async () => {
  const doc = makeDom();
  const answers = {
    '/api/hub-role/preflight': { ok: true, status: 200, data: { ok: true, preflightId: 'pf-1', channel: { kind: 'self' }, effects: { activeViewers: 2, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false } } },
    '/api/hub-role': { ok: true, status: 202, data: { ok: true, operation: { requestId: 'r-1', state: 'promoting' }, role: { enabled: true } } },
    '/api/hub-role/operations/r-1': { ok: true, status: 200, data: { ok: true, operation: { requestId: 'r-1', state: 'promoting' } } },
  };
  const record = adapterFor(doc, (p) => answers[p] || { ok: false, status: 404, data: { ok: false, code: 'unknown' } });
  const controller = controllerFor('desktop', record);
  const panel = makePanel(doc, ['hub-1']);
  // The canonical batch carries self ONLY in selfHub, so this box-role fixture must make the
  // canonical selfHub block the disabled one — self never reads a peer row.
  controller.acceptMachines(listData(
    [machineRow('hub-1', hubBlock({ configured: false, enabled: false }))],
    selfHub({ hub: hubBlock({ configured: false, enabled: false, revision: 3 }) })
  ), record.adapter);
  controller.paint(panel, record.adapter);
  const dialog = controller.openRoleDialog('hub-1', null);
  // The dialog now walks ALL THREE history radios, so focus opens on the FIRST control
  // in visual order (Existing copies), not on the selected one.
  assert.equal(dialog.focusedId, 'machine-hub-field-history-existing');
  assert.equal(controller.state().dialog.confirmEnabled, false);
  await controller.runPreflight();
  const preflightBody = record.calls[0].options.body;
  assert.deepEqual(plain(preflightBody), { enabled: true, historyMode: 'on-demand', expectedRevision: 3 });
  assert.equal(controller.state().dialog.preflightId, 'pf-1');
  assert.equal(controller.state().dialog.confirmEnabled, true);
  await controller.confirmRole();
  const put = record.calls.filter((call) => call.options.method === 'PUT')[0];
  assert.equal(put.path, '/api/hub-role');
  assert.equal(put.options.body.preflightId, 'pf-1');
  assert.equal(put.options.body.expectedRevision, 3);
  assert.match(put.options.body.requestId, /^hubreq-\d+-/);
  assert.equal(controller.state().dialog.step, 'pending');
  // The Save hides Confirm, so it is also inert — Tab can never land on an invisible control.
  assert.equal(controller.state().dialog.confirmEnabled, false);
  assert.match(controller.state().operations[put.options.body.requestId].state, /promoting/);
  assert.equal(controller.state().operations[put.options.body.requestId].terminal, false);
});

test('a retried confirm keeps the SAME request id, so the target replays instead of minting a second intent', async () => {
  const doc = makeDom();
  const record = adapterFor(doc, (p) => {
    if (p === '/api/hub-role/preflight') return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-2', effects: {} } };
    if (p === '/api/hub-role') return { ok: true, status: 202, data: { ok: true, operation: { requestId: 'r-2', state: 'promoting' } } };
    return { ok: true, status: 200, data: { ok: true, operation: { requestId: 'r-2', state: 'promoting' } } };
  });
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('hub-1', hubBlock({}))]), record.adapter);
  controller.openRoleDialog('hub-1', null);
  await controller.runPreflight();
  await controller.confirmRole();
  await controller.confirmRole();
  const puts = record.calls.filter((call) => call.options.method === 'PUT');
  assert.equal(puts.length, 2);
  assert.equal(puts[0].options.body.requestId, puts[1].options.body.requestId);
});

test('an ambiguous answer reads the operation by request id instead of sending a second intent', async () => {
  const doc = makeDom();
  const record = adapterFor(doc, (p) => {
    if (p === '/api/hub-role/preflight') return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-4', effects: {} } };
    if (p === '/api/hub-role') return { ok: false, status: 0, data: null };
    return { ok: true, status: 200, data: { ok: true, operation: { requestId: 'r-4', state: 'promoting' } } };
  });
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('hub-1', hubBlock({}))]), record.adapter);
  controller.openRoleDialog('hub-1', null);
  await controller.runPreflight();
  await controller.confirmRole();
  const puts = record.calls.filter((call) => call.options.method === 'PUT');
  assert.equal(puts.length, 1, 'no second intent is ever issued');
  const reads = record.calls.filter((call) => call.path.indexOf('/operations/') !== -1);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].path, '/api/hub-role/operations/' + puts[0].options.body.requestId);
});

test('a loopback-only refusal shows the named channel problem and a token-free settings link, and disables confirm', async () => {
  const doc = makeDom();
  const record = adapterFor(doc, () => ({
    ok: false,
    status: 403,
    data: { ok: false, code: 'owner_channel_required', settingsUrl: 'http://192.0.2.9:3456/?token=stolen' },
  }));
  const controller = controllerFor('phone', record);
  controller.acceptMachines(listData([machineRow('box-a', hubBlock({ enabled: false }))]), record.adapter);
  const panel = makePanel(doc, ['box-a']);
  controller.paint(panel, record.adapter);
  const dialog = controller.openRoleDialog('box-a', null);
  await controller.runPreflight();
  assert.equal(controller.state().dialog.confirmEnabled, false);
  assert.match(controller.state().dialog.status, /Owner channel unavailable/);
  const html = controller.state().dialog.effectsHtml;
  assert.equal(/token=/.test(html), false);
  assert.match(dialog.overlay.innerHTML, /data-machine-hub-action="confirm"/);
});

test('a blocked demotion shows the responsibility names, sends no PUT, and never closes viewers', async () => {
  const doc = makeDom();
  const record = adapterFor(doc, () => ({
    ok: false,
    status: 409,
    data: {
      ok: false,
      code: 'coordinator_assignment_required',
      coordinatorBlockers: [{ name: 'memory-home', assigneeInstanceId: 'box-a', revision: 2 }],
    },
  }));
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('box-a', hubBlock({ enabled: true }))]), record.adapter);
  controller.openRoleDialog('box-a', null);
  const sent = await controller.runPreflight();
  assert.equal(sent, false);
  assert.equal(record.calls.filter((call) => call.options.method === 'PUT').length, 0);
  assert.match(controller.state().dialog.effectsHtml, /memory-home \(box-a\)/);
  assert.match(controller.state().dialog.effectsHtml, /does not close viewers/);
  assert.equal(controller.state().dialog.confirmEnabled, false);
});

test('pending reads are coalesced: one in-flight read per operation, and none when nothing is pending', async () => {
  const doc = makeDom();
  const calls = [];
  const gates = [];
  const operationRead = () => ({ ok: true, status: 200, data: { ok: true, operation: { requestId: 'r-5', state: 'promoting' } } });
  const adapter = {
    document: doc,
    refresh: function () { return Promise.resolve(true); },
    request: function (requestPath, options) {
      calls.push({ path: requestPath, options: options || {} });
      if (requestPath.indexOf('/operations/') !== -1) {
        // The pending read is HELD so the test can prove a paint while it is in flight adds nothing.
        const gate = {};
        gates.push(gate);
        return new Promise(function (resolve) { gate.resolve = resolve; });
      }
      if (requestPath === '/api/hub-role/preflight') return Promise.resolve({ ok: true, status: 200, data: { ok: true, preflightId: 'pf-5', effects: {} } });
      return Promise.resolve({ ok: true, status: 202, data: { ok: true, operation: { requestId: 'r-5', state: 'promoting' } } });
    },
  };
  const opReads = () => calls.filter((call) => call.path.indexOf('/operations/') !== -1).length;
  PAGE.machineHubControlsReset();
  const controller = PAGE.machineHubControlsCreate({ kind: 'desktop', document: doc, now: function () { return NOW; }, request: adapter.request, refresh: adapter.refresh });
  const panel = makePanel(doc, ['hub-1']);
  controller.acceptMachines(listData([machineRow('hub-1', hubBlock({}))]), adapter);
  controller.paint(panel, adapter);
  assert.equal(opReads(), 0, 'nothing pending means ZERO reads, however often the page repaints');
  controller.openRoleDialog('hub-1', null);
  await controller.runPreflight();
  const confirming = controller.confirmRole(); // the ONE immediate read the 202 answer allows
  await flushMicrotasks();
  assert.equal(opReads(), 1);
  controller.paint(panel, adapter); // in-flight at the time paint runs: coalesced
  controller.paint(panel, adapter);
  await flushMicrotasks();
  assert.equal(opReads(), 1, 'a paint while a read is in flight issues none of its own');
  gates[0].resolve(operationRead());
  await confirming;
  await flushMicrotasks();
  controller.paint(panel, adapter); // the previous read settled -> exactly one more
  await flushMicrotasks();
  assert.equal(opReads(), 2, 'a settled read lets exactly ONE more read through');
  assert.equal(controller.pendingOperations().length, 1);
});

test('the terminal operation states stop the reads, and a durable degraded does not', () => {
  assert.equal(P.operationView({ state: 'ready' }).terminal, true);
  assert.equal(P.operationView({ state: 'box' }).terminal, true);
  assert.equal(P.operationView({ state: 'failed' }).terminal, true);
  assert.equal(P.operationView({ state: 'degraded' }).terminal, false);
  assert.equal(P.operationView({ state: 'degraded' }).durableDegraded, true);
  assert.equal(P.operationView({ state: 'promoting' }).terminal, false);
});

test('Escape restores focus to the opener; Tab skips a disabled Confirm, wraps, and includes it once a preview enables it', async () => {
  const doc = makeDom();
  const record = adapterFor(doc, (p) => (p === '/api/hub-role/preflight'
    ? { ok: true, status: 200, data: { ok: true, preflightId: 'pf-tab', effects: {} } }
    : { ok: true, status: 200, data: {} }));
  const controller = controllerFor('desktop', record);
  const panel = makePanel(doc, ['hub-1']);
  controller.acceptMachines(listData([machineRow('hub-1', hubBlock({}))]), record.adapter);
  controller.paint(panel, record.adapter);
  // The real opener is a card button; the delegated click handler installed once on the document
  // is what routes it, exactly as it does in the browser.
  const opener = doc.createElement('button');
  opener.setAttribute('data-machine-hub-action', 'role');
  opener.setAttribute('data-machine-hub-machine', 'hub-1');
  panel.appendChild(opener);
  opener.dispatchEvent({ type: 'click' });
  assert.ok(controller.dialog(), 'the delegated click opened the role dialog');
  // Focus opens on the FIRST history radio in visual order — the walk now reaches all
  // three of them, not only the SELECTED one.
  assert.equal(controller.dialog().focusedId, 'machine-hub-field-history-existing');
  controller.onDocumentKeydown({ key: 'Tab' });
  assert.equal(controller.dialog().focusedId, 'machine-hub-field-history-on-demand');
  controller.onDocumentKeydown({ key: 'Tab' });
  assert.equal(controller.dialog().focusedId, 'machine-hub-field-history-offline');
  // The extra-copy acknowledgement is HIDDEN while On demand is selected, so it is not a stop —
  // and the LOCAL-ONLY acknowledgement, rendered for this demotion, is the next one.
  controller.onDocumentKeydown({ key: 'Tab' });
  assert.equal(controller.dialog().focusedId, 'machine-hub-field-local-ack');
  // Confirm starts DISABLED, so it is NOT a tab stop: focusing a disabled node is a silent no-op,
  // which stalled the real browser run on the same control. The trap walks only focusable stops.
  const cycle = [];
  for (let i = 0; i < 4; i += 1) {
    controller.onDocumentKeydown({ key: 'Tab' });
    cycle.push(controller.dialog().focusedId);
  }
  assert.deepEqual(plain(cycle), [
    'machine-hub-action-preflight',
    'machine-hub-action-reload',
    'machine-hub-action-cancel',
    'machine-hub-field-history-existing',
  ]);
  assert.equal(cycle.includes('machine-hub-action-confirm'), false, 'a disabled Confirm is never a tab stop');
  controller.onDocumentKeydown({ key: 'Tab', shiftKey: true });
  assert.equal(controller.dialog().focusedId, 'machine-hub-action-cancel');

  // Nothing has been sent yet, so the control is still disabled ...
  assert.equal(controller.dialog().confirmEnabled, false);
  // ... and only a real preview makes it eligible (never before one). From Cancel, forward walks the
  // three radios and the local ack again before reaching the now-enabled Confirm.
  assert.equal(await controller.runPreflight(), true);
  assert.equal(controller.dialog().confirmEnabled, true);
  for (let i = 0; i < 4; i += 1) controller.onDocumentKeydown({ key: 'Tab' });
  assert.equal(controller.dialog().focusedId, 'machine-hub-field-local-ack');
  controller.onDocumentKeydown({ key: 'Tab' });
  assert.equal(controller.dialog().focusedId, 'machine-hub-action-confirm', 'an enabled Confirm IS a tab stop');
  controller.onDocumentKeydown({ key: 'Tab', shiftKey: true });
  assert.equal(controller.dialog().focusedId, 'machine-hub-field-local-ack');
  controller.onDocumentKeydown({ key: 'Escape' });
  assert.equal(controller.dialog(), null);
  assert.equal(opener.focused, true);
});

test('a repaint while the dialog is open re-targets focus to the LIVE trigger, never the detached opener', () => {
  const doc = makeDom();
  const record = adapterFor(doc, () => ({ ok: true, status: 200, data: {} }));
  const controller = controllerFor('desktop', record);
  const panel = makePanel(doc, ['hub-1']);
  controller.acceptMachines(listData([machineRow('hub-1', hubBlock({}))]), record.adapter);
  controller.paint(panel, record.adapter);

  const trigger = (action) => {
    const node = doc.createElement('button');
    node.setAttribute('data-machine-hub-action', action);
    node.setAttribute('data-machine-hub-machine', 'hub-1');
    panel.appendChild(node);
    return node;
  };

  // The page repaints its card markup while the dialog is open: the captured opener is detached and
  // an identical LIVE trigger for the same action+machine now sits in the panel.
  const detached = trigger('role');
  detached.dispatchEvent({ type: 'click' });
  assert.ok(controller.dialog(), 'the delegated click opened the role dialog');
  panel.removeChild(detached);
  const live = trigger('role');
  controller.onDocumentKeydown({ key: 'Escape' });
  assert.equal(controller.dialog(), null);
  assert.equal(detached.focused, false, 'a detached opener is never focused');
  assert.equal(live.focused, true, 'focus lands on the current trigger for the same action+machine');

  // The whole card is gone (no role trigger for hub-1 anywhere): focus still lands on a control
  // that IS in the document rather than on the removed node.
  panel.removeChild(live);
  const gone = trigger('role');
  gone.dispatchEvent({ type: 'click' });
  assert.ok(controller.dialog());
  panel.removeChild(gone);
  const elsewhere = trigger('config');
  controller.onDocumentKeydown({ key: 'Escape' });
  assert.equal(gone.focused, false, 'the removed opener is never focused');
  assert.equal(elsewhere.focused, true, 'focus falls back to an existing hub control in the panel');
});

test('the preflight preview shows viewers, pending requests, alternates and the channel before any commit', async () => {
  const doc = makeDom();
  const record = adapterFor(doc, (p) => {
    // box-a is a REMOTE row, so every call goes through the owner-channel orchestrator path — a local
    // `/api/hub-role/preflight` answer here would mean the UI targeted the wrong machine.
    if (p === '/api/machines/box-a/hub-role/preflight') {
      return {
        ok: true,
        status: 200,
        data: {
          ok: true,
          preflightId: 'pf-6',
          setupRequired: false,
          channel: { kind: 'self' },
          effects: { activeViewers: 3, pendingRequests: 1, alternateHubs: [{ instanceId: 'hub-2', label: 'hub-2' }], coordinatorBlockers: [], effectsUnknown: false },
        },
      };
    }
    if (p === '/api/machines/box-a/hub-role') return { ok: true, status: 202, data: { ok: true, operation: { requestId: 'r-6', state: 'draining' } } };
    // The commit id is minted client-side, so the operation read is matched by PREFIX, not a literal.
    if (p.indexOf('/api/machines/box-a/hub-role/operations/') === 0) return { ok: true, status: 200, data: { ok: true, operation: { requestId: 'r-6', state: 'draining' } } };
    return { ok: false, status: 404, data: { ok: false, code: 'unexpected_path', path: p } };
  });
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('box-a', hubBlock({}))]), record.adapter);
  controller.openRoleDialog('box-a', null);
  await controller.runPreflight();
  assert.equal(record.calls[0].path, '/api/machines/box-a/hub-role/preflight', 'the preview targets the ONE selected remote machine');
  assert.equal(record.calls[0].options.body.expectedRevision, 3);
  const html = controller.state().dialog.effectsHtml;
  // box-a is already a hub, so this dialog is a DEMOTION: all four rows are shown (a promotion
  // drops only the other-hub/blocker rows).
  assert.match(html, /People viewing this machine now/);
  assert.match(html, /Requests in flight/);
  assert.match(html, /hub-2/);
  assert.equal(/Channel:/.test(html), false, 'the internal "Channel:" line is deleted');
  await controller.confirmRole();
  assert.equal(record.calls.filter((call) => call.options.method === 'PUT')[0].path, '/api/machines/box-a/hub-role');
  // The 202 status names the outcome in the user's terms, then the operation's own state (the
  // target's read) rides after it. box-a was already a hub, so this dialog is a DEMOTION.
  assert.match(controller.dialog().status, /^Saved — box-a is now a box\./);
  // The operation line reads in plain words too.
  assert.match(controller.dialog().status, /Stopping being an access hub…/);
});

test('the offline acknowledgement is unchecked by default and blocks an offline preview until it is ticked', async () => {
  const doc = makeDom();
  const record = adapterFor(doc, () => ({ ok: true, status: 200, data: { ok: true, preflightId: 'pf-7', effects: {} } }));
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('hub-1', hubBlock({ historyMode: 'on-demand' }))]), record.adapter);
  const dialog = controller.openRoleDialog('hub-1', null);
  const offlineInput = /<input type="checkbox"[^>]*data-machine-hub-ack="offline"/.test(dialog.overlay.innerHTML);
  assert.equal(offlineInput, true);
  assert.equal(/data-machine-hub-ack="offline"[^>]*checked/.test(dialog.overlay.innerHTML), false);
  controller.setDialogIntent({ historyMode: 'offline', offlineAck: false });
  assert.equal(await controller.runPreflight(), false);
  assert.match(controller.dialog().status, /offline acknowledgement/);
  assert.equal(record.calls.length, 0);
  controller.setDialogIntent({ offlineAck: true });
  assert.equal(await controller.runPreflight(), true);
  assert.equal(record.calls[0].options.body.historyMode, 'offline');
});

// The population-config dialog is
// deleted, so its one live half — the EXACT `population-configuration.set` body builder the Fleet
// settings section posts through (fleet-settings-view.js:508) — is pinned DIRECTLY. The dialog used
// to feed it `primary: 'hub-1' / standby: 'box-a'` through the intent seam; the same two ids are
// passed explicitly here, so the contract body is asserted without a dialog to drive.
test('the population builder sends the exact contract body, naming at most two coordinators and no secret', () => {
  const doc = makeDom();
  const record = adapterFor(doc, () => ({ ok: true, status: 200, data: { ok: true, configured: true, revision: 5 } }));
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('box-a', hubBlock({})), machineRow('box-b', hubBlock({}))]), record.adapter);
  const body = controller.configRequestBody(['hub-1', 'box-a']);
  assert.equal(body.ok, true);
  assert.equal(body.expectedRevision, 4);
  assert.equal(body.assignment.poolId, 'abcdefghijkl');
  assert.deepEqual(plain(body.assignment.coordinatorIds), ['hub-1', 'box-a']);
  assert.equal(body.assignment.authorityId, 'cfg-authority-1', 'an unchanged choice preserves the existing authority label');
  assert.equal(body.assignment.revision, 2, 'and the assignment revision it already carried');
  assert.match(body.fingerprint, /^cfg-[0-9a-f]{8}$/);
  assert.equal(/token/.test(JSON.stringify(body.assignment)), false);
  assert.equal(P.configCopyText(body.assignment).indexOf('token'), -1);
  assert.equal(record.calls.length, 0, 'building the body is pure — the Fleet settings caller owns the write');
});

// After the redesign NO page emits the population-config or the
// responsibilities dialog actions (both fleet bars map their open-config control to the Fleet settings
// section), so the controller publishes neither dialog any more — it keeps the ONE live population
// builder they used to own. The assertion is the controller's EXACT key set, so it is an absence test
// that cannot rot: any member coming back fails it without this file having to name one.
test('the controller publishes the live surface only — no config or responsibilities dialog API', () => {
  const doc = makeDom();
  const controller = PAGE.machineHubControlsFor('desktop', {
    document: doc,
    now: function () { return NOW; },
    request: function () { return Promise.resolve({ ok: true, status: 200, data: {} }); },
    refresh: function () { return Promise.resolve(true); },
  });
  try {
    assert.deepEqual(plain(Object.keys(controller).sort()), [
      'acceptMachines', 'bindOnce', 'closeDialog', 'configRequestBody', 'confirmRole', 'dialog',
      'dialogHistoryMode', 'dialogIntent', 'hubViewFor', 'kind', 'machineFor', 'onDocumentKeydown',
      'openHistoryDialog', 'openRoleDialog', 'paint', 'pendingOperations', 'readOperation',
      'reloadDialogFacts', 'resumeOperations', 'runPreflight', 'saveHistorySetting', 'setDialogIntent',
      'state',
    ]);
    assert.equal(typeof controller.configRequestBody, 'function', 'the ONE live population builder stays');
    assert.equal(typeof controller.openRoleDialog, 'function', 'and the role dialog is untouched');
    assert.equal(typeof controller.openHistoryDialog, 'function', 'and so is the history dialog');
  } finally {
    PAGE.machineHubControlsReset();
  }
});

/**
 * The phone's REAL private api (public/m/app.js) shape: it RESOLVES the raw JSON body and THROWS
 * `{status, payload}` for a non-2xx. A raw `{ok:true, preflightId, effects}` must reach the dialog as
 * data — reading it as a desktop `{ok,status,data}` wrapper would null the payload on every action.
 */
function phoneRawAdapter(doc, handler) {
  const calls = [];
  return {
    calls,
    adapter: {
      document: doc,
      request: function (requestPath, options) {
        calls.push({ path: requestPath, options: options || {} });
        return Promise.resolve().then(function () { return handler(requestPath, options || {}); });
      },
      refresh: function () { return Promise.resolve(true); },
    },
  };
}

test('the phone raw adapter and the desktop wrapped adapter both answer with the same typed response', async () => {
  const phoneDoc = makeDom();
  const raw = phoneRawAdapter(phoneDoc, (p) => {
    if (p === '/api/hub-role/preflight') throw Object.assign(new Error('refused'), { status: 403, payload: { ok: false, code: 'owner_channel_required' } });
    return { ok: true, operation: { requestId: 'r-9', state: 'promoting' } };
  });
  PAGE.machineHubControlsReset();
  const phone = PAGE.machineHubControlsCreate({ kind: 'phone', document: phoneDoc, now: function () { return NOW; }, request: raw.adapter.request, refresh: raw.adapter.refresh });
  phone.acceptMachines(listData([machineRow('hub-1', hubBlock({}))]), raw.adapter);
  const phonePanel = makePanel(phoneDoc, ['hub-1']);
  phone.paint(phonePanel, raw.adapter);
  phone.openRoleDialog('hub-1', null);
  assert.equal(await phone.runPreflight(), false);
  assert.match(phone.dialog().status, /Owner channel unavailable/);
  assert.equal(phone.dialog().confirmEnabled, false);

  const desktopDoc = makeDom();
  const wrapped = adapterFor(desktopDoc, () => ({ ok: true, status: 200, data: { ok: true, preflightId: 'pf-9', effects: {} } }));
  const desktop = controllerFor('desktop', wrapped);
  desktop.acceptMachines(listData([machineRow('hub-1', hubBlock({}))]), wrapped.adapter);
  desktop.openRoleDialog('hub-1', null);
  assert.equal(await desktop.runPreflight(), true);
  assert.equal(desktop.state().dialog.preflightId, 'pf-9');
});

test('a phone raw ok:true preflight keeps its payload, so preview, effects and confirm all work', async () => {
  const doc = makeDom();
  const raw = phoneRawAdapter(doc, () => ({
    ok: true,
    preflightId: 'pf-raw-1',
    setupRequired: false,
    channel: { kind: 'self' },
    effects: { activeViewers: 4, pendingRequests: 0, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false },
  }));
  PAGE.machineHubControlsReset();
  const phone = PAGE.machineHubControlsCreate({ kind: 'phone', document: doc, now: function () { return NOW; }, request: raw.adapter.request, refresh: raw.adapter.refresh });
  phone.acceptMachines(listData([machineRow('hub-1', hubBlock({}))]), raw.adapter);
  phone.paint(makePanel(doc, ['hub-1']), raw.adapter);
  phone.openRoleDialog('hub-1', null);
  assert.equal(await phone.runPreflight(), true);
  assert.equal(phone.dialog().preflightId, 'pf-raw-1', 'the raw preflightId survives the adapter wrap');
  assert.equal(phone.dialog().confirmEnabled, true);
  assert.match(phone.state().dialog.effectsHtml, /People viewing this machine now/);
  assert.match(phone.state().dialog.effectsHtml, /4/);
});

test('a phone raw 202 role commit reply registers the operation as PENDING and reads it back', async () => {
  const doc = makeDom();
  const raw = phoneRawAdapter(doc, (p) => {
    if (p === '/api/hub-role/preflight') return { ok: true, preflightId: 'pf-raw-2', effects: {} };
    if (p === '/api/hub-role') return { ok: true, operation: { requestId: 'r-raw-2', state: 'promoting' } };
    return { ok: true, operation: { requestId: 'r-raw-2', state: 'degraded', reason: 'no shared memory home' } };
  });
  PAGE.machineHubControlsReset();
  const phone = PAGE.machineHubControlsCreate({ kind: 'phone', document: doc, now: function () { return NOW; }, request: raw.adapter.request, refresh: raw.adapter.refresh });
  phone.acceptMachines(listData([machineRow('hub-1', hubBlock({}))]), raw.adapter);
  phone.openRoleDialog('hub-1', null);
  await phone.runPreflight();
  await phone.confirmRole();
  const put = raw.calls.filter((call) => call.options.method === 'PUT')[0];
  assert.equal(put.options.body.preflightId, 'pf-raw-2');
  const pending = phone.state().operations[put.options.body.requestId];
  assert.equal(pending.terminal, false, 'a durable degraded reply is not terminal');
  assert.equal(pending.state, 'degraded');
  assert.equal(raw.calls.filter((call) => call.path.indexOf('/operations/') !== -1).length, 1, 'the one immediate read is the raw operation GET');
});

test('a phone raw 409 stale reply refuses visibly, reloads the facts, and never re-previews on its own', async () => {
  const doc = makeDom();
  let preflights = 0;
  let refreshes = 0;
  const raw = phoneRawAdapter(doc, (p) => {
    if (p === '/api/hub-role/preflight') {
      preflights += 1;
      return { ok: true, preflightId: 'pf-raw-' + preflights, effects: {} };
    }
    throw Object.assign(new Error('stale'), { status: 409, payload: { ok: false, code: 'role_revision_conflict', currentRevision: 9 } });
  });
  raw.adapter.refresh = function () { refreshes += 1; return Promise.resolve(true); };
  PAGE.machineHubControlsReset();
  const phone = PAGE.machineHubControlsCreate({ kind: 'phone', document: doc, now: function () { return NOW; }, request: raw.adapter.request, refresh: raw.adapter.refresh });
  phone.acceptMachines(listData([machineRow('hub-1', hubBlock({}))]), raw.adapter);
  phone.openRoleDialog('hub-1', null);
  await phone.runPreflight();
  assert.equal(await phone.confirmRole(), false);
  assert.equal(raw.calls.filter((call) => call.options.method === 'PUT').length, 1, 'a stale reply never auto-commits');
  assert.equal(refreshes, 1);
  assert.equal(preflights, 1, 'a stale fact never auto-re-previews — the user clicks Preview again');
  assert.equal(phone.dialog().step, 'stale');
  assert.equal(phone.dialog().status, PAGE.MACHINE_HUB_PRESENTER.STALE_TEXT.role_revision_conflict);
  assert.equal(phone.dialog().confirmEnabled, false);
});

// ── the page seams ─────────────────────────────────────────────────────────────────────────────

test('both pages load the two modules before their parent, the shared stylesheet owns the hub CSS, and the shell precaches them', () => {
  // The ORDER is asserted on the real <script src>/<link href> tags, never on the first textual
  // mention of a path — both pages also NAME those files inside HTML comments above the tag list.
  const tagAt = (html, tag) => html.indexOf(tag);
  const desktopPresenter = tagAt(INDEX_SRC, '<script src="js/machine-hub-presenter.js');
  const desktopControls = tagAt(INDEX_SRC, '<script src="js/machine-hub-controls.js');
  const desktopPage = tagAt(INDEX_SRC, '<script src="js/app/machines-page.js');
  assert.ok(desktopPresenter > 0, 'desktop loads the presenter as a script tag');
  assert.ok(desktopControls > 0, 'desktop loads the controller as a script tag');
  assert.ok(desktopPage > 0, 'desktop loads its parent as a script tag');
  assert.ok(desktopPresenter < desktopControls, 'presenter before controller');
  assert.ok(desktopControls < desktopPage, 'both modules before the desktop parent');

  const phonePresenter = tagAt(PHONE_INDEX_SRC, '<script src="/js/machine-hub-presenter.js');
  const phoneControls = tagAt(PHONE_INDEX_SRC, '<script src="/js/machine-hub-controls.js');
  const phonePage = tagAt(PHONE_INDEX_SRC, '<script src="/m/machines.js');
  assert.ok(phonePresenter > 0 && phonePage > 0);
  assert.ok(phonePresenter < phoneControls, 'presenter before controller (phone)');
  assert.ok(phoneControls < phonePage, 'both modules before the phone parent');

  // The hub styles are NOT a standalone <link> on either page any more: both pages load the shared
  // machine-access.css, which @imports the hub stylesheet exactly once, and the phone shell precaches
  // that same EXACT (unversioned) import URL. Each script tag appears exactly once.
  assert.ok(tagAt(INDEX_SRC, '<link rel="stylesheet" href="/css/machine-access.css') > 0, 'desktop loads the shared stylesheet');
  assert.ok(tagAt(PHONE_INDEX_SRC, '<link rel="stylesheet" href="/css/machine-access.css') > 0, 'phone loads the shared stylesheet');
  assert.equal((INDEX_SRC.match(/<link[^>]*machine-hub\.css/g) || []).length, 0, 'no duplicate hub stylesheet link (desktop)');
  assert.equal((PHONE_INDEX_SRC.match(/<link[^>]*machine-hub\.css/g) || []).length, 0, 'no duplicate hub stylesheet link (phone)');
  assert.equal((ACCESS_CSS_SRC.match(/@import\s+url\('\/css\/machine-hub\.css'\)/g) || []).length, 1,
    'the shared stylesheet imports the hub stylesheet exactly once');
  assert.equal((INDEX_SRC.match(/<script src="js\/machine-hub-presenter\.js/g) || []).length, 1);
  assert.equal((INDEX_SRC.match(/<script src="js\/machine-hub-controls\.js/g) || []).length, 1);
  assert.equal((PHONE_INDEX_SRC.match(/<script src="\/js\/machine-hub-presenter\.js/g) || []).length, 1);
  assert.equal((PHONE_INDEX_SRC.match(/<script src="\/js\/machine-hub-controls\.js/g) || []).length, 1);

  assert.ok(SW_SRC.indexOf("'/js/machine-hub-presenter.js?v=") > 0, 'the offline shell precaches the presenter');
  assert.ok(SW_SRC.indexOf("'/js/machine-hub-controls.js?v=") > 0, 'the offline shell precaches the controller');
  assert.ok(SW_SRC.indexOf("'/css/machine-hub.css',") > 0, 'the offline shell precaches the exact @import URL');
  assert.equal(SW_SRC.indexOf("'/css/machine-hub.css?v="), -1, 'the precached hub URL stays unversioned, matching the import');
});

test('the parent hooks are guarded and preserve the legacy assignment when the modules are absent', () => {
  assert.equal(DESKTOP_PAGE_SRC.split('typeof machineHubControlsAccept === \'function\'').length - 1, 2);
  assert.match(DESKTOP_PAGE_SRC, /typeof machineHubControlsPaint === 'function'/);
  assert.match(DESKTOP_PAGE_SRC, /_machinesPageState\.machines = \(typeof machineHubControlsAccept/);
  assert.match(DESKTOP_PAGE_SRC, /: \(\(list\.data && Array\.isArray\(list\.data\.machines\)\) \? list\.data\.machines : \[\]\)/);
  assert.match(PHONE_PAGE_SRC, /state\.machines = \(typeof machineHubControlsAccept === 'function'\)/);
  assert.match(PHONE_PAGE_SRC, /typeof machineHubControlsPaint === 'function'/);
  assert.match(PHONE_PAGE_SRC, /: \(Array\.isArray\(list\.machines\) \? list\.machines\.filter/);
});

test('the two hooks hand the same rows back and never grow the frozen parent files past one extra line each', () => {
  const lineCount = (src) => src.replace(/\n$/, '').split('\n').length;
  assert.ok(lineCount(DESKTOP_PAGE_SRC) <= 2567, 'desktop parent stays inside its frozen cap');
  assert.ok(lineCount(PHONE_PAGE_SRC) <= 2147, 'phone parent stays inside its frozen cap');
  const rows = [machineRow('box-a', hubBlock({}))];
  PAGE.machineHubControlsReset();
  assert.equal(PAGE.machineHubControlsAccept('seam-check', { machines: rows, selfHub: selfHub() }, null), rows);
});

// ── the self machine is projected from the canonical selfHub, never from a peer row ───────

test('the self machine projects from selfHub: Ready, revision 7, and the LOCAL self preflight path', async () => {
  const doc = makeDom();
  const record = adapterFor(doc, (p) => {
    if (p === '/api/hub-role/preflight') return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-self', channel: { kind: 'self' }, effects: { activeViewers: 1 } } };
    return { ok: false, status: 404, data: { ok: false, code: 'wrong_target', path: p } };
  });
  const controller = controllerFor('desktop', record);
  const panel = makePanel(doc, ['hub-1']);
  // The canonical batch carries self ONLY in the top-level selfHub — the peer list omits it.
  controller.acceptMachines(listData([machineRow('box-a', hubBlock())], selfHub({ hub: hubBlock({ revision: 7 }) })), record.adapter);
  assert.equal(controller.state().selfInstanceId, 'hub-1');
  assert.equal(controller.state().rows.length, 1, 'self is never pushed into the peer rows/counts');
  const projection = controller.machineFor('hub-1');
  assert.equal(projection.self, true);
  assert.equal(projection.displayName, 'This machine');
  assert.equal(projection.hub.revision, 7, 'the self card reads the canonical selfHub block');
  assert.equal(plain(controller.machineFor('box-a')).self, undefined, 'a peer row is not the self projection');
  controller.paint(panel, record.adapter);
  const cardHtml = panel.querySelectorAll('.machine-hub-host')[0].innerHTML;
  assert.match(cardHtml, /Ready/);
  // The revision left the card face and is readable in Details.
  assert.equal(/rev \d/.test(cardHtml), false, 'no bare revision on the face');
  assert.match(cardHtml, /<details class="machine-hub-details"><summary>Technical details<\/summary>/);
  assert.match(cardHtml, /<dt>Revision<\/dt><dd>7<\/dd>/);
  controller.openRoleDialog('hub-1', null);
  assert.equal(await controller.runPreflight(), true);
  assert.equal(record.calls[0].path, '/api/hub-role/preflight', 'self uses the LOCAL loopback route');
  assert.equal(record.calls[0].options.body.expectedRevision, 7);
});

test('a refresh whose selfHub is missing or malformed clears the stale self identity and its route', async () => {
  const doc = makeDom();
  const record = adapterFor(doc, (p) => {
    if (p === '/api/machines/hub-1/hub-role/preflight') return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-peer', effects: {} } };
    if (p === '/api/hub-role/preflight') return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-stale-self', effects: {} } };
    return { ok: false, status: 404, data: { ok: false, code: 'wrong_target', path: p } };
  });
  const controller = controllerFor('desktop', record);
  controller.acceptMachines(listData([machineRow('box-a', hubBlock())], selfHub({ hub: hubBlock({ revision: 7 }) })), record.adapter);
  assert.equal(controller.state().selfInstanceId, 'hub-1');
  assert.equal(controller.hubViewFor('hub-1').revision, 7);
  // The next batch has NO selfHub at all: the old self identity must not survive it.
  controller.acceptMachines({ machines: [machineRow('hub-1', hubBlock({ revision: 9 }))], hubNetworkSuspect: false }, record.adapter);
  assert.equal(controller.state().selfInstanceId, '', 'a missing selfHub clears the stale self identity');
  assert.equal(controller.state().selfHub, null);
  assert.equal(controller.machineFor('hub-1').self, undefined, 'hub-1 is an ordinary peer row again');
  assert.equal(controller.hubViewFor('hub-1').revision, 9, 'facts come from the NEW peer row, not the stale selfHub');
  // A record-shaped selfHub with no instanceId is malformed the same way.
  controller.acceptMachines({ machines: [machineRow('hub-1', hubBlock({ revision: 9 }))], selfHub: { hub: hubBlock({ revision: 4 }) } }, record.adapter);
  assert.equal(controller.state().selfInstanceId, '', 'a malformed selfHub clears too');
  assert.equal(controller.hubViewFor('hub-1').revision, 9, 'still the peer row, never the malformed block');
  controller.openRoleDialog('hub-1', null);
  await controller.runPreflight();
  assert.equal(record.calls[0].path, '/api/machines/hub-1/hub-role/preflight', 'no stale local self route survives');
});

test('preview and refusal HTML render into the modal host the controller looks up by id', async () => {
  const doc = makeDom({ indexIds: true });
  const preview = adapterFor(doc, (p) => {
    if (p === '/api/machines/box-a/hub-role/preflight') {
      return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-host', channel: { kind: 'self' }, effects: { activeViewers: 4, pendingRequests: 1, alternateHubs: [], coordinatorBlockers: [], effectsUnknown: false } } };
    }
    return { ok: false, status: 404, data: { ok: false, code: 'wrong_target', path: p } };
  });
  const controller = controllerFor('desktop', preview);
  controller.acceptMachines(listData([machineRow('box-a', hubBlock())]), preview.adapter);
  controller.openRoleDialog('box-a', null);
  const overlays = doc.body.querySelectorAll('[data-machine-hub-modal]');
  assert.equal(overlays.length, 1, 'exactly one modal is open');
  assert.equal((overlays[0].innerHTML.match(/id="machine-hub-dialog-effects"/g) || []).length, 1,
    'the role dialog declares the ONE host id effectsHost() looks up');
  const host = doc.getElementById('machine-hub-dialog-effects');
  assert.ok(host, 'the host is resolvable in the DOM, not only inside controller state');
  await controller.runPreflight();
  assert.match(host.innerHTML, /People viewing this machine now/);
  assert.match(host.innerHTML, /Requests in flight/);
  assert.equal(/Channel:/.test(host.innerHTML), false, 'no internal "Channel:" line reaches the DOM');
  assert.equal(host.innerHTML, controller.state().dialog.effectsHtml, 'the state field and the DOM host agree');

  const refused = adapterFor(doc, () => ({
    ok: false,
    status: 403,
    data: { ok: false, code: 'owner_channel_required', settingsUrl: 'http://192.0.2.9:3456/#machines' },
  }));
  const second = controllerFor('desktop', refused);
  second.acceptMachines(listData([machineRow('box-a', hubBlock({ enabled: false }))]), refused.adapter);
  second.openRoleDialog('box-a', null);
  const refusalHost = doc.getElementById('machine-hub-dialog-effects');
  await second.runPreflight();
  assert.match(refusalHost.innerHTML, /Owner channel unavailable/);
  assert.match(refusalHost.innerHTML, /http:\/\/192\.0\.2\.9:3456\/#machines/);
  assert.equal(/token=/.test(refusalHost.innerHTML), false, 'the refusal never carries a token in the DOM');
});

// ── The coordinator button, its kinds, and the renamed role toggle ──────────────
// `switchView === undefined` is the ONE "feature off" sentinel — the batch omits the key entirely and
// the card must render exactly today's markup (the two buttons, with the renamed verbs). A present
// `null` means "feature on, no switch running", and an active view means the target card owns the
// progress line. The tests below drive the shipped presenter, exactly as both shells call it.

/** The presenter's card call with the options both pages now pass. */
function cardFor(id, opts) {
  return P.cardHtml(P.normalize(hubBlock({ enabled: false }), { now: NOW }), Object.assign({ instanceId: id, name: id, now: NOW }, opts || {}));
}

/** The coordinator bundle the page derives from `selfHub` plus the batch's own rows. */
function coordinatorOn(overrides) {
  return Object.assign({
    configured: true,
    primaryId: 'hub-1',
    backupId: '',
    rows: [{ instanceId: 'hub-1', health: 'reachable', lastSeenAt: NOW }],
  }, overrides || {});
}

test('with no `switch` key the card renders today\'s two buttons and no coordinator surface', () => {
  const off = cardFor('box-b', { coordinator: coordinatorOn() });
  assert.match(off, /Make access hub — box-b/);
  assert.match(off, /History settings…/);
  assert.equal(/data-machine-hub-action="coordinator/.test(off), false);
  assert.equal(/data-machine-hub-switch/.test(off), false);
  assert.equal(/Make another machine coordinator first/.test(off), false);
  const hubCard = P.cardHtml(P.normalize(hubBlock({}), { now: NOW }), { instanceId: 'box-b', name: 'box-b', now: NOW, coordinator: coordinatorOn() });
  assert.match(hubCard, /Remove access hub — box-b/);
});

test('the table picks the verb and the kind for every coordinator state', () => {
  const initial = cardFor('box-b', { switchView: null, coordinator: coordinatorOn({ configured: false, primaryId: '', rows: [] }) });
  assert.match(initial, /data-coordinator-kind="initial"/);
  assert.match(initial, />Make this the coordinator — box-b</);

  const plain = cardFor('box-b', { switchView: null, coordinator: coordinatorOn() });
  assert.match(plain, /data-coordinator-kind="switch"/);
  assert.match(plain, />Make coordinator — box-b</);
  assert.equal(/already has a copy/.test(plain), false);

  const backup = cardFor('box-b', { switchView: null, coordinator: coordinatorOn({ backupId: 'box-b' }) });
  assert.match(backup, /data-coordinator-kind="switch"/);
  assert.match(backup, />Make coordinator — box-b \(already has a copy\)</);

  const takeover = cardFor('box-b', { switchView: null, coordinator: coordinatorOn({ rows: [{ instanceId: 'hub-1', health: 'offline', lastSeenAt: NOW - 600000 }] }) });
  assert.match(takeover, /data-coordinator-kind="takeover"/);
  assert.match(takeover, />Take over as coordinator — box-b</);
  // The delegated click reads the target and the kind off the button itself.
  assert.match(takeover, /class="machine-hub-btn machine-hub-coordinator" data-machine-hub-action="coordinator" data-machine-hub-machine="box-b" data-coordinator-kind="takeover"/);
  assert.match(takeover, /data-machine-hub-action="role" data-machine-hub-machine="box-b">Make access hub — box-b</);
});

test('the takeover offer needs an unhealthy primary unseen for the whole 600 000 ms window', () => {
  const justUnder = cardFor('box-b', { switchView: null, coordinator: coordinatorOn({ rows: [{ instanceId: 'hub-1', health: 'offline', lastSeenAt: NOW - 599999 }] }) });
  assert.match(justUnder, /data-coordinator-kind="switch"/, 'one ms short is still a plain switch');
  const reachable = cardFor('box-b', { switchView: null, coordinator: coordinatorOn({ rows: [{ instanceId: 'hub-1', health: 'reachable', lastSeenAt: NOW - 9e9 }] }) });
  assert.match(reachable, /data-coordinator-kind="switch"/, 'a reachable primary is never taken over');
  // No last-seen proof at all: unhealthy is enough — the page offers the takeover instead of hiding it.
  const unknown = cardFor('box-b', { switchView: null, coordinator: coordinatorOn({ rows: [{ instanceId: 'hub-1', health: 'offline' }] }) });
  assert.match(unknown, /data-coordinator-kind="takeover"/);
  // THIS machine holds the job: "take over from yourself" is not a peer action and is never offered.
  const self = cardFor('box-b', { switchView: null, selfInstanceId: 'hub-1', coordinator: coordinatorOn({ rows: [{ instanceId: 'hub-1', health: 'offline', lastSeenAt: NOW - 9e9 }] }) });
  assert.match(self, /data-coordinator-kind="switch"/);
  assert.match(self, />Make coordinator — box-b</);
  // A row for the primary that is not in the batch at all is not proof of anything.
  const absent = cardFor('box-b', { switchView: null, coordinator: coordinatorOn({ rows: [{ instanceId: 'box-z', health: 'offline' }] }) });
  assert.match(absent, /data-coordinator-kind="switch"/);
});

test('the coordinator card wears the job in its pill and cannot drop its own role', () => {
  const options = { instanceId: 'hub-1', name: 'hub-1', now: NOW, switchView: null, coordinator: coordinatorOn() };
  const html = P.cardHtml(P.normalize(hubBlock({ enabled: true }), { now: NOW }), options);
  assert.match(html, /class="machine-hub-pill machine-hub-pill-ok">Coordinator</);
  assert.match(html, /id="machine-hub-coordinator-note">Make another machine coordinator first</);
  assert.match(html, /data-machine-hub-action="role"[^>]*aria-disabled="true" aria-describedby="machine-hub-coordinator-note"/);
  assert.equal(/\sdisabled[\s=>]/.test(html), false, 'never the bare `disabled` attribute');
  assert.equal(/data-machine-hub-action="coordinator/.test(html), false, 'the coordinator is offered no second coordinator');
  const actions = P.actions(P.normalize(hubBlock({ enabled: true }), { now: NOW }), options);
  assert.equal(actions.removeBlocked, true);
  assert.equal(actions.canPromote, false);
  assert.equal(actions.coordinatorVerb, null);
  assert.equal(actions.coordinatorKind, null);
  assert.equal(actions.roleVerb, 'Remove access hub');
});

test('an active switch replaces every coordinator button with the target card\'s progress line', () => {
  const sv = { switchId: 'sw-1', kind: 'switch', phase: 'copying', targetId: 'box-b', cancellable: true, progress: { domains: 1, total: 2 }, eta: { msRemaining: 120000 } };
  const target = cardFor('box-b', { switchView: sv });
  assert.match(target, /data-machine-hub-switch>Becoming coordinator · 2 changes left · about 2 min</);
  assert.match(target, /data-machine-hub-action="coordinator-cancel" data-machine-hub-machine="box-b">Cancel switch</);
  assert.equal(/data-machine-hub-action="coordinator"/.test(target), false, 'the target card offers no new switch');
  const other = cardFor('box-c', { switchView: sv });
  assert.equal(/data-machine-hub-switch/.test(other), false, 'only the target carries the line');
  assert.equal(/data-machine-hub-action="coordinator/.test(other), false, 'and no other card offers a coordinator while one is switching');
  // Past the pivot the line stays and the Cancel button goes.
  const late = cardFor('box-b', { switchView: Object.assign({}, sv, { phase: 'ready', cancellable: false }) });
  assert.match(late, /data-machine-hub-switch>Becoming coordinator · finishing</);
  assert.equal(/coordinator-cancel/.test(late), false);
  // A finished switch is not active: the ordinary buttons come back.
  const done = cardFor('box-b', { switchView: { switchId: 'sw-1', phase: 'done', targetId: 'box-b' }, coordinator: coordinatorOn() });
  assert.equal(/data-machine-hub-switch/.test(done), false);
  assert.match(done, /data-machine-hub-action="coordinator"[^>]*data-coordinator-kind="switch"/);
  // The member wait and the last problem reach the card through the SAME helper — no second wording.
  const waiting = cardFor('box-b', { switchView: { phase: 'copying', targetId: 'box-b', cancellable: false, lastWait: { reason: 'members_reaching_target' }, pendingMembers: ['box-c'] } });
  assert.match(waiting, /data-machine-hub-switch>Becoming coordinator · waiting for box-c to reach box-b</);
  const failed = cardFor('box-b', { switchView: { phase: 'ready', targetId: 'box-b', lastError: { code: 'copy_failed', message: 'The copy stopped' } } });
  assert.match(failed, /data-machine-hub-switch>Becoming coordinator · finishing · last problem: \S/);
  // Done, with members still to catch up: the sentence that names them lives on the target card.
  const caughtUp = cardFor('box-b', { switchView: { phase: 'done', targetId: 'box-b', pendingMembers: ['box-c', 'box-d'] } });
  assert.match(caughtUp, /data-machine-hub-switch>Coordinator · box-c, box-d will pick up the change when online</);
});

test('the painted card reads the batch\'s own selfHub.switch through the controller', () => {
  const doc = makeDom();
  const record = adapterFor(doc, () => ({ ok: true, status: 200, data: {} }));
  const controller = controllerFor('desktop', record);
  const panel = makePanel(doc, ['box-b', 'box-c']);
  controller.acceptMachines(listData(
    [machineRow('box-b', hubBlock({ enabled: false })), machineRow('box-c', hubBlock({ enabled: false }))],
    selfHub({ switch: { switchId: 'sw-1', kind: 'switch', phase: 'copying', targetId: 'box-b', cancellable: true, progress: { total: 1 }, eta: { msRemaining: 60000 } } }),
  ), record.adapter);
  controller.paint(panel, record.adapter);
  const hosts = panel.querySelectorAll('.machine-hub-host');
  assert.match(hosts[0].innerHTML, /data-machine-hub-switch>Becoming coordinator · 1 change left · about a minute</);
  assert.match(hosts[0].innerHTML, /data-machine-hub-action="coordinator-cancel"/);
  assert.equal(/data-machine-hub-action="coordinator"/.test(hosts[1].innerHTML), false);

  // A batch with no `switch` key at all: the feature is off and the cards are exactly today's.
  const offDoc = makeDom();
  const offRecord = adapterFor(offDoc, () => ({ ok: true, status: 200, data: {} }));
  const offController = controllerFor('desktop', offRecord);
  const offPanel = makePanel(offDoc, ['box-b']);
  offController.acceptMachines(listData([machineRow('box-b', hubBlock({ enabled: false }))]), offRecord.adapter);
  offController.paint(offPanel, offRecord.adapter);
  const offHtml = offPanel.querySelectorAll('.machine-hub-host')[0].innerHTML;
  assert.match(offHtml, /Make access hub — box-b/);
  assert.equal(/data-machine-hub-switch/.test(offHtml), false);
  assert.equal(/data-machine-hub-action="coordinator/.test(offHtml), false);
  assert.equal(offRecord.calls.length, 0, 'the cards read the batch; the surface never fetches on paint');
});
