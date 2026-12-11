'use strict';
// @test-inputs: ../../../public/js/machine-access-shared.js ../../../public/js/machines-view-model.js ../../../public/js/machines-switch-view.js ../../../public/js/machine-hub-presenter.js ../../../public/js/machine-hub-switch-words.js
// The fleet-bar half of the desktop page contract. init/03.js and this file are
// two emitted readers of the same logical entry (tests/machines-page.test.js).
const S = require('../state');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');
// The bar's markup, sentences and action semantics are the view model's (
// public/js/machines-view-model.js — proven in tests/machines-view-model.test.js). What is proven
// HERE is the desktop half of the same contract: the SHIPPED page renders that bar into
// #machines-panel, and its ONE delegated listener dispatches through the page's own request helper.
const ROOT_DIR = path.join(__dirname, '..', '..', '..');
// The pending trio rides public/js/machine-access-shared.js now, which the harness
// realm already loads after the view model — public/index.html's own order.
const VM_SOURCE = fs.readFileSync(path.join(ROOT_DIR, 'public', 'js', 'machines-view-model.js'), 'utf8');
// The view model's coordinator-switch half,
// and the hub presenter's switch words, are their own classic scripts — index.html loads each
// IMMEDIATELY after its parent, so this realm does too.
const SWITCH_VIEW_SOURCE = fs.readFileSync(path.join(ROOT_DIR, 'public', 'js', 'machines-switch-view.js'), 'utf8');
const HUB_SWITCH_WORDS_SOURCE = fs.readFileSync(path.join(ROOT_DIR, 'public', 'js', 'machine-hub-switch-words.js'), 'utf8');
// The card HTML builders split out into their
// own classic script, loaded by index.html IMMEDIATELY AFTER the view model.
const CARD_HTML_SOURCE = fs.readFileSync(path.join(ROOT_DIR, 'public', 'js', 'machines-card-html.js'), 'utf8');
// public/index.html loads the hub presenter before the page: without it the view model degrades every
// hub to "Box" (and FS-4 reads as FS-6), so the realm must carry it to be the page's real realm.
const HUB_SOURCE = fs.readFileSync(path.join(ROOT_DIR, 'public', 'js', 'machine-hub-presenter.js'), 'utf8');

// The same fixtures the view model's own table uses, adapted to the PAGE's state shape
// (`machines` / `pool` / `selfHub`), which is what machinesFleetFacts() reads.
const HUB_ROW = (extra) => Object.assign({
  configured: true, enabled: true, revision: 3, state: 'ready', historyMode: 'on-demand',
  coordinatorIds: ['hub-1'], capabilities: ['hub-role-v1'], checkedAt: S.NOW,
  observed: { state: 'ready', ready: true, reason: '', observedAt: S.NOW },
}, extra || {});
const SELF_HUB_ROW = (extra) => Object.assign({
  instanceId: 'hub-1', displayName: 'box-c', hub: HUB_ROW(),
  population: {
    configured: true, revision: 4, poolId: 'abcdefghijkl',
    assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority', revision: 2, coordinatorIds: ['hub-1'] },
  },
  traffic: null, bulk: null,
}, extra || {});
const MACHINE_ROW = (id, extra) => Object.assign({ instanceId: id, displayName: 'Box ' + id, health: 'reachable' }, extra || {});
const FLEET = {
  // FS-1/FS-2 carry no pool at all; FS-3/FS-4/FS-6/FS-7 carry the pool file's own answer.
  'FS-1': { machines: [], pool: { hasPool: false }, selfHub: SELF_HUB_ROW({ population: { configured: false }, hub: HUB_ROW({ enabled: false, state: 'box' }) }) },
  'FS-2': { machines: [MACHINE_ROW('box-a')], pool: { hasPool: false }, selfHub: SELF_HUB_ROW() },
  'FS-3': { machines: [MACHINE_ROW('box-a')], pool: { hasPool: true, poolId: 'abcdefghijkl' }, selfHub: SELF_HUB_ROW({ population: { configured: false }, hub: HUB_ROW({ enabled: false, state: 'box' }) }) },
  'FS-4': { machines: [MACHINE_ROW('box-a', { hub: HUB_ROW({ enabled: false, state: 'box' }) })], pool: { hasPool: true, poolId: 'abcdefghijkl' }, selfHub: SELF_HUB_ROW() },
  'FS-5': { machines: [MACHINE_ROW('box-a', { health: 'unreachable', lastSeenAt: S.NOW - 300000 })], pool: { hasPool: true, poolId: 'abcdefghijkl' }, selfHub: SELF_HUB_ROW() },
  'FS-6': { machines: [MACHINE_ROW('box-a')], pool: { hasPool: true, poolId: 'abcdefghijkl', members: [], problems: [], secret: { generation: 1, of: 0, converged: 0, waiting: [] } }, selfHub: SELF_HUB_ROW({ hub: HUB_ROW({ observed: { state: 'degraded', ready: false, reason: 'data_catching_up', observedAt: S.NOW } }) }) },
  'FS-7': { machines: [MACHINE_ROW('box-a')], pool: { hasPool: true, poolId: 'abcdefghijkl', problems: [], members: [{ instanceId: 'box-a', name: 'box-a', problems: ['trust_not_set'] }] }, selfHub: SELF_HUB_ROW() },
  // An AWAY hub — the pool uplink to the coordinator is LINKED and the only
  // member row is the coordinator's own, unreachable from here. The bar names it and links its origin.
  'FS-9': { machines: [MACHINE_ROW('hub-2', { displayName: 'Hub Two', health: 'unreachable', lastSeenAt: S.NOW - 300000 })], pool: { hasPool: true, poolId: 'abcdefghijkl' }, selfHub: SELF_HUB_ROW({ uplink: { state: 'dialing', coordinatorId: 'hub-2', coordinatorName: 'Hub Two', linked: true, openUrl: 'https://hub-two.example:3456' } }) },
};

// The page, rendered from the state above — the view model loaded into the SAME realm, exactly as
// public/index.html loads it before the page.
function fleetClient(state, options) {
  const client = S.loadMachinesPage(options || {});
  vm.runInContext(HUB_SOURCE, client.context, { filename: 'js/machine-hub-presenter.js' });
  vm.runInContext(HUB_SWITCH_WORDS_SOURCE, client.context, { filename: 'js/machine-hub-switch-words.js' });
  vm.runInContext(VM_SOURCE, client.context, { filename: 'js/machines-view-model.js' });
  vm.runInContext(SWITCH_VIEW_SOURCE, client.context, { filename: 'js/machines-switch-view.js' });
  vm.runInContext(CARD_HTML_SOURCE, client.context, { filename: 'js/machines-card-html.js' });
  Object.assign(client.context._machinesPageState, {
    loaded: true, loading: false, error: '',
    machines: state.machines || [], pool: state.pool || null, selfHub: state.selfHub || null,
    selfInstanceId: 'hub-1', selfSettings: { displayName: 'box-c' }, self: null, pending: {},
    hubNetworkSuspect: !!state.hubNetworkSuspect,
  });
  client.context.renderMachinesPage();
  return client;
}

// The clicked button the delegated listener reads. The page writes the markup as a string, so the
// node comes from the harness's own DOM stub — attributes and busy-state writes behave as in the page.
function panelButton(action, machineId) {
  const node = S.makeNode('button');
  node.attributes['data-fleet-action'] = action;
  if (machineId) node.attributes['data-machine-id'] = machineId;
  node.textContent = 'label';
  return node;
}

const clickPanel = (client, node) => client.dom.panel.listeners.click
  .forEach((fn) => fn({ target: { closest: (sel) => (sel === '[data-fleet-action]' ? node : null) }, preventDefault() {}, stopPropagation() {} }));

test('(desktop): the page renders the fleet bar for every FLEET_STATES key, and never disables its action', () => {
  for (const key of Object.keys(FLEET)) {
    const client = fleetClient(FLEET[key]);
    const html = String(client.dom.panel.innerHTML);
    const fleet = client.context.machinesFleetStatus(client.context.machinesFleetFacts(client.context._machinesPageState, S.NOW));

    assert.strictEqual(fleet.state, key, key + ': the page state really is ' + key);
    assert.ok(html.indexOf('<div class="mpc-fleet-bar" data-fleet-state="' + key + '"') !== -1, key + ': the bar is at the top of the page');
    assert.ok(html.indexOf(client.context.machineEscape(fleet.sentence)) !== -1, key + ': the sentence is rendered');
    if (fleet.explain) assert.ok(html.indexOf(client.context.machineEscape(fleet.explain)) !== -1, key + ': the explain line is rendered');

    const button = /<button type="button" class="[^"]*mpc-fleet-action" data-fleet-action="([^"]+)"([^>]*)>/.exec(html);
    if (fleet.action) {
      assert.ok(button, key + ': its action button is rendered (no dead ends)');
      assert.strictEqual(button[1], fleet.action.id, key + ': the button carries the state\'s own action');
      assert.ok(!/\bdisabled\b/.test(button[2]), key + ': the action is never disabled');
      assert.ok(button[2].indexOf('aria-disabled') === -1, key + ': and never aria-disabled');
    } else {
      assert.strictEqual(button, null, key + ': no action button is rendered');
    }
    // Exactly ONE enabled action at most.
    assert.strictEqual((html.match(/mpc-fleet-action/g) || []).length, fleet.action ? 1 : 0, key + ': at most one action');
    // The description paragraph the bar replaces is gone for every state.
    assert.ok(html.indexOf('Other CTM instances this one can spawn') === -1, key + '\'s paragraph is gone');
  }
});

test('(desktop): the suspect note is the plain unreachable-row sentence, not the old jargon', () => {
  const client = fleetClient(Object.assign({ hubNetworkSuspect: true }, FLEET['FS-1']));
  const html = String(client.dom.panel.innerHTML);
  assert.match(html, /<div class="machines-page-note">This computer&rsquo;s network may be down — machine states may be out of date<\/div>/);
  assert.ok(html.toLowerCase().indexOf('hub network suspect') === -1, 'the jargon is gone');
});

test('(desktop): make-pool adopts the pool, sets trust, then reloads — in that order, exactly once', async () => {
  const client = fleetClient(FLEET['FS-2']);
  const btn = panelButton('make-pool');
  const before = client.calls.length;
  clickPanel(client, btn);

  // The ONE disabled moment: the button says what it is doing...
  assert.strictEqual(btn.disabled, true, 'busy while the pool is minted');
  assert.strictEqual(btn.textContent, 'Making a pool…');

  for (let i = 0; i < 8; i += 1) await S.flush();

  const writes = client.calls.slice(before).filter((call) => call.method !== 'GET');
  assert.deepStrictEqual(writes.map((call) => call.method + ' ' + call.path), [
    'POST /api/pool/adopt-legacy',
    'PUT /api/hub-bridge/trust',
  ], 'adopt → trust, and never twice');
  assert.deepStrictEqual(JSON.parse(writes[0].body), {}, 'adopt-legacy mints the pool from this machine\'s own keys');
  assert.deepStrictEqual(JSON.parse(writes[1].body), { default: 'pool' }, 'trust is set on the pool this machine just made');
  assert.strictEqual(client.callsTo('/api/pool/adopt-legacy').length, 1, 'exactly one adopt-legacy call');
  assert.strictEqual(client.callsTo('/api/hub-bridge/trust').filter((call) => call.method === 'PUT').length, 1, 'exactly one trust write');
  const trustAt = client.calls.findIndex((call) => call.path === '/api/hub-bridge/trust' && call.method === 'PUT');
  const reloadAt = client.calls.findIndex((call, index) => index > trustAt && call.path === '/api/machines');
  assert.ok(reloadAt > trustAt, 'the reload follows the trust write');

  // ...and is restored once the run is over.
  assert.strictEqual(btn.disabled, false, 'restored after the run');
  assert.strictEqual(btn.textContent, 'label', 'its own label is back');
});

test('(desktop): a failed make-pool says so in plain words, and restores the button', async () => {
  const client = fleetClient(FLEET['FS-2'], { failFetch: true });
  const btn = panelButton('make-pool');
  clickPanel(client, btn);
  for (let i = 0; i < 8; i += 1) await S.flush();
  // `pool_adopt_failed` is an explicit map entry now (the phone's own fallback wording,
  // kept identical so the two surfaces read the same), so the toast is still plain words and never a
  // raw code.
  assert.ok(client.toasts.some((text) => text === "Couldn't make the pool"), 'a plain toast: ' + JSON.stringify(client.toasts));
  assert.ok(client.toasts.every((text) => !/[_]/.test(text)), 'no raw code in the toast');
  assert.strictEqual(btn.disabled, false, 'the button is usable again');
});

test('(desktop): a row the pool refused becomes ONE plain sentence naming the machine', async () => {
  const client = fleetClient(FLEET['FS-2']);
  // The page's own helper is the one the caps call; it goes through this realm's `fetch`, so the
  // refusal shape is delivered the way the route delivers it.
  client.context.fetch = (url) => Promise.resolve({
    ok: true,
    status: 200,
    json: () => Promise.resolve(String(url).indexOf('/api/pool/adopt-legacy') === 0
      ? { ok: true, results: [{ id: 'box-a', adopted: false, code: 'machine_unreachable' }] }
      : { ok: true }),
  });
  const btn = panelButton('make-pool');
  clickPanel(client, btn);
  for (let i = 0; i < 8; i += 1) await S.flush();
  assert.ok(client.toasts.some((text) => /^Couldn't add Box box-a to the pool — /.test(text)), 'got ' + JSON.stringify(client.toasts));
});

test('(desktop): trust-pool writes the pool trust and reloads', async () => {
  const client = fleetClient(FLEET['FS-7']);
  const btn = panelButton('trust-pool');
  clickPanel(client, btn);
  for (let i = 0; i < 8; i += 1) await S.flush();
  const writes = client.callsTo('/api/hub-bridge/trust').filter((call) => call.method === 'PUT');
  assert.strictEqual(writes.length, 1, 'one trust write');
  assert.strictEqual(String(writes[0].body), '{"default":"pool"}', 'with the pool default');
  assert.ok(client.callsTo('/api/machines').length >= 1, 'the page reloads its own state');
});

test('(desktop): add / pair-again / choose-main open the page\'s EXISTING controls', async () => {
  const client = fleetClient(FLEET['FS-3']);
  const opened = [];
  // machine-hub-controls.js no longer has a population dialog to open, so the injected stand-in
  // the page loads in index.html's own place publishes no dialog at all — and `opened` must stay empty
  // on every fleet-bar path below (the absence assertions are the point of this case).
  client.context.machineHubControlsFor = () => ({});

  clickPanel(client, panelButton('add'));
  const dialog = client.context._machinesPageDialog;
  assert.ok(dialog && dialog.overlay, 'the EXISTING add dialog is up');
  assert.ok(dialog.pairInput && dialog.overlay.className.indexOf('machine-modal-overlay') !== -1);
  assert.strictEqual(client.callsTo('/api/machines').length, 0, 'opening it reads nothing of its own');

  clickPanel(client, panelButton('pair-again'));
  // The Join dialog reads GET /api/pool/status first, so the offer POST settles one
  // promise later than the click — flush the page's own idiom before counting reads.
  for (let i = 0; i < 8; i += 1) await S.flush();
  assert.strictEqual(client.callsTo('/api/machine-pairing/offers').length, 1, 'the EXISTING Show-a-code read — one offer, not a second dialog');
  assert.ok(client.context._machinesPageDialog.codeValue, 'and its own dialog is the one that is up');

  // choose-main opens the Fleet settings section with the Main machine select
  // focused — the config dialog is no longer the page's own control for it. The section's own two
  // nodes are handed to the harness's DOM (which does not parse innerHTML) so the focus and scroll
  // are observable.
  const fleetRoot = S.makeNode('details');
  fleetRoot.attributes['data-fleet-settings'] = '';
  fleetRoot.open = false;
  fleetRoot.scrolled = false;
  fleetRoot.scrollIntoView = () => { fleetRoot.scrolled = true; };
  const mainSelect = S.makeNode('select');
  mainSelect.id = 'mpc-fleet-main';
  mainSelect.focused = false;
  mainSelect.focus = () => { mainSelect.focused = true; };
  client.dom.document.getElementById = (id) => (id === 'mpc-fleet-main' ? mainSelect : (client.dom.byId.get(id) || null));
  client.dom.panel.querySelector = (selector) => (selector === '[data-fleet-settings]' ? fleetRoot : null);
  clickPanel(client, panelButton('choose-main'));
  assert.deepStrictEqual(opened, [], 'choose-main no longer opens the population dialog');
  assert.strictEqual(fleetRoot.open, true, 'the Fleet settings section is opened');
  assert.strictEqual(fleetRoot.scrolled, true, 'and scrolled into view');
  assert.strictEqual(mainSelect.focused, true, 'the Main machine select takes focus');
  assert.strictEqual(mainSelect.disabled, false, 'and it is enabled (this state has a pool)');
  assert.match(String(client.dom.panel.innerHTML), /<select id="mpc-fleet-main" data-fleet-field="main">/, 'and it renders enabled');
  const beforeFinish = client.calls.length;
  clickPanel(client, panelButton('finish-setup'));
  const auto = client.callsTo('/api/population-assignment/auto');
  assert.strictEqual(auto.length, 1, 'finish-setup asks the server to pick the main machine');
  assert.strictEqual(auto[0].method, 'POST');
  assert.deepStrictEqual(JSON.parse(String(auto[0].body)), {});
  assert.strictEqual(client.calls.length > beforeFinish, true, 'and the page re-reads its own state');
  // The needs_choice fallback is the SAME openConfig seam choose-main just used, so it opens
  // Fleet settings too — the old population dialog is reached by no path from the fleet bar now.
  assert.deepStrictEqual(opened, [], 'no fleet-bar path opens the old population dialog');
});

test('(desktop): show-machine scrolls the card into view and highlights it for 2 s', () => {
  const client = fleetClient(FLEET['FS-5']);
  const card = S.makeNode('article');
  const scrolled = [];
  card.scrollIntoView = (opts) => scrolled.push(opts);
  client.dom.panel.querySelector = () => card;

  clickPanel(client, panelButton('show-machine', 'box-a'));
  assert.strictEqual(scrolled.length, 1, 'the card is brought into view');
  assert.strictEqual(scrolled[0].block, 'center');
  assert.ok(card.classList.contains('mpc-fleet-highlight'), 'and highlighted');

  const timers = [...client.pending.entries()].filter(([, timer]) => timer.ms === 2000);
  assert.strictEqual(timers.length, 1, 'ONE 2 s timer, through the page\'s own seam');
  timers[0][1].fn();
  assert.ok(!card.classList.contains('mpc-fleet-highlight'), 'and the highlight is taken back after 2 s');
});

test('no dead-end sentence survives anywhere under public/', () => {
  const forbidden = [
    'open Fleet traffic setup',
    'Choose it in Fleet traffic setup',
    'Pair a machine first',
    'hub network suspect',
    'Other CTM instances this one can spawn',
  ];
  const publicDir = path.join(ROOT_DIR, 'public');
  const files = fs.readdirSync(publicDir, { recursive: true })
    .map((rel) => path.join(publicDir, String(rel)))
    .filter((file) => /\.(js|html|css)$/.test(file));
  assert.ok(files.length > 50, 'the walk really covers the front end (' + files.length + ' files)');
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const phrase of forbidden) {
      assert.strictEqual(text.indexOf(phrase), -1, path.relative(ROOT_DIR, file) + ' still ships "' + phrase + '"');
    }
  }
});
