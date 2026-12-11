'use strict';
// @test-inputs: ../../../public/js/app/machines-page.js ../../../public/js/machine-pool-hub-bridge.js ../../../public/js/machine-pool-shared.js ../../../public/js/machine-access-shared.js ../../../public/js/machine-join-pool.js ../../../public/js/machines-view-model.js ../../../public/js/machines-switch-view.js ../../../public/js/machines-card-html.js ../../../public/js/machine-hub-presenter.js ../../../public/js/machine-hub-switch-words.js ../../../public/js/fleet-settings-view.js ../../../public/m/machine-surface-lifecycle.js ../../../public/js/prompt-diff.js ../../../public/m/app.js ../../../public/m/index.html ../../../public/m/machines.js ../../../public/m/pool-failover.js ../../../public/m/sw.js
const S = require('../state');
const loadPhone = require('../parts/01-load-phone');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');
const NOW = 1761000000000;
const PENDING_KEY = 'ctm.pool.outboxPending';
const HISTORICAL_PHONE_CARD_HTML = `<article class="mp-card" data-machine-id="box-1" data-health="reachable"><div class="mp-head"><span class="mp-dot" data-health="reachable" title="reachable"></span><input class="mp-name" type="text" maxlength="80" spellcheck="false" value="Box box-1" title="Box box-1" aria-label="Machine name" data-machine-rename="box-1"><span class="mp-cred" data-cred="missing" title="No credential this hub can dial it with">No credential</span></div><div class="mp-meta">Reachable · never seen </div><div class="mp-sparks"><div class="mp-spark"><span class="mp-spark-label">CPU</span><svg class="machine-spark" width="120" height="28" viewBox="0 0 120 28" aria-hidden="true" focusable="false"></svg><span class="mp-spark-val"></span></div><div class="mp-spark"><span class="mp-spark-label">MEM</span><svg class="machine-spark" width="120" height="28" viewBox="0 0 120 28" aria-hidden="true" focusable="false"></svg><span class="mp-spark-val"></span></div></div><div class="mp-facts"></div><div class="mp-actions"><button type="button" class="mp-btn mp-fav" aria-pressed="false" title="Favorite — shown first in the picker" data-machine-toggle="box-1" data-machine-field="favorite">☆ Favorite</button><button type="button" class="mp-btn" data-machine-new-session="box-1">New session here</button><button type="button" class="mp-btn" data-machine-toggle="box-1" data-machine-field="hidden">Hide from picker</button><button type="button" class="mp-btn mp-danger" data-machine-remove="box-1">Remove</button></div></article>`;



// Phone parity for the machine pool: the picker, the search sheet and the Machines page.
//
//
// Phone and desktop stay at parity: every desktop machine surface has a phone twin built from
// the SAME DOM-free presenters in public/js/machine-pool-shared.js, and neither surface gets a feature
// the other lacks. This file proves the two halves of the phone side:
//
//   1. public/m/machines.js — the Machines page (twin of public/js/app/machines-page.js) and the
//      picker search sheet (twin of the desktop "All machines (N)…" card);
//   2. the wiring in public/m/index.html + public/m/app.js + public/m/sw.js around them.
//
// Everything runs in a vm against the SHIPPED source: the shared presenters are run into the same
// realm first, exactly as public/m/index.html orders the two script tags. No browser, no network.
//
// The pool failover half is tests/pool-failover.test.js; the picker <option> half is
// tests/worktree-ui.test.js; the desktop page half is tests/machines-page.test.js.







S.ROOT = path.join(S.__dirname, '..');
S.SHARED_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'machine-pool-shared.js'), 'utf8');
S.HUB_BRIDGE_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'machine-pool-hub-bridge.js'), 'utf8');
// public/m/index.html loads machine-access-shared.js right after machine-pool-shared.js, so
// the phone realm gets BOTH. The phone part loader (tests/phone-machines.test/parts/01-load-phone.js, not
// this worker's file) runs one source string into its context, so the two are concatenated HERE — in
// page order — rather than reaching into that unowned loader. The pool module loads first, exactly as
// the access module's one-way helper resolution expects.
S.ACCESS_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'machine-access-shared.js'), 'utf8');
S.SHARED_SOURCE = S.SHARED_SOURCE + '\n' + S.ACCESS_SOURCE;
// The ONE Join flow is its own classic
// script, loaded by public/m/index.html IMMEDIATELY AFTER machine-access-shared.js (and by
// public/index.html, the same order) — so every phone realm this family builds from S.SHARED_SOURCE
// carries it, exactly as the shipped page order makes it resolve.
S.JOIN_POOL_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'machine-join-pool.js'), 'utf8');
S.SHARED_SOURCE = S.SHARED_SOURCE + '\n' + S.JOIN_POOL_SOURCE;
S.PAGE_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'm', 'machines.js'), 'utf8');
S.PHONE_APP_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'm', 'app.js'), 'utf8');
S.PHONE_FAILOVER_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'm', 'pool-failover.js'), 'utf8');
S.PHONE_INDEX_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'm', 'index.html'), 'utf8');
S.PHONE_SW_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'm', 'sw.js'), 'utf8');
S.MACHINE_LIFECYCLE_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'm', 'machine-surface-lifecycle.js'), 'utf8');
// The desktop card's own presenter, so the phone's Power fact is compared against the REAL
// desktop page bytes (its wrapper is a one-line pass-through to the shared module), not a re-typed
// copy of the string.
S.DESKTOP_PAGE_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'app', 'machines-page.js'), 'utf8');
// The fleet bar is built by public/js/machines-view-model.js, and the hub presenter
// it reads a hub's readiness through — public/m/index.html loads BOTH before the phone page.
// The pending trio the view model reads is folded into machine-access-shared.js, which this
// file already reads as S.ACCESS_SOURCE (and appends to S.SHARED_SOURCE above).
S.VM_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'machines-view-model.js'), 'utf8');
// The view model's coordinator-switch half is
// its own classic script now, loaded by public/m/index.html IMMEDIATELY after the view model — and the
// hub presenter's switch words likewise, IMMEDIATELY after the presenter.
S.SWITCH_VIEW_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'machines-switch-view.js'), 'utf8');
S.HUB_SWITCH_WORDS_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'machine-hub-switch-words.js'), 'utf8');
// The card HTML builders split out into their
// own classic script, loaded by public/m/index.html IMMEDIATELY AFTER the view model.
S.CARD_HTML_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'machines-card-html.js'), 'utf8');
S.HUB_PRESENTER_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'machine-hub-presenter.js'), 'utf8');
// public/m/index.html now loads public/js/fleet-settings-view.js between the
// view model and the phone page, so the ONE Fleet settings section renders — and its actions resolve —
// on the phone exactly as on the desktop. Every realm that renders the page carries it too.
S.FLEET_SETTINGS_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'fleet-settings-view.js'), 'utf8');



// Rows built inside the vm realm carry that realm's prototypes, so a structural compare goes through
// JSON — what every other client spec in this project does.
S.plain = (value) => JSON.parse(JSON.stringify(value));

S.box = (id, extra) => Object.assign({
  instanceId: id,
  displayName: 'Box ' + id,
  url: 'http://192.0.2.10:3456',
  health: 'reachable',
  lastSeenAt: 0,
}, extra || {});

S.sample = (extra) => Object.assign({ cpuPct: 12.4, tasks: { running: 3 } }, extra || {});
S.freshStats = (extra) => Object.assign({ sample: S.sample(), checkedAt: NOW - 1000 }, extra || {});

// ── the mode switch ─────────────────────────────────────────────────────────────────────────
test('the phone keeps the <select> at N <= 4 and switches to the search sheet above it', () => {
  const api = loadPhone.loadPhoneMachines();
  // N counts This Mac too, so three visible members is exactly the limit.
  assert.strictEqual(api.pickerMode([S.box('a'), S.box('b'), S.box('c')]), 'select', 'This Mac + 3 = 4 keeps the one-tap select');
  assert.strictEqual(api.pickerMode([S.box('a'), S.box('b'), S.box('c'), S.box('d')]), 'search', 'This Mac + 4 = 5 opens the search sheet');
  assert.strictEqual(api.pickerMode([]), 'select');
  // A hidden row is not offered, so it must not push the picker into search mode either.
  assert.strictEqual(api.pickerMode([S.box('a'), S.box('b'), S.box('c'), S.box('d', { hidden: true })]), 'select',
    'a hidden member never counts towards N');
  assert.strictEqual(api.pickerMode([S.box('a'), S.box('b'), S.box('c'), S.box('d'), S.box('e', { hidden: 1 })]), 'search');
});

// ── the search sheet ────────────────────────────────────────────────────────────────────
test('the sheet groups Favorites / Recent / All / Offline, in the shared order', () => {
  const api = loadPhone.loadPhoneMachines();
  const rows = [
    S.box('fav', { displayName: 'Alpha', favorite: 1, lastUsedAt: NOW - 1000 }),
    S.box('recent', { displayName: 'Bravo', lastUsedAt: NOW - 60000 }),
    S.box('plain', { displayName: 'Charlie' }),
    S.box('off', { displayName: 'Delta', health: 'unreachable' }),
  ];
  const groups = api.sheetGroups(rows, '', NOW);
  assert.deepStrictEqual(S.plain(groups.map((group) => group.id)), ['favorites', 'recent', 'all', 'offline'],
    'an empty query leaves the whole group set');
  assert.deepStrictEqual(S.plain(groups.map((group) => group.label)), ['Favorites', 'Recent', 'All', 'Offline']);
  assert.deepStrictEqual(S.plain(groups[0].rows.map((row) => row.instanceId)), ['fav']);
  assert.deepStrictEqual(S.plain(groups[1].rows.map((row) => row.instanceId)), ['fav', 'recent'],
    'a box may legitimately appear in two groups — Recent is a filtered view of the same rows');
  assert.deepStrictEqual(S.plain(groups[2].rows.map((row) => row.instanceId)), ['fav', 'recent', 'plain', 'off']);
  assert.deepStrictEqual(S.plain(groups[3].rows.map((row) => row.instanceId)), ['off'], 'OFFLINE carries the rows the picker card row hides');
  // A group with nothing in it is dropped, never rendered empty.
  assert.deepStrictEqual(S.plain(api.sheetGroups([S.box('only')], '', NOW).map((group) => group.id)), ['all']);
});

test('the sheet searches the shared text — displayName, hostname, os, arch, url, gpu name', () => {
  const api = loadPhone.loadPhoneMachines();
  const rows = [
    S.box('box-a', { displayName: 'Box A', os: 'linux', stats: { sample: { gpu: { name: 'GB10' } } } }),
    S.box('studio', { displayName: 'Studio', url: 'http://studio.example:3456', arch: 'arm64' }),
  ];
  const ids = (query) => S.plain(api.sheetGroups(rows, query, NOW).flatMap((group) => group.rows.map((row) => row.instanceId)));
  assert.ok(ids('box-a').includes('box-a'), 'displayName');
  assert.ok(ids('linux').includes('box-a'), 'os');
  assert.ok(ids('gb10').includes('box-a'), 'gpu name (the field people actually remember)');
  assert.ok(ids('arm64').includes('studio'), 'arch');
  assert.ok(ids('studio.example').includes('studio'), 'hostname in the url');
  assert.deepStrictEqual(ids('nothing-matches'), [], 'a query that matches nothing leaves no group');
  assert.match(api.sheetListHtml(rows, 'nothing-matches', '', NOW), /No machine matches that search\./);
  // The markup: one group node per surviving group, one row button per machine.
  const html = api.sheetListHtml(rows, '', 'box-a', NOW);
  assert.match(html, /data-group="all"/);
  assert.match(html, /data-machine-pick="box-a"/);
  assert.match(html, /class="model-picker-option machine-sheet-row is-selected"/, 'the current choice is marked');
  assert.match(html, /aria-selected="true"/);
});

test('an offline row is DISABLED and says when the hub last saw the box; a hidden row never renders', () => {
  const api = loadPhone.loadPhoneMachines();
  const rows = [
    S.box('reach', { displayName: 'Reach' }),
    S.box('unknown', { displayName: 'Unknown', health: 'unknown', lastSeenAt: NOW - 300000 }),
    S.box('gone', { displayName: 'Gone', health: 'unreachable', lastSeenAt: NOW - 7200000 }),
    S.box('secret', { displayName: 'Secret', hidden: 1 }),
  ];
  const html = api.sheetListHtml(rows, '', '', NOW);
  assert.doesNotMatch(html, /Secret/, 'hide-from-picker is absolute: a hidden box never reaches the sheet');
  assert.match(html, /data-machine-pick="reach"(?![^>]*disabled)/, 'a reachable row is tappable');
  assert.match(html, /data-machine-pick="unknown"[^>]*disabled aria-disabled="true"/, 'an unknown box is not tappable');
  assert.match(html, /data-machine-pick="gone"[^>]*disabled/, 'an unreachable box is not tappable');
  assert.match(html, /last seen /, 'a disabled row carries its last-seen line');
  // A row the hub has never seen says exactly that, and is still disabled.
  const never = api.sheetListHtml([S.box('never', { displayName: 'Never', health: 'unreachable', lastSeenAt: 0 })], '', '', NOW);
  assert.match(never, /never seen/);
  assert.match(never, /disabled/);
});

test('the row carries the load line for a fresh sample and never for a stale or absent one', () => {
  const api = loadPhone.loadPhoneMachines();
  const rows = [
    S.box('fresh', { displayName: 'Fresh', stats: S.freshStats() }),
    S.box('old', { displayName: 'Old', stats: { sample: S.sample(), checkedAt: NOW - 10 * 60000 } }),
    S.box('none', { displayName: 'None' }),
  ];
  const html = api.sheetListHtml(rows, '', '', NOW);
  assert.match(html, /CPU 12% · 3 running/, 'a sample the hub read inside the window is shown as this box\'s number');
  assert.match(html, /stats stale/, 'a sample older than three refreshes is LABELLED, never shown as current');
  assert.match(html, /data-machine-pick="none"[^>]*><span class="machine-sheet-row-name">None<\/span><\/button>/,
    'a never-sampled box carries no load line at all — not even an empty one');
});

// ── the Machines page ────────────────────────────────────────────────────────────────────────────
test('the phone page renders This Mac first, then every member, with the desktop actions', () => {
  const { surface } = loadPhone.mountPage([S.box('box-a', { displayName: 'Box A' }), S.box('attic', { displayName: 'Attic', health: 'unreachable' })]);
  const html = surface.listHtml();

  assert.match(html, /class="mp-card mp-self" data-machine-id=""/, 'This Mac renders first, exactly as the desktop page does');
  assert.ok(html.indexOf('mp-card mp-self') < html.indexOf('data-machine-id="box-a"'), 'and before any member');

  // Every member is listed whatever its health (the picker is the surface that hides unreachable rows).
  assert.match(html, /data-machine-id="box-a" data-health="reachable"/);
  assert.match(html, /data-machine-id="attic" data-health="unreachable"/);

  // The same action set machines-page.js renders, per member.
  for (const action of ['data-machine-toggle="box-a" data-machine-field="favorite"', 'data-machine-new-session="box-a"',
    'data-machine-toggle="box-a" data-machine-field="hidden"', 'data-machine-remove="box-a"']) {
    assert.ok(html.includes(action), 'the phone offers ' + action);
  }
  // The head credential chip is gone — the ACCESS section names the dialling secret in
  // words, in the SAME Connection-group row the desktop card renders (its twin is
  // tests/machines-page.test/init/01.js's `key` row).
  assert.match(html, /data-access-row="key"><dt>Key<\/dt><dd>None yet<\/dd><\/div>/);
  assert.doesNotMatch(html, /data-cred=/, 'no credential chip in the head any more');
  // The rename field is the member-scoped POST /api/machine-self key, exactly as on the desktop.
  assert.match(html, /data-machine-rename="box-a"/);
  // The sparkline is the ONE shared <svg class="machine-spark"> on both surfaces.
  assert.match(html, /class="machine-spark"/);

  // Nothing registered: the page says so instead of rendering an empty list.
  const empty = loadPhone.mountPage([]).surface.listHtml();
  assert.match(empty, /No other machines registered yet/);
  assert.match(empty, /class="mp-card mp-self"/, 'This Mac is still there — the page is never empty');
});

test('a legacy env-token member carries the "Upgrade connection" action; a pool member carries the Pool line', () => {
  const { surface } = loadPhone.mountPage([
    S.box('env', { displayName: 'Env', peerCredential: 'env' }),
    S.box('pool', { displayName: 'Pool', peerCredential: 'pool' }),
  ]);
  const html = surface.listHtml();
  assert.match(html, /data-machine-join="env"[^>]*>Upgrade connection</, 'a one-way env member can be joined to the pool, as on the desktop');
  assert.doesNotMatch(html, /data-machine-join="pool"/, 'a member already dialled with the pool secret has nothing to join');
  // The head CHIP is gone; the shared Connection group's `key` row says which secret dialled the
  // box, in words (the value alone — the "Connected with" prefix is gone).
  assert.match(html, /data-access-row="key"><dt>Key<\/dt><dd>Pool key<\/dd><\/div>/);
  assert.match(html, /data-access-row="key"><dt>Key<\/dt><dd>Older one-way key <button/);
});

test('"Sign in to <member> too" appears only for an https member this device has never reached', () => {
  const { surface } = loadPhone.mountPage([
    S.box('box-a', { displayName: 'Box A', urls: ['https://box-a.r.example.org'] }),
    S.box('lan', { displayName: 'Lan', urls: ['http://192.0.2.9:3456'] }),
  ]);

  // Nothing reached yet: the https member offers the row, and it points at that member's own /m/.
  const cold = surface.listHtml();
  assert.match(cold, /data-machine-signin="https:\/\/box-a\.r\.example\.org"/);
  assert.match(cold, /Sign in to Box A too/);
  assert.match(cold, /https:\/\/box-a\.r\.example\.org\/m\//);
  // A passkey is pinned to a hostname, so a plain-http address can never be a dial target.
  assert.doesNotMatch(cold, /data-machine-signin="http:/);

  // Once this device has reached that origin, the row is gone — for that member only.
  surface.state.origins = [
    { instanceId: 'box-a', displayName: 'Box A', origin: 'https://box-a.r.example.org', lastState: 'reachable', lastSeenAt: NOW },
  ];
  const warm = surface.listHtml();
  assert.doesNotMatch(warm, /data-machine-signin="https:\/\/box-a\.r\.example\.org"/);
  assert.doesNotMatch(warm, /Sign in to Box A too/);
  assert.match(warm, /class="mp-card"/, 'the rest of the page is unaffected');
});

test('both surfaces render the same meta line for the same row', () => {
  // The phone card renders the SHARED card, so its meta is the desktop's own — the ONE status
  // line (machinesCardStatus) plus the Details os/arch note. A box can no longer be "Reachable ·
  // never seen" here and something else there.
  const row = S.box('box-a', { displayName: 'Box A', os: 'linux', arch: 'arm64' });
  const { surface } = loadPhone.mountPage([row]);
  const html = surface.machineCardHtml(row, null);
  assert.match(html, /<span class="mp-status" data-tone="ok">Online · seen just now<\/span>/, 'the ONE shared status line');
  assert.match(html, /<div class="mp-note mp-os" data-el="B6">linux\/arm64<\/div>/, 'and the same os/arch note');
  const seen = loadPhone.mountPage([S.box('box-a', { displayName: 'Box A', lastSeenAt: NOW - 300000 })]).surface.listHtml();
  assert.match(seen, /Online · seen /);
});

// ── the request shape ─────────────────────────────────────────────────────────────────────
test('the phone page reads the pool through the app\'s private API wrapper, never a raw fetch', () => {
  // The page is handed exactly one transport (`create({ api })` from public/m/app.js), so every
  // machine read/write inherits the phone's private-API path, headers, lease and error handling.
  assert.match(S.PAGE_SOURCE, /var api = d\.api \|\|/, 'the page takes its transport by injection');
  assert.match(S.PAGE_SOURCE, /api\('\/api\/machines'\)/, 'the registry read is the phone\'s own private call');
  assert.match(S.PAGE_SOURCE, /api\('\/api\/host\/stats\?' \+ historyQuery\(/, 'samples come from the same private wrapper');
  assert.match(S.PAGE_SOURCE, /api\('\/api\/machine-self/, 'settings are machine-owned POSTs through the same wrapper');
  assert.doesNotMatch(S.PAGE_SOURCE, /\bfetch\s*\(/, 'the page never bypasses the wrapper with a bare fetch');
  assert.doesNotMatch(S.PAGE_SOURCE, /XMLHttpRequest/, 'and never a raw XHR');
  // The app wires it to its own api(); no second transport is invented.
  assert.match(S.PHONE_APP_SOURCE, /async function loadMachines\(\)[\s\S]{0,200}?api\('\/api\/machines'\)/,
    'public/m/app.js still loads the registry through api()');
  assert.match(S.PHONE_APP_SOURCE, /window\.CtmPhoneMachines\?\.create\?\.\(\{[\s\S]{0,200}?\bapi,/,
    'and injects that same api() into the page module');
});

// The phone's self card links to the Access page in the DESKTOP document. A bare
// `#setup&tab=…` hash is meaningful only on the desktop shell — /m/'s deep-link handler knows
// status|agents|memda|search|more — so the phone form must name /index.html explicitly.
test('the phone self card links to /index.html#setup, never to a hash the phone shell ignores', () => {
  const { surface } = loadPhone.mountPage([]);
  const method = {
    pluginId: 'relay', availability: 'available', enabled: true, enrolled: true, connector: 'connected',
    reason: null, service: 'running', origin: 'https://assigned-name.relay.example.com', checkedAt: NOW,
  };
  surface.state.accessStatus = { ok: true, schema: 1, instanceId: 'self-1', checkedAt: NOW, revision: 1, methods: [method] };
  const connected = surface.selfCardHtml();
  // The phone realm's escaper is the harness's identity function, so the `&` may or may not be escaped:
  // the assertion is about the HREF, not the escaping (the desktop test pins the escaped form).
  assert.match(connected, /href="\/index\.html#setup(&|&amp;)tab=access"/, 'the phone href names the desktop document');
  assert.doesNotMatch(connected, /href="#setup(&|&amp;)tab=access"/, 'and never the desktop-only hash form');

  // The absent/unsupported plugin path takes the same rule to the diagnostics page.
  surface.state.accessStatus = null;
  const missing = surface.selfCardHtml();
  assert.match(missing, /href="\/index\.html#setup(&|&amp;)tab=diagnostics"/);
  assert.match(missing, /Check diagnostics/);
  // The remote row is unaffected: its Manage link is the TARGET machine's own origin (no credentials).
  const remote = surface.machineCardHtml(S.box('box-1', {
    url: 'http://192.0.2.1:3456',
    access: { checkedAt: NOW, stale: false, unknown: false, methods: [{ ...method, instanceId: 'box-1' }] },
  }), null);
  assert.match(remote, /href="http:\/\/192\.0\.2\.1:3456\/#setup(&|&amp;)tab=access"/);
});

// The phone renders the SAME shared presenter, so the reason mapping is identical —
// a migration reason is Unknown with the actionable sentence, and only a named foreign service reads
// "Another instance owns it".
test('the phone self card keeps migration Unknown and only a named foreign owner reads "Another instance"', () => {
  const { surface } = loadPhone.mountPage([]);
  const method = {
    pluginId: 'relay', availability: 'available', enabled: true, enrolled: true, connector: 'unknown',
    reason: 'migration_required', service: 'running', origin: 'https://assigned-name.relay.example.com', checkedAt: NOW,
  };
  surface.state.accessStatus = { ok: true, schema: 1, instanceId: 'self-1', checkedAt: NOW, revision: 1, methods: [method] };
  const migration = surface.selfCardHtml();
  assert.match(migration, /data-net-state="unknown"/, 'an unreadable policy is Unknown, never an ownership verdict');
  assert.doesNotMatch(migration, /Another instance owns it/);
  assert.match(migration, /Internet access needs migration; check this machine before changing it\./);

  surface.state.accessStatus = {
    ok: true, schema: 1, instanceId: 'self-1', checkedAt: NOW, revision: 1,
    methods: [{ ...method, service: 'other_instance', reason: 'service_other_instance', connector: 'connected' }],
  };
  const foreign = surface.selfCardHtml();
  assert.match(foreign, /data-net-state="other_instance"/);
  assert.match(foreign, /Another instance owns it/);
});

// The phone section's first-paint lifecycle. The surface renders from the state it already
// holds; `load()` is what fetches, and on the More tab only this module starts it — once per surface.
test('the phone lifecycle loads a section ONCE on first paint, never again on later paints', async () => {
  const win = {};
  const context = { window: win, WeakSet, Promise, console };
  vm.createContext(context);
  vm.runInContext(S.MACHINE_LIFECYCLE_SOURCE, context, { filename: 'm/machine-surface-lifecycle.js' });
  const lifecycle = win.CtmMachineSurfaceLifecycle;
  assert.ok(lifecycle && typeof lifecycle.render === 'function', 'the module publishes itself on window');

  const calls = [];
  const surface = (state) => ({
    state: state || {},
    render: (container) => { calls.push(['render', container]); return { container, painted: calls.length }; },
    load: (options) => { calls.push(['load', options]); return Promise.resolve(true); },
  });

  const first = surface({ loaded: false, loading: false });
  const node = lifecycle.render(first, 'more-1');
  assert.deepEqual(node, { container: 'more-1', painted: 1 }, 'render returns what the surface painted');
  assert.deepEqual(calls, [['render', 'more-1'], ['load', { silent: true }]], 'the first paint renders then loads');
  // Let the resolved load settle so any unhandled rejection would surface here rather than later.
  await new Promise((resolve) => setImmediate(resolve));

  // A later More paint (more.js rewrites #more-content) re-renders and must NOT load again.
  lifecycle.render(first, 'more-2');
  assert.deepEqual(calls.filter(([kind]) => kind === 'load').length, 1, 'exactly one initial load per surface');
  assert.deepEqual(calls.filter(([kind]) => kind === 'render').length, 2, 'every paint still renders');

  // A surface that is mid-load, or already loaded by its own refresh, is left alone.
  const loading = surface({ loading: true });
  lifecycle.render(loading, 'x');
  const loaded = surface({ loaded: true });
  lifecycle.render(loaded, 'x');
  assert.deepEqual(calls.filter(([kind]) => kind === 'load').length, 1, 'no load for loading/loaded surfaces');

  // A DIFFERENT controller gets its own first load.
  const other = surface({});
  lifecycle.render(other, 'y');
  assert.deepEqual(calls.filter(([kind]) => kind === 'load').length, 2, 'a new surface loads once');

  // A failed first load is handled and never retried by a later paint (the operator's own refresh is
  // the retry path), and a synchronous throw cannot break the paint.
  const failing = { state: {}, render: () => 'node', load: () => Promise.reject(new Error('offline')) };
  assert.equal(lifecycle.render(failing, 'z'), 'node');
  lifecycle.render(failing, 'z');
  assert.equal(failing.state.loaded, undefined, 'the surface keeps its own state; this module invents none');
  const throwing = { state: {}, render: () => 'node2', load: () => { throw new Error('boom'); } };
  assert.equal(lifecycle.render(throwing, 'w'), 'node2', 'a synchronous throw still returns the painted node');

  // A surface without a load (a read-only renderer) is rendered and otherwise untouched.
  let renders = 0;
  assert.equal(lifecycle.render({ render: () => { renders += 1; return 'plain'; } }, 'p'), 'plain');
  assert.equal(renders, 1);
  assert.equal(lifecycle.render(null, 'p'), null, 'a missing surface is null, never a throw');
});

// ── the wiring (index.html / sw.js) ──────────────────────────────────────────────────────────────
test('the phone page ships the picker row and the search sheet, and pre-caches all three scripts', () => {
  assert.match(S.PHONE_INDEX_SOURCE, /<div id="pool-from-banner"[^>]*><\/div>/, 'the hand-over banner host');
  assert.match(S.PHONE_INDEX_SOURCE, /id="machine-search-sheet"/, 'the search sheet');
  assert.match(S.PHONE_INDEX_SOURCE, /id="machine-search-input"/, 'the search field');
  assert.match(S.PHONE_INDEX_SOURCE, /id="machine-search-list"/, 'the grouped list');
  assert.match(S.PHONE_INDEX_SOURCE, /id="machine-search-count"/);
  assert.match(S.PHONE_INDEX_SOURCE, /id="new-session-machine-row"/, 'the row that opens the sheet in search mode');
  // Script order is the load order: shared presenters, then the failover module, then the page.
  // (Match the script TAG, not the bare path — the comments above the tags mention /m/app.js too.)
  const tag = (src) => S.PHONE_INDEX_SOURCE.indexOf('<script src="' + src);
  const shared = tag('/js/machine-pool-shared.js');
  const access = tag('/js/machine-access-shared.js');
  const failover = tag('/m/pool-failover.js');
  const page = tag('/m/machines.js');
  const app = tag('/m/app.js');
  assert.ok(shared > 0 && shared < app, 'the shared presenters load before the app');
  assert.ok(access > shared && access < app, 'the machine-access presenters load after the pool module and before the app');
  assert.ok(failover > shared && failover < app, 'the failover module loads before the app');
  assert.ok(page > failover && page < app, 'the machines page loads before the app');
  assert.match(S.PHONE_INDEX_SOURCE, /<link rel="stylesheet" href="\/css\/machine-access\.css\?v=__CTM_MOBILE_ASSET__">/,
    'the pairing/access polish stylesheet is loaded once, with the mobile asset epoch');
  // Offline shell: every asset the Machines experience needs is precached, so a phone that boots with no
  // signal still has it. The list is PARSED here (one entry per line of the SHELL_ASSETS literal) rather
  // than substring-matched, so a mention in a comment cannot pass for an entry.
  const shellStart = S.PHONE_SW_SOURCE.indexOf('const SHELL_ASSETS = [');
  const shellEnd = S.PHONE_SW_SOURCE.indexOf('];', shellStart);
  assert.ok(shellStart > 0 && shellEnd > shellStart, 'SHELL_ASSETS is a literal array in public/m/sw.js');
  const shellAssets = S.PHONE_SW_SOURCE.slice(shellStart, shellEnd)
    .split('\n')
    .map((line) => (line.match(/^\s*'([^']+)',/) || [])[1])
    .filter(Boolean);
  for (const asset of [
    '/js/machine-pool-shared.js?v=__CTM_MOBILE_ASSET__',
    '/js/machine-access-shared.js?v=__CTM_MOBILE_ASSET__',
    '/css/machine-access.css?v=__CTM_MOBILE_ASSET__',
    '/m/pool-failover.js?v=__CTM_MOBILE_ASSET__',
    '/m/machines.js?v=__CTM_MOBILE_ASSET__',
  ]) {
    assert.ok(shellAssets.includes(asset), asset + ' is a SHELL_ASSETS entry');
  }
  // The old inline card is gone — no register/remove markup survives the replacement.
  assert.doesNotMatch(S.PHONE_INDEX_SOURCE, /machine-register/, 'the old inline register form is deleted');
  assert.doesNotMatch(S.PHONE_APP_SOURCE, /data-machine-register/, 'and so is its handler');
});

test('the phone page caches no machine setting — the dial cache is the only client state', () => {
  // Machine settings are MACHINE-OWNED: they live on the machine the row describes and are
  // written only through POST /api/machine-self. The one thing the phone remembers locally is the
  // dial cache, and that lives in public/m/pool-failover.js alone.
  assert.doesNotMatch(S.PAGE_SOURCE, /\blocalStorage\s*\./, 'no machine setting in localStorage');
  assert.doesNotMatch(S.PAGE_SOURCE, /\bsessionStorage\s*\./);
  assert.doesNotMatch(S.PAGE_SOURCE, /document\.cookie/);
  const keys = [...S.PAGE_SOURCE.matchAll(/'(ctm\.[a-z.]+)'/g)].map((match) => match[1]);
  assert.deepStrictEqual([...new Set(keys)], [], 'the page names no storage key at all');
  // The settings write is the machine-scoped POST, exactly as on the desktop page.
  assert.match(S.PAGE_SOURCE, /return '\/api\/machine-self' \+ \(id \? '\?machine=' \+ encodeURIComponent\(id\) : ''\);/,
    'a member\'s setting is addressed to that member, never to this origin');
  assert.match(S.PAGE_SOURCE, /api\(selfPath\(instanceId\), \{ method: 'POST'/, 'and written through the same wrapper');
});

S.APP_OUTBOX_SLICE = loadPhone.sliceSource(S.PHONE_APP_SOURCE, '  function phonePlainStorage()', '  async function acceptRemoteOutboxEntryDurably');


test('persistRemoteOutbox keeps the presence marker in step with the queue — presence only', () => {
  const { context, map } = loadPhone.loadOutboxMarkerHarness();
  assert.strictEqual(map.has(PENDING_KEY), false, 'a phone with no queue has no marker');

  // One queued entry → the marker appears, even though no private lease exists yet.
  context.state.remoteOutbox = [{ id: 'entry-1', command: { type: 'session.send_message', body: { text: 'secret draft' } } }];
  assert.strictEqual(context.persistRemoteOutbox(), false, 'with no lease the leased mirror is skipped');
  assert.strictEqual(map.get(PENDING_KEY), '1');
  assert.deepStrictEqual([...map.keys()], [PENDING_KEY], 'presence only — no entry, no id, no draft text');

  // The queue empties → the marker goes away with it.
  context.state.remoteOutbox = [];
  context.persistRemoteOutbox();
  assert.strictEqual(map.has(PENDING_KEY), false, 'an emptied queue clears the marker');
  assert.strictEqual(context.window.CtmPoolFailover.readOutboxPendingMarker(context.window.localStorage), false);
});

test('a blocked localStorage leaves the marker unreadable/unwritable — the boot seam never throws', () => {
  const { context, map } = loadPhone.loadOutboxMarkerHarness({ blockedStorage: true });
  context.state.remoteOutbox = [{ id: 'entry-1' }];
  assert.strictEqual(context.persistRemoteOutbox(), false, 'a private-mode getter throws inside, never out');
  assert.strictEqual(map.size, 0);
  assert.strictEqual(context.syncPoolOutboxPendingMarker(), false);
});

test('every app.js clear path and the boot seam itself go through the shared marker', () => {
  // The seam reads the marker (and ORs the in-memory length in, so the prompt can never under-report).
  assert.match(S.PHONE_APP_SOURCE,
    /hasUnsentOutbox: !!failover\.readOutboxPendingMarker\?\.\(phonePlainStorage\(\)\) \|\| state\.remoteOutbox\.length > 0,/,
    'the boot-failure call reads the presence marker, not the leased queue');
  // persistRemoteOutbox mirrors on every persist…
  assert.match(S.APP_OUTBOX_SLICE, /function persistRemoteOutbox\(options = \{\}\) \{\n\s+syncPoolOutboxPendingMarker\(\);/,
    'the mirror runs before the early returns, so it cannot be skipped');
  // …and every site that clears the queue mirrors too (the app has exactly two `= []` clears).
  const lines = S.PHONE_APP_SOURCE.split('\n');
  const clears = lines.map((line, index) => ({ line, index })).filter((entry) => /state\.remoteOutbox = \[\];/.test(entry.line));
  assert.ok(clears.length >= 2, 'expected the two clear paths (unattached lease, retired lease)');
  for (const clear of clears) {
    const window3 = lines.slice(clear.index, clear.index + 3).join('\n');
    assert.match(window3, /syncPoolOutboxPendingMarker\(\)/, 'clear path at line ' + (clear.index + 1) + ' must clear the marker too');
  }
  // The marker key lives in exactly one place — the shared module — never re-typed in app.js.
  assert.doesNotMatch(S.PHONE_APP_SOURCE, /['"]ctm\.pool\.outboxPending['"]/, 'app.js types no storage key literal of its own');
  assert.match(S.PHONE_FAILOVER_SOURCE, /var POOL_OUTBOX_PENDING_KEY = 'ctm\.pool\.outboxPending';/);
});

// A card with no sample must render no number, never a fake "0%": Number(null) is 0, so the shared
// helper (used by both surfaces) renders nothing for a missing value.
test('shared: machineFormatPct renders nothing for a missing value, never a fake 0%', () => {
  const context = { Number, Math, String };
  vm.createContext(context);
  vm.runInContext(S.HUB_BRIDGE_SOURCE, context, { filename: 'js/machine-pool-hub-bridge.js' });
  vm.runInContext(S.SHARED_SOURCE, context, { filename: 'js/machine-pool-shared.js' });
  assert.strictEqual(context.machineFormatPct(null), '');
  assert.strictEqual(context.machineFormatPct(undefined), '');
  assert.strictEqual(context.machineFormatPct(''), '');
  assert.strictEqual(context.machineFormatPct(0), '0%');
  assert.strictEqual(context.machineFormatPct(41.6), '42%');
});

// Gate finding (dangling-global-lint): the shared helper reached for m/app.js's private
// relativeAgeText, which no global ever names, so the phone printed a locale timestamp while the
// desktop said "5m ago". The shared module now owns the buckets for both surfaces.
test('shared: machineAgoText gives both surfaces the same relative age, with an injected clock', () => {
  const context = { Number, Math, String, Date };
  vm.createContext(context);
  vm.runInContext(S.HUB_BRIDGE_SOURCE, context, { filename: 'js/machine-pool-hub-bridge.js' });
  vm.runInContext(S.SHARED_SOURCE, context, { filename: 'js/machine-pool-shared.js' });
  const NOW = 1_800_000_000_000;
  assert.strictEqual(context.machineAgoText(0, NOW), 'never seen');
  assert.strictEqual(context.machineAgoText(NOW - 30_000, NOW), 'just now');
  assert.strictEqual(context.machineAgoText(NOW - 5 * 60_000, NOW), '5m ago');
  assert.strictEqual(context.machineAgoText(NOW - 3 * 3_600_000, NOW), '3h ago');
  assert.strictEqual(context.machineAgoText(NOW - 2 * 86_400_000, NOW), '2d ago');
  assert.strictEqual(context.machineAgoText(new Date(NOW - 5 * 60_000).toISOString(), NOW), '5m ago');
});

// ── PHONE = DESKTOP PARITY for the Agents fact ─────────────────────────────
// The phone card renders the SAME shared machineAgentText with the row's `agentPresence`, so the
// DeepSeek Harness is named on the phone exactly when it is named on the desktop.
test('the phone Agents fact lists DeepSeek Harness only on an explicit dsh === true', () => {
  const { surface } = loadPhone.mountPage([]);
  const signedIn = { claude: 'signed_in', codex: 'signed_in', checkedAt: NOW };

  const has = surface.machineCardHtml(S.box('box-1', { agents: signedIn, agentPresence: { dsh: true }, stats: S.freshStats() }), null);
  assert.strictEqual(loadPhone.phoneFactValue(has, 'Agents'), 'Claude signed in · Codex signed in · DeepSeek Harness');

  const lacks = surface.machineCardHtml(S.box('box-2', { agents: signedIn, agentPresence: { dsh: false }, stats: S.freshStats() }), null);
  assert.strictEqual(loadPhone.phoneFactValue(lacks, 'Agents'), 'Claude signed in · Codex signed in', 'an explicit "no" adds nothing');

  const unread = surface.machineCardHtml(S.box('box-3', { agents: signedIn, agentPresence: { dsh: null }, stats: S.freshStats() }), null);
  assert.strictEqual(loadPhone.phoneFactValue(unread, 'Agents'), 'Claude signed in · Codex signed in', 'unknown is not "missing"');

  const legacy = surface.machineCardHtml(S.box('box-4', { agents: signedIn, stats: S.freshStats() }), null);
  assert.strictEqual(loadPhone.phoneFactValue(legacy, 'Agents'), 'Claude signed in · Codex signed in', 'an older hub row has no field');
});

test('the phone and the desktop render the same Agents bytes for the same row', () => {
  const { surface } = loadPhone.mountPage([]);
  const agents = { claude: 'signed_out', codex: 'signed_in', checkedAt: NOW };
  const context = { console, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, isFinite: Number.isFinite };
  vm.createContext(context);
  vm.runInContext(S.HUB_BRIDGE_SOURCE, context, { filename: 'js/machine-pool-hub-bridge.js' });
  vm.runInContext(S.SHARED_SOURCE, context, { filename: 'js/machine-pool-shared.js' });

  for (const presence of [{ dsh: true }, { dsh: false }, { dsh: null }, undefined]) {
    const phone = loadPhone.phoneFactValue(surface.machineCardHtml(S.box('box-1', { agents, agentPresence: presence, stats: S.freshStats() }), null), 'Agents');
    assert.strictEqual(phone, context.machineAgentText(agents, presence), 'phone fact === shared presenter bytes');
  }
  // …and the desktop wrapper is the same function, so the two surfaces cannot drift.
  assert.strictEqual(context.machineAgentText(agents, { dsh: true }), 'Claude signed out · Codex signed in · DeepSeek Harness');
});

test('the phone Power fact text equals the desktop card\'s, for the same row + history', () => {
  const HOUR = 60 * 60 * 1000;
  const rowSample = S.sample({ power: { onAC: true, lastSleepAt: NOW - 5000, lastWakeAt: NOW - 1000 } });
  const history = [S.sample({ at: NOW - 60_000, power: { onAC: true, lastSleepAt: NOW - 6 * HOUR, lastWakeAt: 0 } })];
  const machine = S.box('box-1', { stats: { sample: rowSample, checkedAt: NOW } });

  const { surface } = loadPhone.mountPage([machine]);
  surface.state.histories = { 'box-1': history };
  const phone = loadPhone.phonePowerValue(surface.machineCardHtml(surface.state.machines[0], history));
  assert.ok(phone, 'the phone card has a Power fact');
  assert.strictEqual(phone, loadPhone.desktopPowerText(machine.stats.sample, history, NOW),
    'phone and desktop render the same Power bytes');
  assert.strictEqual(phone, 'AC · slept 2× in 24 h (last just now)');

  // On battery the phone says exactly what the desktop says.
  const battery = S.box('box-2', { stats: { sample: S.sample({ power: { onAC: false, lastSleepAt: null, lastWakeAt: null } }), checkedAt: NOW } });
  const onBattery = loadPhone.mountPage([battery]);
  const phoneBattery = loadPhone.phonePowerValue(onBattery.surface.machineCardHtml(onBattery.surface.state.machines[0], null));
  assert.strictEqual(phoneBattery, loadPhone.desktopPowerText(battery.stats.sample, null, NOW));
  assert.strictEqual(phoneBattery, 'On battery — lid close will sleep it');

  // No power sample → no Power fact on either surface (factRow/statBlock both drop an empty value).
  const plain = S.box('box-3', { stats: { sample: S.sample({}), checkedAt: NOW } });
  const noPower = loadPhone.mountPage([plain]);
  assert.strictEqual(loadPhone.phonePowerValue(noPower.surface.machineCardHtml(noPower.surface.state.machines[0], null)), null);
  assert.strictEqual(loadPhone.desktopPowerText(plain.stats.sample, null, NOW), '');
});

// ── the phone twin of the Skills row line + the Review sheet ──────────────
// PHONE = DESKTOP PARITY: same states, same actions, same wording as public/js/app/machines-page.js
// (tests/machines-page.test.js proves the desktop half of each of these). The no-skills case is a byte pin
// against the card from before the Skills line, for the SAME fixture in THIS harness: a machine with no `skills` block renders
// exactly the bytes it rendered before, and the phone grows no skill markup it does not need.
// This repair deliberately changes only the metric region of the historical byte pin.
function phoneSparklessHtml(html) {
  return String(html).replace(/<div class="mp-sparks">[\s\S]*?<div class="mp-facts">/, '<div class="mp-facts">');
}

/**
 * The bytes between two landmarks. The access change added ONE always-on fact to every card, so a whole-card byte
 * pin would have to be re-built from the implementation under test (a tautology). Instead the
 * historical golden is sliced into its regions and each REGION is compared directly: the action block
 * must be the historical bytes, and the fact list must still START with the historical facts with
 * exactly the one new access fact appended.
 */
function phoneRegionBetween(html, startNeedle, endNeedle) {
  const source = String(html);
  const start = source.indexOf(startNeedle);
  if (start === -1) return null;
  const end = source.indexOf(endNeedle, start + startNeedle.length);
  if (end === -1) return null;
  return source.slice(start + startNeedle.length, end);
}

const PHONE_FACTS_OPEN = '<div class="mp-facts">';
const PHONE_ACTIONS_OPEN = '<div class="mp-actions">';

/** The fact list's INNER bytes — the region between the container open and its own closing `</div>`. */
function phoneFactsInner(html) {
  const region = phoneRegionBetween(html, PHONE_FACTS_OPEN, PHONE_ACTIONS_OPEN);
  return region === null ? null : region.replace(/<\/div>$/, '');
}

S.PROMPT_DIFF_SOURCE = fs.readFileSync(path.join(S.ROOT, 'public', 'js', 'prompt-diff.js'), 'utf8');



S.skillsBlock = (extra) => Object.assign({
  sentTreeHash: 'tree-1',
  sentAt: NOW,
  sentCount: 12,
  heldBack: [],
  pushError: null,
  onBox: [],
  checkedAt: NOW,
  excludePlugins: [],
  plugins: [],
}, extra || {});

S.skilled = (extra) => S.box('box-1', { skills: S.skillsBlock(extra) });

test('the phone card for a machine with no skills block adds no skills byte (and only the access fact)', () => {
  const { surface } = loadPhone.mountPage([S.box('box-1')]);
  const html = surface.machineCardHtml(surface.state.machines[0], null);
  assert.ok(!html.includes('mp-skills'), 'a null skills block adds no skills byte');
  assert.ok(!html.includes('mp-models'), 'and no models byte either');
  // The card is the SHARED shell now, so the historical byte pin is replaced by the same rule
  // read off the card's own structure: the four member actions and nothing else, the four sections
  // (details / agents / access / role — no skills section), and EXACTLY one internet-access fact.
  assert.strictEqual((html.match(/data-machine-(new-session|toggle|remove)=/g) || []).length, 4,
    'the four member actions, and no more');
  assert.strictEqual((html.match(/data-section=/g) || []).length, 4, 'details / agents / access / role, no skills section');
  assert.strictEqual((html.match(/data-net-scope=/g) || []).length, 1, 'exactly ONE access fact was added');
  assert.match(html, /data-net-state="unknown"/, 'a row this hub never read is Unknown — never Off');
  assert.doesNotMatch(html, /data-net-state="off"/, 'and never an Off the server did not say');
  const withLine = surface.machineCardHtml(S.skilled({ sentCount: 3 }), null);
  assert.notStrictEqual(withLine, html);
  assert.ok(withLine.includes('Skills: 3 sent'));
});

test('the phone renders the SAME line text the desktop page renders', () => {
  const { surface } = loadPhone.mountPage([]);
  const line = surface.skillsLineText(S.skilled({
    sentCount: 12,
    heldBack: [{ agent: 'claude', name: 'a', reason: 'platform' }, { agent: 'codex', name: 'b', reason: 'too_large' }],
    onBox: [{ agent: 'claude', name: 'own', state: 'new_on_box' }, { agent: 'claude', name: 'same', state: 'same' }],
  }));
  assert.strictEqual(line, 'Skills: 12 sent · 2 held back · 1 new on Box box-1');
  assert.strictEqual(surface.skillsLineText(S.skilled({ sentCount: 4 })), 'Skills: 4 sent');
  assert.strictEqual(surface.skillsLineText(S.skilled({ pushError: { code: 'machine_unreachable' } })),
    'Skills: 12 sent · last push failed: machine_unreachable');
  assert.strictEqual(surface.skillsLineText(S.box('plain')), '', 'no block, no line');
  assert.strictEqual(surface.skillsRowHtml(S.box('plain')), '', 'and no row either');
});

test('Review is offered exactly when there is something to review', () => {
  const { surface } = loadPhone.mountPage([]);
  const hasReview = (machine) => surface.skillsRowHtml(machine).includes('data-machine-review="box-1"');
  assert.ok(hasReview(S.skilled({ heldBack: [{ agent: 'claude', name: 'a', reason: 'platform' }] })));
  assert.ok(hasReview(S.skilled({ onBox: [{ agent: 'claude', name: 'own', state: 'new_on_box' }] })));
  assert.ok(hasReview(S.skilled({ plugins: ['deploy-helper'] })));
  assert.ok(!hasReview(S.skilled({ onBox: [{ agent: 'claude', name: 'same', state: 'same' }] })));
  assert.ok(!hasReview(S.skilled({ plugins: ['deploy-helper'], excludePlugins: ['deploy-helper'] })));
});

// ── the phone twin of the row's Models line
// and the Review sheet's Models section. PHONE = DESKTOP PARITY: the same states, the same strings,
// asserted here against the same fixtures tests/machines-page.test.js uses for the desktop half.
// The byte pin: `models: null` (or no key at all) renders exactly the phone card from before Models.

// The row's `models` block, exactly as lib/machine-registry.js's `_modelsBlockFrom` emits it.
S.modelsBlock = (extra) => Object.assign({
  checkedAt: NOW,
  usable: 7,
  unreachable: [],
  delegate: [],
  native: { claude: { signedIn: true }, codex: { signedIn: false } },
}, extra || {});

S.unreachableRoute = (extra) => Object.assign({
  id: 'corporate-modal',
  type: 'modal',
  origin: 'https://buildhost.example',
}, extra || {});

S.delegatePick = (extra) => Object.assign({
  agent: 'claude',
  routeId: 'corporate-modal',
  model: 'deepseek-v4p1-flash',
  reach: 'unreachable',
}, extra || {});

S.modelled = (extra) => S.box('box-1', { models: S.modelsBlock(extra) });
S.skilledModelled = (skillsExtra, modelsExtra) => S.box('box-1', {
  skills: S.skillsBlock(skillsExtra),
  models: S.modelsBlock(modelsExtra),
});

test('the phone card for a machine with models: null adds no models byte (and only the access fact)', () => {
  const { surface } = loadPhone.mountPage([S.box('box-1')]);
  const noKey = surface.machineCardHtml(surface.state.machines[0], null);
  const nullOnly = loadPhone.mountPage([S.box('box-1', { models: null })]);
  const explicitNull = nullOnly.surface.machineCardHtml(nullOnly.surface.state.machines[0], null);
  // The card is the SHARED shell, so the historical byte pin is replaced by the same rule read off
  // the card's own structure: the four member actions and nothing else, no skills/models section, and
  // EXACTLY one internet-access fact.
  const shape = (card) => ({
    actions: (card.match(/data-machine-(new-session|toggle|remove)=/g) || []).length,
    sections: (card.match(/data-section=/g) || []).length,
    netFacts: (card.match(/data-net-scope=/g) || []).length,
  });
  for (const [label, card] of [['the key absent', noKey], ['an explicit null', explicitNull]]) {
    assert.deepStrictEqual(shape(card), { actions: 4, sections: 4, netFacts: 1 },
      `${label}: the four actions, the four sections, and exactly one access fact`);
    assert.ok(!card.includes('mp-skills') && !card.includes('mp-models'),
      `${label}: no skills or models byte without a block`);
  }
  assert.strictEqual(noKey, explicitNull, 'a row without the key and an explicit null render the same bytes');
  assert.ok(!explicitNull.includes('mp-models'), 'no Models line without a block');
  const withBlock = surface.machineCardHtml(S.modelled({}), null);
  assert.notStrictEqual(withBlock, noKey);
  assert.ok(withBlock.includes('Models: 7 usable'));
});

test('the phone renders the SAME Models line text the desktop page renders', () => {
  const { surface } = loadPhone.mountPage([]);
  assert.strictEqual(surface.modelsLineText(S.modelled({})), 'Models: 7 usable');
  assert.strictEqual(surface.modelsLineText(S.modelled({ unreachable: [
    S.unreachableRoute(),
    S.unreachableRoute({ id: 'ollama-local', type: 'ollama', origin: 'http://127.0.0.1:11434' }),
  ] })), "Models: 7 usable · 2 can't be reached from Box box-1");
  assert.strictEqual(surface.modelsLineText(S.modelled({ usable: 0, unreachable: [S.unreachableRoute()] })),
    "Models: 0 usable · 1 can't be reached from Box box-1");
  assert.strictEqual(surface.modelsLineText(S.box('plain')), '', 'no block, no line');
  assert.strictEqual(surface.modelsRowHtml(S.box('plain')), '', 'and no row either');
  assert.strictEqual(surface.modelsRowHtml(S.box('plain', { models: null })), '');
});

test('the phone publishes modelsDelegateWarnings for the shared Delegate pane, in the desktop sentence', () => {
  // public/js/session-model-picker.js falls back to CtmPhoneMachines.modelsDelegateWarnings when the
  // desktop page global is absent (PHONE = DESKTOP PARITY); the export must exist at module scope and
  // word exactly what the phone card itself words.
  const api = loadPhone.loadPhoneMachines();
  // (deepEqual, not deepStrictEqual: the arrays are built in the sandbox realm.)
  assert.equal(typeof api.modelsDelegateWarnings, 'function', 'exported without create()');
  assert.deepEqual(api.modelsDelegateWarnings(S.modelled({ delegate: [
    S.delegatePick(),
    S.delegatePick({ agent: 'codex', model: 'gpt-5.6-sol', reach: 'no_server' }),
    S.delegatePick({ agent: 'codex', routeId: 'local-deepseek', model: 'deepseek-v4p1-flash', reach: 'reachable' }),
  ] })), [
    "/delegate on Box box-1 uses deepseek-v4p1-flash through a route Box box-1 can't reach.",
    "/delegate on Box box-1 uses gpt-5.6-sol through a route Box box-1 can't reach.",
  ]);
  assert.deepEqual(api.modelsDelegateWarnings(S.modelled({})), []);
  assert.deepEqual(api.modelsDelegateWarnings(S.box('plain')), [], 'no block, no sentence');
  assert.deepEqual(api.modelsDelegateWarnings(null), []);
});

test('Review is offered exactly when the Models block has something to show', () => {
  const { surface } = loadPhone.mountPage([]);
  const hasReview = (machine) => surface.modelsRowHtml(machine).includes('data-machine-review="box-1"');
  assert.ok(hasReview(S.modelled({ unreachable: [S.unreachableRoute()] })), 'a route the box cannot reach');
  assert.ok(hasReview(S.modelled({ delegate: [S.delegatePick()] })), 'a /delegate pick that names one');
  assert.ok(hasReview(S.modelled({ unreachable: [S.unreachableRoute({ type: 'ollama' })] })), 'ollama with no listener');
  assert.ok(!hasReview(S.modelled({})), 'a block with nothing wrong is not reviewable');
  assert.ok(!hasReview(S.modelled({ delegate: [S.delegatePick({ reach: 'reachable' })] })));
  assert.ok(!hasReview(S.modelled({ delegate: [S.delegatePick({ reach: 'unknown' })] })));
});

test('a /delegate pick on a route the box cannot reach warns in the desktop sentence', () => {
  const { surface } = loadPhone.mountPage([]);
  const html = surface.modelsRowHtml(S.modelled({
    unreachable: [S.unreachableRoute()],
    delegate: [
      S.delegatePick(),
      S.delegatePick({ agent: 'codex', model: 'gpt-5.6-sol', reach: 'no_server' }),
      S.delegatePick({ agent: 'codex', routeId: 'local-deepseek', model: 'deepseek-v4p1-flash', reach: 'reachable' }),
    ],
  }));
  assert.ok(html.includes("/delegate on Box box-1 uses deepseek-v4p1-flash through a route Box box-1 can't reach."));
  assert.ok(html.includes("/delegate on Box box-1 uses gpt-5.6-sol through a route Box box-1 can't reach."));
  assert.strictEqual((html.match(/\/delegate on Box box-1/g) || []).length, 2);
});

test('the phone sheet gains the same Models section, after the skills sections', () => {
  const { surface } = loadPhone.mountPage([]);
  const html = surface.reviewSheetHtml(S.skilledModelled({}, {
    unreachable: [
      S.unreachableRoute(),
      S.unreachableRoute({ id: 'ollama-local', type: 'ollama', origin: 'http://127.0.0.1:11434' }),
    ],
    delegate: [
      S.delegatePick(),
      S.delegatePick({ agent: 'codex', routeId: 'local-deepseek', model: 'deepseek-v4p1-flash', reach: 'reachable' }),
    ],
  }));
  assert.ok(html.includes('Skills and models on Box box-1'), 'the sheet names both blocks it shows');
  assert.ok(html.indexOf('data-section="plugins"') < html.indexOf('data-section="models"'),
    'Models is the last section, after the three skills ones');
  assert.ok(html.includes('Models on Box box-1'));
  assert.ok(html.includes('data-route="corporate-modal"'));
  assert.ok(html.includes('modal · https://buildhost.example'));
  assert.ok(html.includes("can't be reached from Box box-1"));
  assert.ok(html.includes('nothing is running there'));
  assert.ok(html.includes('data-agent="codex"'));
  assert.ok(html.includes('deepseek-v4p1-flash · route local-deepseek'));
  assert.ok(html.includes('can be reached from Box box-1'));
  // The Remove control turned this from "no action at all" into "an action, on exactly the rows that can carry one":
  // the box's own unreachable routes (the desktop sentence, the desktop classes modulo the prefix).
  assert.ok(html.includes('data-role="models-remove"'), 'the unreachable rows bring the Remove control');
  assert.ok(html.includes('>Remove from Box box-1</button>'), 'named for the machine, like the confirm');
  assert.ok(!html.includes('Use on'), 'and no copy action either');
});

test('a phone block whose routes are all reachable names no row and offers no control', () => {
  const { surface } = loadPhone.mountPage([]);
  const html = surface.reviewModelsHtml(S.modelled({ delegate: [S.delegatePick({ reach: 'reachable' })] }));
  assert.ok(html.includes('Every route on this machine can be reached.'));
  assert.ok(!html.includes('data-route='), 'nothing unreachable, nothing to list');
  assert.ok(!html.includes('Remove'), 'nothing unreachable → no control, not even the word');
  assert.strictEqual(surface.reviewModelsHtml(S.box('plain')), '', 'no models block, no Models section');
});

test('the phone tick sits on the unreachable rows only — never on a /delegate row', () => {
  const { surface } = loadPhone.mountPage([]);
  const html = surface.reviewModelsHtml(S.modelled({
    unreachable: [S.unreachableRoute()],
    delegate: [S.delegatePick()],
  }));
  const rows = html.match(/<li class="mp-review-item"[^>]*>[\s\S]*?<\/li>/g) || [];
  const routeRow = rows.filter((row) => row.includes('data-route='));
  const agentRow = rows.filter((row) => row.includes('data-agent='));
  assert.strictEqual(routeRow.length, 1);
  assert.strictEqual(agentRow.length, 1);
  assert.ok(routeRow[0].includes('data-role="models-pick"'), 'the unreachable row carries the tick');
  assert.ok(routeRow[0].includes('value="corporate-modal"'), 'its value is the route id the box knows');
  assert.ok(routeRow[0].includes('aria-label="Remove corporate-modal from Box box-1"'));
  assert.ok(!agentRow[0].includes('models-pick'), 'the /delegate row names no route of its own');
  assert.ok(html.indexOf('data-role="models-remove"') > html.indexOf('</ul>'), 'the button is BELOW the list');
  assert.ok(html.includes('disabled>'), 'and starts disabled: nothing is ticked yet');
});

test('the phone button is armed by a tick and disarmed again when the tick comes off', () => {
  const machines = [S.modelled({ unreachable: [S.unreachableRoute()] })];
  const h = loadPhone.mountModelsPhone({ machines });
  const dialog = h.surface.openReviewSheet('box-1');
  assert.ok(dialog, 'the sheet opened');
  const button = loadPhone.makePhoneNode('button');
  const boxes = [];
  dialog.overlay.querySelector = (selector) => (String(selector) === '[data-role="models-remove"]' ? button : null);
  dialog.overlay.querySelectorAll = (selector) => (String(selector) === '[data-role="models-pick"]' ? boxes : []);
  assert.strictEqual(h.surface.modelsPicked(), 0);
  assert.strictEqual(button.disabled, true, 'nothing ticked → nothing to remove');
  boxes.push({ checked: true, value: 'corporate-modal' });
  assert.strictEqual(h.surface.modelsPicked(), 1);
  assert.strictEqual(button.disabled, false, 'one tick → armed');
  boxes[0].checked = false;
  assert.strictEqual(h.surface.modelsPicked(), 0);
  assert.strictEqual(button.disabled, true, 'and back off with the tick');
});

test('the phone confirm is exact, a cancel is not a request, and only the ticked ids travel', async () => {
  const machines = [S.modelled({
    unreachable: [
      S.unreachableRoute(),
      S.unreachableRoute({ id: 'ollama-local', type: 'ollama', origin: 'http://127.0.0.1:11434' }),
    ],
  })];
  const h = loadPhone.mountModelsPhone({ machines });
  const dialog = h.surface.openReviewSheet('box-1');
  assert.ok(dialog);
  const noteNode = loadPhone.makePhoneNode('p');
  const boxes = [{ checked: true, value: 'corporate-modal' }, { checked: false, value: 'ollama-local' }];
  dialog.overlay.querySelector = (selector) => (String(selector) === '[data-role="review-note"]' ? noteNode : null);
  dialog.overlay.querySelectorAll = (selector) => (String(selector) === '[data-role="models-pick"]' ? boxes : []);

  const cancelling = loadPhone.mountModelsPhone({ machines, confirmValue: false });
  const cancelDialog = cancelling.surface.openReviewSheet('box-1');
  cancelDialog.overlay.querySelector = (selector) => (String(selector) === '[data-role="review-note"]' ? noteNode : null);
  cancelDialog.overlay.querySelectorAll = (selector) => (String(selector) === '[data-role="models-pick"]' ? boxes : []);
  assert.strictEqual(await cancelling.surface.removeModels('box-1', loadPhone.makePhoneNode('button')), false);
  assert.deepStrictEqual(cancelling.confirms,
    ['Deletes these routes and their keys from Box box-1. This hub keeps its own copies.'],
    'the confirm says exactly what happens, and what does not');
  assert.strictEqual(cancelling.calls.filter((call) => call.path.endsWith('/models/remove')).length, 0,
    'a cancelled confirm is not a request');
  assert.strictEqual(noteNode.textContent, '', 'and the sheet stays silent — the user already said no');

  assert.strictEqual(await h.surface.removeModels('box-1', loadPhone.makePhoneNode('button')), true);
  const posts = h.calls.filter((call) => call.path === '/api/machines/box-1/models/remove');
  assert.strictEqual(posts.length, 1, 'exactly one POST');
  assert.strictEqual(posts[0].method, 'POST');
  assert.deepStrictEqual(S.plain(posts[0].body), { routeIds: ['corporate-modal'] },
    'only the ticked id — the unticked route is not swept up');
  assert.ok(h.calls.filter((call) => call.path === '/api/machines').length >= 1, 'the sheet is re-read');
  assert.strictEqual(noteNode.textContent, 'Removed 1 from Box box-1', 'the note counts what went');

  // The `missing` half travels the desktop's sentence, verbatim.
  const miss = loadPhone.mountModelsPhone({ machines, reply: { ok: true, removed: ['corporate-modal'], missing: ['ollama-local'] } });
  const missDialog = miss.surface.openReviewSheet('box-1');
  missDialog.overlay.querySelector = (selector) => (String(selector) === '[data-role="review-note"]' ? noteNode : null);
  missDialog.overlay.querySelectorAll = (selector) => (String(selector) === '[data-role="models-pick"]' ? boxes : []);
  noteNode.textContent = '';
  assert.strictEqual(await miss.surface.removeModels('box-1', loadPhone.makePhoneNode('button')), true);
  assert.strictEqual(noteNode.textContent, 'Removed 1 from Box box-1 · 1 already gone',
    'what went, then what was already gone — the same words as the desktop');
});

test('a phone refusal is the server\'s own code, verbatim', async () => {
  const machines = [S.modelled({ unreachable: [S.unreachableRoute()] })];
  const h = loadPhone.mountModelsPhone({
    machines,
    reject: Object.assign(new Error('step_up_required'), { status: 403, payload: { ok: false, code: 'step_up_required' } }),
  });
  const dialog = h.surface.openReviewSheet('box-1');
  const noteNode = loadPhone.makePhoneNode('p');
  dialog.overlay.querySelector = (selector) => (String(selector) === '[data-role="review-note"]' ? noteNode : null);
  dialog.overlay.querySelectorAll = (selector) => (String(selector) === '[data-role="models-pick"]'
    ? [{ checked: true, value: 'corporate-modal' }] : []);
  assert.strictEqual(await h.surface.removeModels('box-1', loadPhone.makePhoneNode('button')), false);
  assert.strictEqual(noteNode.textContent, 'step_up_required', 'the named refusal, verbatim');
  assert.strictEqual(noteNode.className, 'mp-review-note bad', 'and it reads as a refusal');
});

test('the Review sheet is bound to the SAME delegated dispatcher as the card (it mounts on document.body, outside the card)', () => {
  // mountDialog appends the overlay to document.body; the card's click/change listeners never see a
  // tap inside it. bindSheet() must therefore bind the overlay itself, or every data-review-* control
  // in the sheet (Import, Save, Remove from <box>) is dead on the phone.
  const sheet = /function bindSheet\(\) \{[\s\S]*?\n    \}/.exec(S.PAGE_SOURCE);
  assert.ok(sheet, 'bindSheet exists');
  assert.match(sheet[0], /bind\(dialog\.overlay\)/, 'the sheet overlay is bound to the delegated dispatcher');
  assert.match(S.PAGE_SOURCE, /scope\.dataset\.mpBound === '1'\) return false/, 'bind() stays idempotent per scope');
});

test('the phone wires the control through the sheet\'s one delegated dispatcher', () => {
  assert.match(S.PAGE_SOURCE, /closest\('\[data-role="models-remove"\]'\)/, 'the click is delegated, like every other sheet action');
  assert.match(S.PAGE_SOURCE, /removeModels\(review\.instanceId, removeModelsNode\)/,
    'the id is the open sheet\'s own — never read back out of the markup');
  assert.match(S.PAGE_SOURCE, /addEventListener\('change',[\s\S]*?\[data-role="models-pick"\]/,
    'and ONE delegated change listener arms the button');
  assert.strictEqual((S.PAGE_SOURCE.match(/setTimeout\(/g) || []).length, 1, 'still the module\'s ONLY timer');
});

// ── "Use on <box>" — the phone half of the
// From-this-hub subsection. Same rows, same states, same wording and the same single request as the
// desktop (tests/machines-page.test.js has the twin), driven through injected deps only: a transport
// recorder, a confirm stub, and the harness's own nodes.

S.hubRoute = (extra) => Object.assign({
  id: 'local-qwen',
  type: 'openai',
  name: 'Qwen Flash',
  origin: 'http://127.0.0.1:11434',
}, extra || {});

// One read settling: setImmediate drains every pending microtask, so a fetch → paint chain is done.
S.settlePhone = () => new Promise((resolve) => setImmediate(resolve));

test('the phone subsection walks its four states — looking, none, refused, one row per route', async () => {
  const row = S.modelled({});
  // Nothing read yet: the open path fetches straight away, so this is the first paint.
  const fresh = loadPhone.mountCopyPhone({});
  assert.ok(fresh.surface.fromHubItemsHtml(row).includes('Looking for routes this hub has that Box box-1 lacks…'));
  assert.strictEqual(fresh.surface.fromHubHtml(S.box('plain')), '', 'no block, no subsection');
  assert.strictEqual(fresh.surface.fromHubItemsHtml(S.box('plain')), '');
  const section = fresh.surface.fromHubHtml(row);
  assert.ok(section.includes('data-section="from-hub"') && section.includes('<h5>From this hub</h5>'));
  assert.ok(section.includes('data-role="from-hub"'), 'the list is addressable in place');
  assert.ok(fresh.surface.reviewModelsHtml(S.modelled({ unreachable: [S.unreachableRoute()] }))
    .includes('data-section="from-hub"'), 'and it rides inside the Models section');

  // A read that came back with nothing to offer.
  const none = loadPhone.mountCopyPhone({ copyable: { ok: true, routes: [] } });
  assert.ok(none.surface.openReviewSheet('box-1'));
  await S.settlePhone();
  assert.strictEqual(none.surface.fromHubItemsHtml(row),
    '<li class="mp-review-empty">This hub has no other routes Box box-1 could use.</li>');

  // A read that was refused: the server's own code, verbatim.
  const refused = loadPhone.mountCopyPhone({
    copyableFails: Object.assign(new Error('machine_unreachable'), {
      status: 503, payload: { ok: false, code: 'machine_unreachable' },
    }),
  });
  assert.ok(refused.surface.openReviewSheet('box-1'));
  await S.settlePhone();
  assert.strictEqual(refused.surface.fromHubItemsHtml(row), '<li class="mp-review-note">machine_unreachable</li>');
  assert.strictEqual(refused.calls.filter((call) => call.path.endsWith('/models/copyable')).length, 1, 'no retry');

  // A read that brought routes: one row each, with the route's own name, type and origin.
  const loaded = loadPhone.mountCopyPhone({ copyable: { ok: true, routes: [
    S.hubRoute(),
    S.hubRoute({ id: 'corporate-modal', type: 'modal', name: '', origin: 'https://buildhost.example' }),
  ] } });
  assert.ok(loaded.surface.openReviewSheet('box-1'));
  await S.settlePhone();
  const html = loaded.surface.fromHubItemsHtml(row);
  const rows = html.match(/<li class="mp-review-item"[^>]*>[\s\S]*?<\/li>/g) || [];
  assert.strictEqual(rows.length, 2, 'one row per route');
  assert.ok(rows[0].includes('data-hub-route="local-qwen"'));
  assert.ok(rows[0].includes('<span class="mp-review-name">Qwen Flash</span>'), 'the route name');
  assert.ok(rows[0].includes('<span class="mp-review-meta">openai · http://127.0.0.1:11434</span>'), 'type · origin');
  assert.ok(rows[0].includes('data-role="models-copy"') && rows[0].includes('data-route-id="local-qwen"')
    && rows[0].includes('data-origin="http://127.0.0.1:11434"'), 'the button carries the id and the origin');
  assert.ok(rows[0].includes('>Use on Box box-1</button>'), 'and names the machine it would copy to');
  assert.ok(rows[1].includes('<span class="mp-review-name">corporate-modal</span>'),
    'a route with no name falls back to its id');
  assert.strictEqual((html.match(/data-role="models-copy"/g) || []).length, 2, 'exactly one control per row');
  // There is NO control that copies more than one route.
  assert.ok(!html.includes('checkbox'), 'no tick');
  assert.ok(!html.includes('models-pick') && !html.includes('models-remove'), 'and no Remove control either');
  assert.ok(!/Use all|Copy all|Use every|Use both/i.test(html), 'no bulk action, in any wording');
});

test('a hostile route name or origin cannot break the phone row or its attributes', async () => {
  // No `esc` injected here: this surface runs the module's OWN defaultEsc — the escaper production
  // uses — so the assertion is about shipped behaviour, not about a test double.
  const hostile = loadPhone.mountCopyPhone({ rawEsc: true, copyable: { ok: true, routes: [
    S.hubRoute({
      id: 'evil',
      type: '"><script>alert(1)</script>',
      name: '"><script>alert(2)</script>',
      origin: 'https://x.example/" onmouseover="alert(3)',
    }),
  ] } });
  assert.ok(hostile.surface.openReviewSheet('box-1'));
  await S.settlePhone();
  const html = hostile.surface.fromHubItemsHtml(S.modelled({}));
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /onmouseover="alert\(3\)"/);
  assert.ok(html.includes('data-hub-route="evil"'));
  assert.ok(html.includes('&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;</span>'), 'the row name is escaped');
  assert.ok(html.includes('data-origin="https://x.example/&quot; onmouseover=&quot;alert(3)"'),
    'and the origin, in the attribute the POST is built from');
});

test('the phone reads the hub\'s copyable routes ONCE per open, and a repaint is not a re-read', async () => {
  const h = loadPhone.mountCopyPhone({});
  assert.ok(h.surface.openReviewSheet('box-1'));
  await S.settlePhone();
  const reads = () => h.calls.filter((call) => call.path === '/api/machines/box-1/models/copyable').length;
  assert.strictEqual(reads(), 1, 'one read when the sheet opens');
  await h.surface.reviewRefresh();
  assert.strictEqual(reads(), 1, 'a repaint never re-reads');
  assert.ok(h.surface.fromHubItemsHtml(S.modelled({})).includes('Use on Box box-1'), 'the read is still the shown list');
});

test('the phone confirm is exact, a cancel is not a request, and only that route travels', async () => {
  const cancel = loadPhone.mountCopyPhone({ confirmValue: false });
  const cancelDialog = cancel.surface.openReviewSheet('box-1');
  await S.settlePhone();
  const button = loadPhone.makePhoneNode('button', { 'data-route-id': 'local-qwen', 'data-origin': 'http://127.0.0.1:11434' });
  assert.strictEqual(await cancel.surface.copyModel('box-1', button), false);
  assert.deepStrictEqual(cancel.confirms, ['Copies this route and its key to Box box-1. Only this route is copied.'],
    'the confirm says exactly what happens, and that nothing else travels');
  assert.strictEqual(cancel.calls.filter((call) => call.path.endsWith('/models/copy')).length, 0,
    'a cancelled confirm is not a request');
  assert.strictEqual(cancel.calls.filter((call) => call.path === '/api/machines').length, 0, 'and not a re-read either');
  assert.strictEqual(cancel.calls.filter((call) => call.path.endsWith('/models/copyable')).length, 1,
    'nor a re-fetch of the offer');
  assert.notStrictEqual(cancelDialog, null, 'and the sheet is still open, exactly as it was');

  const h = loadPhone.mountCopyPhone({});
  const dialog = h.surface.openReviewSheet('box-1');
  await S.settlePhone();
  const noteNode = loadPhone.makePhoneNode('p');
  dialog.overlay.querySelector = (selector) => (String(selector) === '[data-role="review-note"]' ? noteNode : null);
  assert.strictEqual(await h.surface.copyModel('box-1', button), true);
  const posts = h.calls.filter((call) => call.path === '/api/machines/box-1/models/copy');
  assert.strictEqual(posts.length, 1, 'exactly one POST');
  assert.strictEqual(posts[0].method, 'POST');
  assert.deepStrictEqual(S.plain(posts[0].body), { routeId: 'local-qwen', expectOrigin: 'http://127.0.0.1:11434' },
    'only the row\'s route and the origin the row was painted with');
  assert.strictEqual(noteNode.textContent, 'Copied Qwen Flash to Box box-1', 'the note names what travelled, where');
  assert.strictEqual(noteNode.className, 'mp-review-note', 'and it is not a refusal');
  assert.ok(h.calls.filter((call) => call.path === '/api/machines').length >= 1, 'the machine list is re-read');
  assert.strictEqual(h.calls.filter((call) => call.path === '/api/machines/box-1/models/copyable').length, 2,
    'and the offer is re-read — the copied route has left it');
});

test('a phone refusal is the hub\'s own code, and nothing is re-read', async () => {
  const h = loadPhone.mountCopyPhone({
    copyFails: Object.assign(new Error('route_unreachable_on_machine'), {
      status: 409, payload: { ok: false, code: 'route_unreachable_on_machine' },
    }),
  });
  const dialog = h.surface.openReviewSheet('box-1');
  await S.settlePhone();
  const noteNode = loadPhone.makePhoneNode('p');
  dialog.overlay.querySelector = (selector) => (String(selector) === '[data-role="review-note"]' ? noteNode : null);
  const button = loadPhone.makePhoneNode('button', { 'data-route-id': 'local-qwen', 'data-origin': 'http://127.0.0.1:11434' });
  assert.strictEqual(await h.surface.copyModel('box-1', button), false);
  assert.strictEqual(noteNode.textContent, 'route_unreachable_on_machine', 'the 409 code, verbatim');
  assert.strictEqual(noteNode.className, 'mp-review-note bad', 'and it reads as a refusal');
  assert.strictEqual(h.calls.filter((call) => call.path === '/api/machines').length, 0, 'a refusal is not a re-read');
  assert.strictEqual(h.calls.filter((call) => call.path.endsWith('/models/copyable')).length, 1,
    'nor a re-fetch of the offer');

  // …and a 403 step_up_required reads the same way, through the same renderer.
  const stepUp = loadPhone.mountCopyPhone({
    copyFails: Object.assign(new Error('step_up_required'), { status: 403, payload: { ok: false, code: 'step_up_required' } }),
  });
  const stepUpDialog = stepUp.surface.openReviewSheet('box-1');
  await S.settlePhone();
  stepUpDialog.overlay.querySelector = (selector) => (String(selector) === '[data-role="review-note"]' ? noteNode : null);
  assert.strictEqual(await stepUp.surface.copyModel('box-1', button), false);
  assert.strictEqual(noteNode.textContent, 'step_up_required');
});

test('the phone wires "Use on <box>" through the sheet\'s one delegated dispatcher', () => {
  assert.match(S.PAGE_SOURCE, /closest\('\[data-role="models-copy"\]'\)/, 'the click is delegated, like every other sheet action');
  assert.match(S.PAGE_SOURCE, /copyModel\(review\.instanceId, copyModelNode\)/,
    'the id is the open sheet\'s own — never read back out of the markup');
  assert.match(S.PAGE_SOURCE, /data-role="models-copy"/, 'the button carries the role the dispatcher reads');
  assert.doesNotMatch(S.PAGE_SOURCE, /onclick="machinesPageReviewCopyModel/,
    'the phone delegates like every other sheet action — the inline wiring is the desktop\'s alone');
  assert.strictEqual((S.PAGE_SOURCE.match(/setTimeout\(/g) || []).length, 1, 'still the module\'s ONLY timer');
});

test('machine metric history: phone reports cached memory and a readable empty graph during restart', () => {
  // The card renders from the page's view model (the desktop's own card shell), so the row has
  // to be in the page's registry — exactly as it is after `load()` — for the card to carry its numbers.
  const m = S.box('graph-restart', { health: 'restarting', stats: { checkedAt: NOW,
    sample: { cpuPct: 81, memUsedBytes: 37, memTotalBytes: 48 } } });
  const { surface } = loadPhone.mountPage([m]);
  const html = surface.machineCardHtml(surface.state.machines[0], null);
  assert.match(html, /mp-spark-val">81%/);
  assert.match(html, /mp-spark-val">77%/);
  // A restarting row labels the age of its last known stats inside the shared ⓘ (the phone
  // card renders the same machine-pool-shared.js helper; the "last known stats" pill is retired).
  assert.match(html, /class="machine-info-line">Stats last read just now\.</);
  assert.doesNotMatch(html, /last known stats/);
  assert.equal((html.match(/>Loading…</g) || []).length, 2);
  assert.equal((html.match(/aria-label="Loading…"/g) || []).length, 2);
  const empty = surface.machineCardHtml(S.box('empty'), null);
  assert.equal((empty.match(/mp-spark-val">—/g) || []).length, 2);
});

test('phone reads retained hub history for offline members and keeps self and member data on failures', async () => {
  const api = loadPhone.loadPhoneMachines();
  const calls = [];
  let failStats = false;
  const sample = { at: NOW - 60000, cpuPct: 20, memUsedBytes: 4, memTotalBytes: 8 };
  const surface = api.create({ now: () => NOW, esc: value => String(value == null ? '' : value),
    api: apiPath => {
      calls.push(apiPath);
      if (apiPath === '/api/machines') return Promise.resolve({ machines: [S.box('offline', { health: 'restarting' })] });
      if (apiPath === '/api/machine-self') return Promise.resolve({ instanceId: 'self', self: {} });
      if (apiPath.startsWith('/api/host/stats')) return failStats ? Promise.reject(new Error('unavailable'))
        : Promise.resolve({ instanceId: apiPath.includes('machine=') ? 'offline' : 'self', samples: [sample], latest: sample,
          history: { state: apiPath.includes('machine=') ? 'cached' : 'live', checkedAt: NOW - 60000 } });
      if (apiPath === '/api/pool/status') return Promise.resolve({ hasPool: false, members: [] }); // the pool status read
      throw new Error('unexpected apiPath ' + apiPath);
    } });
  assert.equal(await surface.load(), true);
  assert.ok(calls.some(apiPath => apiPath.includes('machine=offline')));
  assert.equal(surface.state.histories.offline.samples.length, 1);
  // The retained hub history is read as a tooltip LINE (the "History delayed" chip is retired).
  assert.match(surface.machineCardHtml(surface.state.machines[0], surface.state.histories.offline),
    /class="machine-info-line">Chart history cached through \d{4}-\d{2}-\d{2}T[\d:.]+Z\.</);
  assert.doesNotMatch(surface.machineCardHtml(surface.state.machines[0], surface.state.histories.offline), /History delayed/);
  failStats = true;
  assert.equal(await surface.load(), true, 'own telemetry failure must not reject the machine list');
  assert.equal(surface.state.machines.length, 1);
  assert.equal(surface.state.self.samples.length, 1);
  assert.equal(surface.state.histories.offline.samples.length, 1);
  assert.equal(surface.state.self.history.state, 'cached');
  assert.equal(surface.state.histories.offline.history.state, 'cached');
});

test('an older phone request prunes at settlement and retains a newer observation', async () => {
  let now = NOW;
  let respond;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const surface = loadPhone.loadPhoneMachines().create({ now: () => now, esc: String,
    api: apiPath => {
      if (apiPath === '/api/machines') return Promise.resolve({ machines: [S.box('clocked')] });
      if (apiPath === '/api/machine-self') return Promise.resolve({ instanceId: 'self', self: {} });
      if (apiPath.includes('machine=clocked')) return new Promise(resolve => { respond = resolve; entered(); });
      return Promise.resolve({ samples: [] });
    } });
  const olderRead = surface.load();
  await started;
  now += 120000;
  const newestAt = now - 30000;
  surface.state.histories.clocked = { samples: [{ at: newestAt, cpuPct: 80 }],
    history: { state: 'live', checkedAt: now } };
  respond({ samples: [{ at: NOW, cpuPct: 20 }], history: { state: 'live', checkedAt: NOW } });
  await olderRead;
  assert.ok(surface.state.histories.clocked.samples.some(sample => sample.at === newestAt));
  assert.equal(surface.state.histories.clocked.history.checkedAt, now);
});

// ── the phone Show-a-code sheet's two LAN lines ───────────────────────
// The fleet and render harnesses both inject `$: () => null`, so the sheet's own fields are invisible
// through them. This case mounts the SAME shipped public/m/machines.js surface with a `$` that resolves
// the ids the shared dialog renders — the DOM the sheet really gets, where both LAN lines start `hidden`
// in the markup and the ONE shared fill (public/js/machine-access-shared.js) turns them on.
const PHONE_LAN_ADDRESS = 'https://lan.example:3466';
const PHONE_LAN_FALLBACK = 'https://box.example.ts.net';
const PHONE_LAN_FIREWALL = 'If this computer asks whether node may accept incoming connections, allow it.';

function mountPhoneShowCode(offer) {
  const api = loadPhone.loadPhoneMachines();
  const byId = {};
  const node = (id) => {
    const key = String(id);
    if (!byId[key]) {
      byId[key] = loadPhone.makePhoneNode('div', { id: key });
      // Both LAN lines ship `hidden` in the shared markup; the fake parser does not, so set it here.
      if (key === 'mp-code-address' || key === 'mp-code-firewall') byId[key].hidden = true;
    }
    return byId[key];
  };
  const body = loadPhone.makePhoneNode('div');
  const calls = [];
  const surface = api.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => NOW,
    api: (route, init) => {
      calls.push({ route: String(route).split('?')[0], method: (init && init.method) || 'GET' });
      return Promise.resolve(offer);
    },
    toast: () => {},
    document: { activeElement: null, body, documentElement: body, querySelector: () => null, createElement: (tag) => loadPhone.makePhoneNode(tag) },
    $: node,
    confirm: () => true,
    timers: { set: () => 0, clear: () => {} },
  });
  return { surface, node, callsTo: (route) => calls.filter((call) => call.route === route) };
}

test('the phone Show-a-code sheet fills the LAN address line and the firewall note from the offer', async () => {
  // (1) the server named a LAN url this machine can be dialled at: both lines.
  const lan = mountPhoneShowCode({ ok: true, code: 'BCDF-GHJK', pairingString: 'ctmpair1:test', lanAddress: PHONE_LAN_ADDRESS, candidates: [PHONE_LAN_ADDRESS, PHONE_LAN_FALLBACK] });
  await lan.surface.openShowCodeDialog();
  assert.strictEqual(lan.callsTo('/api/machine-pairing/offers').length, 1, 'the ONE offer read');
  assert.strictEqual(lan.node('mp-code-address').hidden, false, 'the advertised address is shown');
  assert.strictEqual(lan.node('mp-code-address').textContent, 'Address: ' + PHONE_LAN_ADDRESS);
  assert.strictEqual(lan.node('mp-code-firewall').hidden, false, 'the firewall note rides the server LAN verdict');
  assert.strictEqual(lan.node('mp-code-firewall').textContent, PHONE_LAN_FIREWALL);

  // (2) a hub without `lanAddress`: candidates[0] keeps the address right and the note hidden.
  const fallback = mountPhoneShowCode({ ok: true, lanAddress: '', candidates: [PHONE_LAN_FALLBACK] });
  await fallback.surface.openShowCodeDialog();
  assert.strictEqual(fallback.node('mp-code-address').hidden, false, 'the fallback address is still shown');
  assert.strictEqual(fallback.node('mp-code-address').textContent, 'Address: ' + PHONE_LAN_FALLBACK);
  assert.strictEqual(fallback.node('mp-code-firewall').hidden, true, 'no `lanAddress` means no firewall note');

  // (3) nothing can be dialled: both lines stay hidden.
  const none = mountPhoneShowCode({ ok: true, lanAddress: '', candidates: [] });
  await none.surface.openShowCodeDialog();
  assert.strictEqual(none.node('mp-code-address').hidden, true, 'no address line without an address');
  assert.strictEqual(none.node('mp-code-firewall').hidden, true, 'and no firewall note');
});

// ── the phone's own Join a pool button and Join sheet ──
// The desktop half of the same contract is
// tests/machines-page.test/init/05.js, and the strings the two surfaces must agree on are compared in
// tests/machines-phone-parity.test.js. The flow itself is the ONE shared driver
// (public/js/machine-join-pool.js), which rides S.SHARED_SOURCE above in public/m/index.html's own page
// order — so these cases only have to prove the phone carries it, and reaches it through the EXISTING
// `data-machine-show-code` route without gaining a second handler.
// The page state the header case renders from: no pool, no machines (machinesFleetStatus's FS-1).
const JOIN_FLEET_STATE = { machines: [], pool: { hasPool: false } };
// The page's own promise flush: the Join sheet reads /api/pool/status first, so the offer mint (or the
// already-pooled line) settles one promise later than the click.
const phoneJoinSettle = async (times = 3) => {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

test('the phone header renders Join a pool immediately BEFORE + Add machine, as a secondary button', () => {
  const h = loadPhone.mountPhoneFleet({ state: JOIN_FLEET_STATE });
  const html = String(h.card.innerHTML);
  // One toolbar, Join first, and the Join button rides the EXISTING `data-machine-show-code`
  // route — the phone gains no second handler — while `+ Add machine` stays the primary action.
  assert.match(html, /<div class="mp-toolbar"><button type="button" class="mp-btn" data-machine-show-code>Join a pool<\/button><button type="button" class="mp-btn mp-primary" data-machine-add>\+ Add machine<\/button><\/div>/);
  // Scoped to the header toolbar: the page's Fleet settings section carries its own
  // `data-machine-show-code` (public/js/fleet-settings-view.js), so a page-wide count would read that
  // pre-existing control as a second Join button.
  const toolbar = (html.match(/<div class="mp-toolbar">[\s\S]*?<\/div>/) || [''])[0];
  assert.strictEqual((toolbar.match(/data-machine-show-code/g) || []).length, 1, 'exactly one Join control in the header');
});

test('the phone header button opens the Join sheet through the page\'s existing delegated route', async () => {
  const h = loadPhone.mountPhoneFleet({
    state: JOIN_FLEET_STATE,
    answers: { '/api/machine-pairing/offers': { joinCode: 'BCDF-GHJK-LMNP', pairingString: 'ctmpair1:test' } },
  });
  // The flow is in the realm because the phone shell bundle carries it, not because this spec ran it.
  assert.strictEqual(typeof h.realm.machinesJoinDialogRun, 'function', 'the ONE Join flow rides the phone shell bundle');
  assert.strictEqual(typeof h.realm.machinesJoinIsPooled, 'function', 'and the pooled predicate it flips on');
  h.click(loadPhone.makePhoneNode('button', { 'data-machine-show-code': '' }));
  await phoneJoinSettle();

  assert.strictEqual(h.body.children.length, 1, 'the sheet is mounted in the phone body');
  assert.strictEqual(h.body.children[0].className, 'modal-backdrop');
  const sheet = String(h.body.children[0].innerHTML);
  assert.match(sheet, /<h2 id="mp-code-title">Join a pool<\/h2>/);
  assert.match(sheet, /On a machine already in your pool, click “\+ Add machine” and type this code\./);
  assert.match(sheet, /<details id="mp-advanced" class="mp-modal-advanced"><summary>Advanced: connection string<\/summary>/);
  assert.match(sheet, /<button type="button" class="mp-btn" id="mp-code-leave" hidden>Leave pool…<\/button>/);
  assert.strictEqual(h.callsTo('/api/pool/status').length, 1, 'the open read decides whether to mint');
  assert.strictEqual(h.callsTo('/api/machine-pairing/offers').length, 1, 'the offer is minted once');
  assert.strictEqual(h.callsTo('/api/machine-pairing/offers')[0].method, 'POST');
  assert.strictEqual([...h.pending.values()].filter((timer) => timer.ms === 2000).length, 1, 'and the 2 s poll is armed');
});

// The phone page's Join sheet, driven through its injected deps only. A DOM stub parses no innerHTML, so
// the sheet's own nodes are handed to it by id — the same seam `mountPhoneShowCode` above uses — each
// carrying the `hidden`/`open` flags the SHIPPED markup gives it (see machinesJoinDialogHtml).
const JOIN_PHONE_FLAGS = {
  'mp-advanced': 'open',
  'mp-pair-string': 'hidden',
  'mp-code-reach': 'hidden',
  'mp-code-address': 'hidden',
  'mp-code-firewall': 'hidden',
  'mp-code-joined': 'hidden',
  'mp-code-leave': 'hidden',
};

function mountPhoneJoin(answers) {
  const realm = loadPhone.loadPhoneFleet();
  const nodes = {};
  for (const id of Object.keys(JOIN_PHONE_FLAGS)) {
    nodes[id] = loadPhone.makePhoneNode(id === 'mp-advanced' ? 'details' : 'div', { id });
    nodes[id][JOIN_PHONE_FLAGS[id]] = id !== 'mp-advanced';
  }
  for (const id of ['mp-code-value', 'mp-code-error', 'mp-code-close']) {
    nodes[id] = loadPhone.makePhoneNode(id === 'mp-code-close' ? 'button' : 'div', { id });
  }
  // The Add sheet's nodes — the shared wiring (public/js/machine-join-pool.js) resolves them by id.
  for (const id of 'mp-code-mode mp-join-code mp-join-url mp-nearby mp-add-cloud mp-cloud-mount mp-ssh-target mp-ssh-invitation mp-ssh-submit mp-ssh-hostkey mp-ssh-fingerprint mp-ssh-trust-row mp-ssh-trust mp-ssh-agent mp-ssh-agent-fallback mp-ssh-caa mp-ssh-caa-line mp-add-error mp-add-details mp-add-raw mp-add-confirm mp-add-cancel mp-pair-progress mp-pair-input mp-pair-code mp-pair-url mp-pair-expected mp-pair-preview mp-add-close'.split(' ')) nodes[id] = loadPhone.makePhoneNode('div', { id });
  const body = loadPhone.makePhoneNode('div');
  const calls = []; const toasts = []; const pending = new Map();
  let nextTimer = 1;
  const surface = realm.CtmPhoneMachines.create({
    // The phone page's OWN escaper (public/m/app.js esc), verbatim: escaping is part of the contract.
    esc: (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    now: () => NOW,
    api: (route, init) => {
      const routePath = String(route).split('?')[0];
      calls.push({ path: routePath, method: (init && init.method) || 'GET', body: init && init.body });
      const answer = (answers || {})[routePath];
      if (typeof answer === 'function') return answer(init);   // a route may refuse with its own status
      return Promise.resolve(answer === undefined ? { ok: true } : answer);
    },
    toast: (text) => toasts.push(String(text)),
    document: {
      activeElement: null, body, documentElement: body, createElement: (tag) => loadPhone.makePhoneNode(tag),
      getElementById: (id) => nodes[String(id)] || null, querySelector: () => null, querySelectorAll: () => [],
    },
    $: (id) => nodes[String(id)] || null,
    confirm: () => true,
    timers: { set(fn, ms) { const id = nextTimer++; pending.set(id, { fn, ms }); return id; }, clear(id) { pending.delete(id); } },
  });
  return {
    surface, nodes, body, calls, toasts, pending,
    callsTo: (routePath) => calls.filter((call) => call.path === routePath),
    joinTimers: () => [...pending.values()].filter((timer) => timer.ms === 2000),
    fireTimer: async () => {
      const due = [...pending.entries()].filter(([, timer]) => timer.ms === 2000);
      assert.ok(due.length, 'a 2000 ms poll must be armed');
      pending.delete(due[0][0]);
      due[0][1].fn();
      await phoneJoinSettle();
    },
  };
}

test('the phone Join sheet paints the minted code and flips to the joined line on the poll', async () => {
  const answers = {
    '/api/machine-pairing/offers': { joinCode: 'BCDF-GHJK-LMNP', pairingString: 'ctmpair1:test', lanAddress: 'https://192.0.2.20:3458' },
    '/api/pool/status': { hasPool: false },
  };
  const h = mountPhoneJoin(answers);
  await h.surface.openShowCodeDialog();
  await phoneJoinSettle();

  assert.strictEqual(h.nodes['mp-code-value'].textContent, 'BCDF-GHJK-LMNP', 'the join code is the headline');
  assert.strictEqual(h.nodes['mp-pair-string'].value, 'ctmpair1:test', 'the string is still filled, under Advanced');
  assert.strictEqual(h.nodes['mp-code-address'].textContent, 'Address: https://192.0.2.20:3458', 'the existing address line, from machineShowCodeFillAddress');
  assert.strictEqual(h.nodes['mp-code-address'].hidden, false);
  assert.strictEqual(h.joinTimers().length, 1);

  // Still alone: the poll re-arms at the same cadence and the code stays put.
  await h.fireTimer();
  assert.strictEqual(h.nodes['mp-code-value'].textContent, 'BCDF-GHJK-LMNP');
  assert.strictEqual(h.joinTimers().length, 1, 'the poll re-arms every 2000 ms');

  // The other machine joined: the headline flips, Leave appears, and the poll never asks again.
  answers['/api/pool/status'] = { hasPool: true, members: [{ instanceId: 'hub-1', displayName: 'box-c' }, { instanceId: 'box-2', displayName: 'Box Two' }] };
  await h.fireTimer();
  assert.strictEqual(h.nodes['mp-code-value'].textContent, '✓ Joined the pool — box-c, Box Two');
  assert.strictEqual(h.nodes['mp-code-joined'].hidden, false);
  assert.strictEqual(h.nodes['mp-code-joined'].textContent, '✓ Joined the pool — box-c, Box Two');
  assert.strictEqual(h.nodes['mp-code-leave'].hidden, false);
  assert.strictEqual(h.joinTimers().length, 0, 'polling stops on the flip');
  assert.strictEqual(h.callsTo('/api/pool/status').length, 3, 'the open read + exactly two polls');
});

test('closing the phone Join sheet stops the poll and unmounts it', async () => {
  const h = mountPhoneJoin({ '/api/machine-pairing/offers': { joinCode: 'BCDF-GHJK-LMNP', pairingString: 'ctmpair1:test' } });
  await h.surface.openShowCodeDialog();
  await phoneJoinSettle();
  assert.strictEqual(h.joinTimers().length, 1, 'the open sheet is polling');
  assert.strictEqual(h.body.children.length, 1, 'and it is mounted');

  h.nodes['mp-code-close'].listeners.click[0]();
  assert.strictEqual(h.joinTimers().length, 0, 'no timer survives the close');
  assert.strictEqual(h.surface.dialog(), null, 'the page\'s OWN close ran');
  assert.strictEqual(h.body.children.length, 0, 'and the sheet came down');
});

test('on the phone, a machine already in a pool mints NO offer, says how many, and its Leave runs the ONE flow', async () => {
  const h = mountPhoneJoin({ '/api/pool/status': { hasPool: true, members: [{ instanceId: 'hub-1', displayName: 'box-c' }] } });
  await h.surface.openShowCodeDialog();
  await phoneJoinSettle();

  assert.strictEqual(h.callsTo('/api/machine-pairing/offers').length, 0, 'no offer, so 409 pool_member_exists is unreachable');
  assert.strictEqual(h.nodes['mp-code-value'].textContent, 'This machine is already in a pool with 1 other machine(s).');
  assert.strictEqual(h.nodes['mp-code-leave'].hidden, false);
  assert.strictEqual(h.joinTimers().length, 0, 'there is nothing to wait for');

  h.nodes['mp-code-leave'].listeners.click[0]();
  await phoneJoinSettle();
  assert.strictEqual(h.callsTo('/api/pool/leave').length, 1, 'the page\'s OWN leave flow, not a second copy of it');
  assert.strictEqual(h.callsTo('/api/pool/leave')[0].method, 'POST');
});

// ── the phone's own Add sheet, through the ONE shared wiring.
test('the phone Add sheet adds by code alone, hints nearby in one escaped line, and asks about a cloud host key', async () => {
  const h = mountPhoneJoin({
    '/api/machines/nearby': { discovery: 'unavailable', nearby: [{ instanceId: 'b1', displayName: '<b>Box</b>' }] },
    '/api/machines/ssh-add': () => Promise.reject({ status: 409, payload: { error: 'ssh_host_key_unknown', fingerprint: 'SHA256:deadbeef', keyType: 'ed25519' } }),
  });
  h.surface.openAddDialog(); await phoneJoinSettle();
  const [note, hint] = h.nodes['mp-nearby'].children;
  assert.strictEqual(note.textContent, 'No discovery service on this machine; it will scan this network instead.');
  assert.strictEqual(hint.innerHTML, 'Nearby: &lt;b&gt;Box&lt;/b&gt;', 'a hostile name can only ever be text');
  assert.strictEqual([...h.pending.values()].filter((timer) => timer.ms === 3000).length, 1, 'the 3 s hint is armed on open');
  hint.listeners.click[0]();
  assert.strictEqual(h.nodes['mp-join-code'].focusCalls, 1, 'the code is the proof — a hint click only focuses it');
  h.nodes['mp-join-code'].value = 'bcdfghjklmnp';
  await h.surface.submitAddDialog();
  const pair = h.callsTo('/api/machines/pair')[0].body;
  assert.deepStrictEqual(Object.keys(pair).sort(), ['attemptId', 'joinCode'], 'no url rides an empty address');
  h.nodes['mp-add-cloud'].listeners.click[0](); assert.deepStrictEqual([h.nodes['mp-code-mode'].hidden, h.nodes['mp-cloud-mount'].hidden], [true, false], 'the toggle swaps halves');
  h.nodes['mp-ssh-target'].value = 'root@192.0.2.44'; h.nodes['mp-ssh-invitation'].value = 'ctmrelay1:top-secret';
  await h.nodes['mp-ssh-submit'].listeners.click[0]();
  await phoneJoinSettle();
  assert.strictEqual(h.nodes['mp-ssh-hostkey'].textContent, 'First connection to 192.0.2.44. Check this ed25519 key fingerprint matches the machine:');
  assert.strictEqual(h.nodes['mp-ssh-fingerprint'].textContent, 'SHA256:deadbeef'); assert.strictEqual(h.nodes['mp-ssh-trust-row'].hidden, false);
  const painted = ['mp-add-error', 'mp-ssh-hostkey', 'mp-ssh-fingerprint', 'mp-add-raw'].map((id) => String(h.nodes[id].textContent || '')).join(' ');
  assert.doesNotMatch(painted, /ctmrelay1:top-secret/, 'the invitation is a credential, never rendered');
  h.nodes['mp-add-cancel'].listeners.click.forEach((fn) => fn());
  assert.strictEqual([...h.pending.values()].filter((timer) => timer.ms === 3000).length, 0, 'no hint timer survives the close');
});
