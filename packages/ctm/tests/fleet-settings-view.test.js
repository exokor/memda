'use strict';
// tests/fleet-settings-view.test.js — the fleet-first Machines page redesign.
//
// The contract of the ONE collapsed "Fleet settings" section, driven through the SHIPPED renderers:
// the desktop page (public/js/app/machines-page.js) renders the section, public/js/fleet-settings-view.js
// builds it, and the harness runs exactly the files public/index.html loads, in its own order. Nothing
// here copies client code — a "fix" that only changes a copy cannot pass.
//
//   The plain-language gate: tag-stripped, `[data-technical]`-excluded visible text of
//           the rendered desktop page matches none of the raw strings nor the leak patterns.
//   With two enabled hubs: "Choose the main machine" opens the section (Main select
//           focused and enabled) and Apply issues the EXISTING population-assignment writes.
//   Instance id / revision / authority / fingerprint appear ONLY under `[data-technical]`.
//
// @test-inputs: ../public/js/fleet-settings-view.js ../public/js/app/machines-page.js ../public/js/machine-access-shared.js ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/js/machine-hub-presenter.js ../public/js/machine-hub-switch-words.js ../public/js/machine-hub-controls.js ../public/js/app/machines-reach.js ../public/index.html ../public/m/index.html ../public/js/index/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const {
  loadMachinesPage, NOW, flush,
} = require('./helpers/machines-page-harness.js');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const FLEET_SOURCE = read('public/js/fleet-settings-view.js');
const CONTROLS_SOURCE = read('public/js/machine-hub-controls.js');
const REACH_SOURCE = read('public/js/app/machines-reach.js');

// ── the page realm ───────────────────────────────────────────────────────────────────────────────
// The harness already loads machine-pool-shared → machines-view-model → machine-access-shared →
// machine-hub-presenter → machines-page, in public/index.html's order. The two modules added to
// the Machines page are the section itself and the controller it posts through.
function fleetPage(state, options) {
  // The harness answers GET /api/machines from its own options, and the page re-reads the list while
  // it paints — so the fixture must be what the route answers, not only what the state starts as.
  const client = loadMachinesPage(Object.assign({ machines: state.machines || [] }, options || {}));
  vm.runInContext(CONTROLS_SOURCE, client.context, { filename: 'js/machine-hub-controls.js' });
  vm.runInContext(FLEET_SOURCE, client.context, { filename: 'js/fleet-settings-view.js' });
  vm.runInContext(REACH_SOURCE, client.context, { filename: 'js/app/machines-reach.js' });
  assert.equal(typeof client.context.FLEET_SETTINGS_VIEW.html, 'function', 'the realm really carries the Fleet settings module');
  Object.assign(client.context._machinesPageState, {
    loaded: true, loading: false, error: '',
    machines: state.machines || [], pool: state.pool || null, selfHub: state.selfHub || null,
    selfInstanceId: state.selfInstanceId || 'hub-1',
    selfSettings: state.selfSettings === undefined ? { displayName: 'Laptop A' } : state.selfSettings,
    self: state.self || null, pending: state.pending || {},
    hubNetworkSuspect: !!state.hubNetworkSuspect,
  });
  client.context.renderMachinesPage();
  return client;
}

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────
// Shaped like the leak classes: raw codes, a bare revision, an authority id, a sha-like fingerprint and an instance id
// all sit in the FACTS, which is exactly where the old page leaked them into visible text.
const HUB = (extra) => Object.assign({
  configured: true, enabled: true, revision: 3, state: 'ready', historyMode: 'on-demand',
  coordinatorIds: ['hub-1'], capabilities: ['hub-role-v1'], checkedAt: NOW,
  observed: { state: 'ready', ready: true, reason: '', observedAt: NOW },
}, extra || {});

const SELF_HUB = (extra) => Object.assign({
  instanceId: 'hub-1', displayName: 'Laptop A', hub: HUB(),
  population: {
    configured: true, revision: 4, poolId: 'abcdefghijkl',
    assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority-1', revision: 2, coordinatorIds: ['hub-1', 'box-a'] },
  },
  responsibilities: [
    { name: 'memory-home', label: 'Shared memory home', assigneeInstanceId: 'hub-1', revision: 2, updatedAt: NOW },
    { name: 'fleet-updates', label: 'Fleet updates', assigneeInstanceId: 'hub-1', revision: 1, updatedAt: NOW },
  ],
  traffic: { applicationBytes: 4096, partial: true },
  bulk: { queueLength: 7, diskBytes: null },
}, extra || {});

const ROW = (id, extra) => Object.assign({
  instanceId: id, displayName: 'Box ' + id, health: 'reachable', lastSeenAt: NOW - 60000,
  url: 'http://192.0.2.1' + id.slice(-1) + ':3456', urls: ['http://192.0.2.1' + id.slice(-1) + ':3456'],
  hub: HUB({ coordinatorIds: ['hub-1'] }), agents: { claude: 'signed_in', codex: 'signed_in', checkedAt: NOW },
}, extra || {});

// "Choose the main machine" — a pool exists and TWO hubs are enabled, one of them this machine.
const FS3 = {
  machines: [
    ROW('box-a'),
    ROW('box-b', { hub: HUB({ enabled: true, state: 'ready', revision: 5 }) }),
    ROW('box-c', { hub: null, health: 'unreachable', lastSeenAt: NOW - 3600000 }),
  ],
  pool: { hasPool: true, poolId: 'abcdefghijkl', problems: [], members: [] },
  // The real GET /api/machines answers `population.poolId` from the pool file even before anything is
  // configured (lib/api/machines.js `_populationForSelf`), so the fixture carries it too — that id is
  // what the assignment write is fenced against on the server.
  selfHub: SELF_HUB({ population: { configured: false, revision: 0, poolId: 'abcdefghijkl' }, hub: HUB({ enabled: true }) }),
};

// The rich state the scan renders: every leak class in the FACTS at once, plus the three machine
// kinds (reachable, unreachable, no dialable address) and every raw code the map is expected to word.
const RICH = {
  machines: [
    ROW('box-a', { hub: HUB({ observed: { state: 'degraded', ready: false, reason: 'data_catching_up', observedAt: NOW } }) }),
    ROW('box-b', { hub: HUB({ enabled: false, state: 'box' }) }),
    ROW('box-c', { health: 'unreachable', lastSeenAt: NOW - 7200000, hub: null }),
    ROW('box-d', { url: '', urls: [], publicOrigin: 'https://box-d.example:3456', hub: null }),
    ROW('box-e', { transport: 'reach', hub: null }),
  ],
  pool: {
    hasPool: true, poolId: 'abcdefghijkl',
    problems: ['pool_member_exists'],
    members: [{ instanceId: 'box-c', name: 'box-c', problems: ['trust_not_set'] }],
    secret: { generation: 2, of: 4, converged: 3, waiting: ['box-c'] },
    trust: 'pool',
  },
  selfHub: SELF_HUB({}),
  hubNetworkSuspect: false,
};

// ── The plain-language gate ────────────────────────────────────────────────────────────
// The leak patterns, verbatim: a raw snake_case code, a uuid, a bare revision, a 7–40 hex sha, and a
// shell script path. `[data-technical]` is the ONE disclosure that may hold the internal ids.
const T1_PATTERNS = [
  [/\b[a-z]+(_[a-z0-9]+)+\b/, 'a raw server code'],
  [/[0-9a-f]{8}-[0-9a-f]{4}-/i, 'a uuid'],
  [/\brev \d/i, 'a bare revision'],
  [/\b[0-9a-f]{7,40}\b/i, 'a bare hex id'],
  [/bin\/[a-z-]+\.sh/, 'a shell script path'],
];

// The raw strings the page renders, plus the representative codes.
const T1_RAW_STRINGS = [
  'display_name_too_long', 'machines_unavailable', 'hub_bridge_unavailable', 'setup_required',
  'data_catching_up', 'pool_member_exists', 'trust_not_set', 'machine_unreachable',
  'owner_channel_required', 'step_up_required',
  'Data coordinators (max 2)', 'Application bytes observed (partial)', 'enabled access hubs',
  'replica queue', 'Fingerprint cfg-', 'cfg-authority-1', 'rev 3', 'rev 2',
  'tools/away-path.sh', 'Run: tools/away-path.sh doctor',
  'Configure fleet traffic', 'Fleet traffic setup',
];

/** The visible text the scan reads: tags stripped, every `[data-technical]` disclosure removed first. */
function visibleTextT1(html) {
  const withoutTechnical = String(html)
    .replace(/<details[^>]*\bdata-technical\b[^>]*>[\s\S]*?<\/details>/g, ' ');
  return withoutTechnical.replace(/<[^>]*>/g, ' ');
}

test('the rendered desktop page carries no raw code, id, revision, sha or script path', () => {
  const client = fleetPage(RICH);
  const html = String(client.dom.panel.innerHTML);
  assert.ok(html.length > 2000, 'the page really rendered (' + html.length + ' bytes)');
  assert.ok(html.indexOf('data-fleet-settings') !== -1, 'and it carries the Fleet settings section');
  assert.ok(html.indexOf('data-technical') !== -1, 'with its Technical details disclosure');

  const text = visibleTextT1(html);
  for (const [pattern, what] of T1_PATTERNS) {
    const hit = pattern.exec(text);
    assert.strictEqual(hit, null, what + ' is visible text: ' + (hit && hit[0]));
  }
  for (const raw of T1_RAW_STRINGS) {
    assert.strictEqual(text.indexOf(raw), -1, 'the raw string is visible text: ' + raw);
  }
});

test('the scan is real — it fails on the same page if the disclosure is not excluded', () => {
  // The negative control: proving the scanner reads the page rather than an empty string. The internal
  // facts DO appear in the markup — they are simply not visible text.
  const client = fleetPage(RICH);
  const html = String(client.dom.panel.innerHTML);
  assert.ok(/abcdefghijkl/.test(html), 'the pool id is in the markup, under Technical details');
  assert.strictEqual(visibleTextT1(html).indexOf('abcdefghijkl'), -1, 'and NOT in the visible text');
  assert.strictEqual(/\b[a-z]+(_[a-z0-9]+)+\b/.test(visibleTextT1(FLEET_SOURCE.replace(/<[^>]*>/g, ''))), true,
    'the pattern does match a raw code — the lint is not vacuous');
});

test('the whole page is scanned, not only the section (cards, summary rows and banners included)', () => {
  const client = fleetPage(RICH);
  const html = String(client.dom.panel.innerHTML);
  // The text outside the section is what the gate calls "rendered card, fleet and section-summary
  // HTML": everything up to the section's own markup, plus the section summary itself.
  const beforeSection = html.slice(0, html.indexOf('<details class="mpc-fleet-settings"'));
  assert.ok(beforeSection.length > 500, 'the cards really rendered (' + beforeSection.length + ' bytes)');
  const text = visibleTextT1(beforeSection);
  for (const [pattern, what] of T1_PATTERNS) {
    const hit = pattern.exec(text);
    assert.strictEqual(hit, null, what + ' is visible on a card: ' + (hit && hit[0]));
  }
  // The summary line itself is visible even while the section is collapsed — it is the ONE line a
  // reader sees without opening anything, so it is scanned on its own.
  const section = html.slice(html.indexOf('<details class="mpc-fleet-settings"'));
  const summary = /<summary class="mpc-section-head">[\s\S]*?<\/summary>/.exec(section);
  assert.ok(summary, 'the section has a summary line');
  const summaryText = String(summary[0]).replace(/<[^>]*>/g, ' ').trim();
  assert.strictEqual(summaryText, 'Fleet settings', 'the summary is the words "Fleet settings", nothing else');
  for (const [pattern] of T1_PATTERNS) assert.strictEqual(pattern.exec(summaryText), null, 'nothing raw in the summary');
});

// ── Internal ids are disclosed, never displayed ───────────────────────────────────────────
test('the instance id, revisions, authority and fingerprint appear only under [data-technical]', () => {
  const client = fleetPage(RICH);
  const html = String(client.dom.panel.innerHTML);
  const technical = /<details[^>]*\bdata-technical\b[^>]*>[\s\S]*?<\/details>/.exec(html);
  assert.ok(technical, 'the section carries ONE Technical details disclosure');
  const disclosure = String(technical[0]);
  const outside = html.replace(disclosure, ' ');

  for (const value of ['abcdefghijkl', 'cfg-authority-1', 'Assignment revision']) {
    assert.ok(disclosure.indexOf(value) !== -1, 'the disclosure carries ' + value);
    assert.strictEqual(outside.indexOf(value), -1, value + ' appears outside the disclosure');
  }
  // The fingerprint the section renders is the presenter's own value for this assignment.
  const fingerprint = /<dt>Fingerprint<\/dt><dd>([^<]*)<\/dd>/.exec(disclosure);
  assert.ok(fingerprint && /^cfg-/.test(fingerprint[1]), 'the fingerprint is rendered in the disclosure');
  assert.strictEqual(outside.indexOf(fingerprint[1]), -1, 'and nowhere else');
  // The copyable configuration is the disclosure's own textarea.
  assert.match(disclosure, /<textarea class="mpc-fleet-copy"[^>]*>/, 'with the copyable configuration');
});

// ── The old toolbar renders nowhere ────────────────────────────────────────────────────────
test('the bottom "Fleet traffic setup" toolbar and its labels render nowhere on the desktop page', () => {
  const gone = [
    'data-machine-hub-setup',
    'Configure fleet traffic',
    'Fleet traffic setup',
    'Data coordinators (max 2)',
    'Application bytes observed (partial)',
  ];
  const states = [RICH, FS3];
  for (const state of states) {
    const client = fleetPage(state);
    const html = String(client.dom.panel.innerHTML);
    for (const phrase of gone) {
      assert.strictEqual(html.indexOf(phrase), -1, 'the old toolbar still renders "' + phrase + '"');
    }
    // The three controls that moved out of the page header keep working, from the section.
    assert.match(html, /data-fleet-settings-action="show-code"/, 'Show a code is in the section');
    assert.match(html, /data-fleet-settings-action="leave-pool"/, 'and Leave pool is');
    assert.match(html, /data-fleet-trust/, 'and the Trust-all control is');
  }
});

test('the module that built the toolbar no longer exports it', () => {
  // `machineHubSetupToolbarHtml` is deleted, not merely unreferenced: the shared presenter is
  // loaded by BOTH surfaces, so leaving the builder behind leaves the label string shipped.
  const presenter = read('public/js/machine-hub-presenter.js');
  assert.strictEqual(presenter.indexOf('machineHubSetupToolbarHtml'), -1, 'the toolbar builder is deleted');
  const page = read('public/js/app/machines-page.js');
  assert.strictEqual(page.indexOf('machine-hub-setup-host'), -1, 'and its mount is gone from the page');
});

// ── "Choose the main machine" → the section, then Apply ─────────────────────────────
test('choose-main opens Fleet settings with the Main select focused and enabled (two hubs, a pool)', () => {
  const client = fleetPage(FS3);
  const html = String(client.dom.panel.innerHTML);
  // A pool exists, so the selects are editable and the Apply button is live.
  assert.match(html, /<select id="mpc-fleet-main" data-fleet-field="main">/, 'the Main select renders enabled');
  assert.doesNotMatch(html, /<select id="mpc-fleet-main"[^>]*disabled/, 'and is not disabled');
  assert.match(html, /data-fleet-settings-action="apply-main">Apply</, 'Apply is enabled too');

  const root = { open: false, scrolled: false, scrollIntoView() { this.scrolled = true; } };
  const select = { id: 'mpc-fleet-main', disabled: false, focused: false, focus() { this.focused = true; } };
  client.dom.panel.querySelector = (selector) => (selector === '[data-fleet-settings]' ? root : null);
  const realGet = client.dom.document.getElementById;
  client.dom.document.getElementById = (id) => (id === 'mpc-fleet-main' ? select : realGet(id));

  assert.strictEqual(client.context.fleetSettingsOpenSettings(), true, 'the section opened');
  assert.strictEqual(root.open, true, 'the disclosure is open');
  assert.strictEqual(root.scrolled, true, 'and scrolled into view');
  assert.strictEqual(select.focused, true, 'and the Main machine select took focus');
  assert.strictEqual(select.disabled, false, 'and it is enabled (this state has a pool)');
});

test('Apply posts the EXISTING population-assignment writes — this machine first, then every dialable member', async () => {
  const client = fleetPage(FS3);
  // The page re-reads the list through the harness's own fetch, which is also what records the calls —
  // so the route answer is the fixture, the pool facts included, and the recording is untouched.
  const realFetch = client.context.fetch;
  client.context.fetch = (url, init) => realFetch(url, init).then((res) => {
    if (String(url).split('?')[0] !== '/api/machines') return res;
    return res.json().then((data) => ({
      ok: res.ok, status: res.status,
      json: () => Promise.resolve(Object.assign({}, data, { selfHub: FS3.selfHub })),
    }));
  });
  await client.context.showMachinesPanel();
  const before = client.calls.length;

  // The two selects' values are what the user chose. `box-b` is the new main machine; no backup.
  const main = client.dom.document.getElementById('mpc-fleet-main');
  const backup = client.dom.document.getElementById('mpc-fleet-backup');
  main.value = 'box-b';
  backup.value = 'none';

  assert.strictEqual(await client.context.fleetSettingsApplyMain(), true);

  const writes = client.calls.slice(before).filter((call) => call.method === 'PUT');
  assert.deepStrictEqual(writes.map((call) => call.path), [
    '/api/population-assignment',
    '/api/machines/box-a/population-assignment',
    '/api/machines/box-b/population-assignment',
    '/api/machines/box-c/population-assignment',
  ], 'this machine is written first, then each member this machine can dial — once each, in order');
  const body = JSON.parse(String(writes[0].body));
  for (const write of writes.slice(1)) {
    assert.strictEqual(write.body, writes[0].body, 'the SAME configuration travels to every target');
  }
  assert.deepStrictEqual(body.assignment.coordinatorIds, ['box-b'], 'the chosen main machine');
  assert.strictEqual(body.assignment.poolId, 'abcdefghijkl', 'in the pool this machine is already in');
  assert.strictEqual(typeof body.expectedRevision, 'number', 'a revision fence rides every write');
  assert.deepStrictEqual(Object.keys(body).sort(), ['assignment', 'expectedRevision'], 'the config dialog\'s own body shape — no new endpoint, no new field');
  assert.ok(client.callsTo('/api/machines').length >= 1, 'and the page re-reads its own state afterwards');
});

test('a member that refuses the write gets its own "Finish on <name>" toast after the reload, never silence', async () => {
  const client = fleetPage(FS3);
  const realFetch = client.context.fetch;
  client.context.fetch = (url, init) => {
    const path = String(url).split('?')[0];
    if (path === '/api/machines/box-c/population-assignment') {
      return realFetch(url, init).then(() => ({ ok: false, status: 403, json: () => Promise.resolve({ ok: false, code: 'owner_channel_required' }) }));
    }
    return realFetch(url, init).then((res) => {
      if (path !== '/api/machines') return res;
      return res.json().then((data) => ({ ok: res.ok, status: res.status, json: () => Promise.resolve(Object.assign({}, data, { selfHub: FS3.selfHub })) }));
    });
  };
  const toasts = [];
  client.context.toast = (message) => { toasts.push(String(message)); };
  await client.context.showMachinesPanel();
  client.dom.document.getElementById('mpc-fleet-main').value = 'box-b';
  client.dom.document.getElementById('mpc-fleet-backup').value = 'none';

  assert.strictEqual(await client.context.fleetSettingsApplyMain(), true, 'the owner\'s own write still succeeded');
  const finish = toasts.filter((message) => /^Finish on /.test(message));
  assert.strictEqual(finish.length, 1, 'exactly one toast, for the one member that refused: ' + JSON.stringify(toasts));
  assert.match(finish[0], /^Finish on .+ — open its CTM page$/);
  assert.ok(!toasts.some((message) => /owner_channel_required/.test(message)), 'the raw code never reaches the visible text');
});

test('a member with no dialable address is finished on its own page, never silently skipped', () => {
  const client = fleetPage({
    machines: [ROW('box-a'), ROW('box-d', { url: '', urls: [], publicOrigin: 'https://box-d.example:3456', hub: null })],
    pool: { hasPool: true, poolId: 'abcdefghijkl' },
    selfHub: SELF_HUB({ population: { configured: true, revision: 4, poolId: 'abcdefghijkl', assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority-1', revision: 2, coordinatorIds: ['hub-1'] } } }),
  });
  const html = String(client.dom.panel.innerHTML);
  assert.match(html, /data-fleet-finish="box-d">Finish on Box box-d — <a class="mpc-fleet-link" href="https:\/\/box-d\.example:3456"/,
    'the line names the machine and links to its own CTM page');
  assert.match(html, /data-fleet-apply-to>Applies to Box box-a\./, 'only a dialable member is in "applies to"');
});

// ── the section's own shape ────────────────────────────────────────
test('the section renders collapsed by default and is the LAST thing on the page, after the cards', () => {
  const client = fleetPage(RICH);
  const html = String(client.dom.panel.innerHTML);
  const at = html.indexOf('<details class="mpc-fleet-settings"');
  assert.ok(at !== -1, 'the section is on the page');
  const lastCard = html.slice(0, at).lastIndexOf('<article class="machine-page-card');
  assert.ok(lastCard !== -1, 'the machine cards really rendered before it');
  assert.strictEqual(/<details class="mpc-fleet-settings"[^>]*\bopen\b/.test(html), false, 'collapsed by default');
  // It is a persisted section, keyed `fleet:settings` in the page's own store.
  assert.match(html, /data-fleet-settings data-section="fleet:settings"/, 'with the store key the page persists under');
});

test('the coordinators line, the traffic sentence and the backup queue read as facts', () => {
  const client = fleetPage(RICH);
  const html = String(client.dom.panel.innerHTML);
  assert.match(html, /data-fleet-coordinators>Main machine: Laptop A · Backup: Box box-a</,
    'names, never an "access hubs" count');
  assert.match(html, /data-fleet-traffic>CTM data exchanged with other machines since CTM started: 4\.0 KB \(approximate\)/,
    'the traffic sentence, with no protocol/TLS footnote');
  assert.match(html, /data-fleet-queue>Waiting to copy to the backup machine: 7</,
    'the queue line, shown because a backup is set');
  const noBackup = fleetPage({
    machines: [], pool: { hasPool: true, poolId: 'abcdefghijkl' },
    selfHub: SELF_HUB({ population: { configured: true, revision: 4, poolId: 'abcdefghijkl', assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority-1', revision: 2, coordinatorIds: ['hub-1'] } } }),
  });
  assert.doesNotMatch(String(noBackup.dom.panel.innerHTML), /data-fleet-queue/, 'and is absent with no backup set');
});

test('a responsibility is saved from a select, and a refusal is worded, never a raw code', async () => {
  const client = fleetPage(RICH);
  const html = String(client.dom.panel.innerHTML);
  assert.match(html, /Shared memory lives on:/, 'the label is the plain one');
  assert.match(html, /Updates are coordinated by:/, 'for both rows');
  assert.match(html, /<select id="mpc-fleet-responsibility-memory-home" data-fleet-field="responsibility-memory-home">/,
    'and the assignee is a SELECT, not the dialog\'s free-text instance id');
  assert.doesNotMatch(html, /placeholder="[^"]*instance/i, 'no free-text instance id input');

  // A refused save shows the map's sentence; the code rides data-code, never the sentence.
  client.context.fetch = (url, init) => Promise.resolve({
    ok: false, status: 409,
    json: () => Promise.resolve({ ok: false, code: 'role_revision_conflict' }),
  });
  client.dom.document.getElementById('mpc-fleet-responsibility-memory-home').value = 'box-a';
  assert.strictEqual(await client.context.fleetSettingsSaveResponsibility('memory-home', null), false);
  const status = client.dom.document.getElementById('mpc-fleet-status');
  assert.strictEqual(status.textContent, 'The hub setting changed a moment ago — reload and try again');
  assert.strictEqual(/[_]/.test(status.textContent), false, 'no raw code in the status line');
});

// The fixture above feeds `responsibilities` as an ARRAY, but the LIVE page is fed what
// `GET /api/machines` really sends (lib/api/machines.js `_responsibilitiesForSelf`): a NAME-KEYED
// OBJECT. Every real assignment rendered as "not set" until the presenter read that shape — this is
// the render the user saw, so it is asserted end to end through the shipped section.
test('a server-shaped responsibilities object renders the assignee, never "not set"', () => {
  const serverShape = {
    'memory-home': { name: 'memory-home', assigneeInstanceId: 'hub-1', revision: 3, updatedAt: NOW },
    'fleet-updates': { name: 'fleet-updates', assigneeInstanceId: 'hub-1', revision: 3, updatedAt: NOW },
  };
  const client = fleetPage({
    machines: [ROW('box-a')],
    pool: { hasPool: true, poolId: 'abcdefghijkl', problems: [], members: [] },
    selfHub: SELF_HUB({ responsibilities: serverShape }),
  });
  const html = String(client.dom.panel.innerHTML);
  assert.match(html, /data-fleet-responsibility="memory-home"[\s\S]*?Current: Laptop A/, 'the memory home names its assignee');
  assert.match(html, /data-fleet-responsibility="fleet-updates"[\s\S]*?Current: Laptop A/, 'and so does the update coordinator');
  assert.strictEqual(html.indexOf('Current: not set'), -1, 'no row fell back to "not set"');
  assert.match(html, /<select id="mpc-fleet-responsibility-memory-home"[^>]*>[\s\S]*?<option value="hub-1" selected>[^<]*Laptop A/,
    'and the select is pre-selected on the real assignee');

  // The same state with both keys null is honestly unset — the fix never invents an assignment.
  const unset = fleetPage({
    machines: [ROW('box-a')],
    pool: { hasPool: true, poolId: 'abcdefghijkl', problems: [], members: [] },
    selfHub: SELF_HUB({ responsibilities: { 'memory-home': null, 'fleet-updates': null } }),
  });
  assert.match(String(unset.dom.panel.innerHTML), /Current: not set/, 'null values still read as "not set"');
});

test('the two reach sections render inside the section, under their own heading', () => {
  const client = fleetPage(RICH);
  const html = String(client.dom.panel.innerHTML);
  assert.match(html, /<div class="mpc-fleet-group" data-fleet-group="reach">/, 'the reach group is in the section');
  assert.match(html, /<strong>Machines that reach this one<\/strong>/, 'with its plain heading');
  assert.match(html, /Who can reach this machine/, 'and the grant section beneath it');
});

test('with no pool the section says where to go — its controls are present, never a dead end', () => {
  const client = fleetPage({
    machines: [ROW('box-a', { hub: null })],
    pool: { hasPool: false },
    selfHub: SELF_HUB({ population: { configured: false }, hub: HUB({ enabled: false, state: 'box' }) }),
  });
  const html = String(client.dom.panel.innerHTML);
  assert.match(html, /<select id="mpc-fleet-main"[^>]*disabled/, 'the selects are disabled with no pool');
  assert.match(html, /data-fleet-settings-action="apply-main"[^>]*disabled/, 'so is Apply');
  assert.doesNotMatch(html, /data-fleet-settings-action="leave-pool"/, 'and Leave pool is not offered');
  // The dead end is closed by the fleet bar's own action, which is on the SAME page.
  assert.match(html, /data-fleet-action="make-pool"/, 'the page still shows the one way out of the no-pool state');
});

// The Apply button is the section's own primary control, so it must carry the SAME `disabled`
// as the Main select it applies — a live-looking accent button over a locked select is a lie the user
// only discovers by clicking it. This is the parity the model already computes (`editable = main
// .editable && hasPool`); the CSS only makes the disabled state VISIBLE.
test('the Fleet settings Apply button is disabled exactly when the Main select is, in both states', () => {
  function pair(client) {
    const html = String(client.dom.panel.innerHTML);
    const select = html.match(/<select id="mpc-fleet-main"[^>]*>/);
    const apply = html.match(/<button[^>]*data-fleet-settings-action="apply-main"[^>]*>/);
    assert.ok(select && apply, 'both the Main select and Apply render');
    return {
      select: /\bdisabled\b/.test(select[0]),
      apply: /\bdisabled\b/.test(apply[0]),
      applyAria: /aria-disabled="true"/.test(apply[0]),
    };
  }
  assert.deepStrictEqual(pair(fleetPage({
    machines: [ROW('box-a', { hub: null })],
    pool: { hasPool: false },
    selfHub: SELF_HUB({ population: { configured: false }, hub: HUB({ enabled: false, state: 'box' }) }),
  })), { select: true, apply: true, applyAria: true }, 'no pool: the model refuses BOTH, and Apply says so in ARIA too');
  assert.deepStrictEqual(pair(fleetPage(FS3)), { select: false, apply: false, applyAria: false },
    'a pool exists: both are live — the disabled attribute never leaks onto the editable state');
});

test('the section is ONE mount: binding twice is idempotent and the toggle listener persists the state', () => {
  const client = fleetPage(RICH);
  const panel = client.dom.panel;
  assert.strictEqual(panel.dataset.machinesFleetSettingsBound, '1', 'the page mounted the section\'s listener');
  assert.strictEqual(client.context.fleetSettingsMount(panel), true, 'mounting again is a no-op, not a second listener');
  const clickCount = panel.listeners.click.length;
  const toggleCount = panel.listeners.toggle.length;
  client.context.fleetSettingsMount(panel);
  client.context.fleetSettingsMount(panel);
  assert.strictEqual(panel.listeners.click.length, clickCount, 'no duplicate click listener');
  assert.strictEqual(panel.listeners.toggle.length, toggleCount, 'no duplicate toggle listener');

  // The toggle writes through the page's own store reader/writer, under `fleet:settings`.
  const writes = [];
  let stored = {};
  client.context.machinesPageSectionsRead = () => stored;
  client.context.machinesPageSectionsWrite = (store) => { writes.push(JSON.parse(JSON.stringify(store))); stored = store; };
  const node = { open: true, getAttribute: (name) => (name === 'data-section' ? 'fleet:settings' : null) };
  panel.listeners.toggle.forEach((fn) => fn({ target: node }));
  assert.strictEqual(writes.length, 1, 'the toggle persisted once');
  assert.deepStrictEqual(writes[0], { 'fleet:settings': true }, 'as open, under the section\'s own key');
  assert.strictEqual(client.context.FLEET_SETTINGS_VIEW.STORE_KEY, 'fleet:settings', 'the one key both halves name');

  // ...and the next render honours it: the same section comes back open ("remembered").
  client.context.renderMachinesPage();
  assert.match(String(panel.innerHTML), /<details class="mpc-fleet-settings"[^>]*\bopen\b/,
    'the section re-renders open once the store says so');
  assert.strictEqual(panel.dataset.machinesFleetSettingsBound, '1', 'and the mount is still idempotent');
});

test('opening the section is idempotent — an already-open section is not re-scrolled or re-focused forever', () => {
  const client = fleetPage(FS3);
  const root = { open: true, scrolls: 0, scrollIntoView() { this.scrolls += 1; } };
  const select = { focused: 0, focus() { this.focused += 1; } };
  client.dom.panel.querySelector = (selector) => (selector === '[data-fleet-settings]' ? root : null);
  const realGet = client.dom.document.getElementById;
  client.dom.document.getElementById = (id) => (id === 'mpc-fleet-main' ? select : realGet(id));
  client.context.fleetSettingsOpenSettings();
  client.context.fleetSettingsOpenSettings();
  assert.strictEqual(root.open, true, 'still open');
  assert.strictEqual(select.focused, 2, 'focus is taken each time the action is used (the user asked for it)');
  const clicks = client.dom.panel.listeners.click.length;
  client.context.fleetSettingsMount(client.dom.panel);
  assert.strictEqual(client.dom.panel.listeners.click.length, clicks, 'and no second listener was added');
});

test('no code path in the section writes a raw code into visible text', () => {
  // A structural guard for the section itself: every sentence it can show is built through
  // `machinesErrorText`/`fleetSettingsPlain` (the map), and `data-code` is the only carrier of a code.
  const source = FLEET_SOURCE;
  assert.strictEqual(/data-fleet-status[^>]*>\s*'\s*\+\s*code/.test(source), false, 'the status line is never built from a bare code');
  assert.match(source, /function fleetSettingsPlain\(/, 'the map is reached through ONE helper');
  assert.match(source, /fleetSettingsPlain\(error && error\.code/, 'and every refusal goes through it');
  const model = client0Model();
  assert.strictEqual(model, true, 'the section model renders from facts alone');
});

/** A tiny realm check: the section model is pure (facts in, no DOM, no clock). */
function client0Model() {
  const client = fleetPage(RICH);
  const facts = client.context.machinesFleetFacts(client.context._machinesPageState, NOW);
  const view = client.context.machinesViewModel(facts);
  const model = client.context.FLEET_SETTINGS_VIEW.model(facts, view, { selfInstanceId: 'hub-1' });
  const html = client.context.FLEET_SETTINGS_VIEW.html(model, {});
  return typeof html === 'string' && html === client.context.FLEET_SETTINGS_VIEW.html(model, {});
}

// ── Fleet settings on a fleet that HAS the coordinator switch ────────────────────
// With `selfHub.switch` present the section stops being a direct editor: a Main change is the switch
// dialog (no PUT), a Backup-only change is preflight+start, and the two responsibility rows read as
// text that moves with the coordinator. The switch module is folded into
// public/js/fleet-settings-view.js — the same file this page already loads through the harness — so
// the realm carries it with no extra script.

// A pool whose assignment exists, so the section is editable — and `switch: null`, which is the ONE
// "feature on, nothing running" value (a MISSING key would be the old page).
const SWITCH_ON = {
  machines: [ROW('box-a'), ROW('box-b'), ROW('box-c', { hub: null })],
  pool: { hasPool: true, poolId: 'abcdefghijkl', problems: [], members: [] },
  selfHub: SELF_HUB({
    population: {
      configured: true, revision: 4, poolId: 'abcdefghijkl',
      assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority-1', revision: 2, coordinatorIds: ['hub-1', 'box-a'] },
    },
    switch: null,
  }),
};

/** The page realm, which already carries the coordinator switch module (fleet-settings-view.js). */
function fleetSwitchPage(state, options) {
  const client = fleetPage(state, options);
  assert.equal(typeof client.context.COORDINATOR_SWITCH_CONTROLS.forPage, 'function', 'the realm carries the switch module');
  return client;
}

/** The page re-reads its list while it paints; the fixture keeps the switch-bearing selfHub on that path. */
function keepSelfHub(client, selfHubFacts) {
  const realFetch = client.context.fetch;
  client.context.fetch = (url, init) => realFetch(url, init).then((res) => {
    if (String(url).split('?')[0] !== '/api/machines') return res;
    return res.json().then((data) => ({
      ok: res.ok, status: res.status,
      json: () => Promise.resolve(Object.assign({}, data, { selfHub: selfHubFacts })),
    }));
  });
}

test('with the switch on, the responsibility rows are read-only text and carry no Save control', () => {
  const on = fleetSwitchPage(SWITCH_ON);
  const html = String(on.dom.panel.innerHTML);
  assert.match(html, /data-fleet-responsibility-readonly="memory-home"/, 'the memory row is a read-only line');
  assert.match(html, /data-fleet-responsibility-readonly="fleet-updates"/, 'and so is the updates row');
  assert.match(html, /Shared memory lives on:[^<]*\(moves with the coordinator\)/, 'worded as text, naming the coordinator rule');
  assert.doesNotMatch(html, /data-fleet-field="responsibility-memory-home"/, 'no select to pick an assignee');
  assert.doesNotMatch(html, /data-fleet-settings-action="save-responsibility"/, 'and no Save button for a row nobody owns');

  // The same page WITHOUT the key is today's editor: the feature flag is the only difference.
  const off = fleetSwitchPage(FS3);
  const offHtml = String(off.dom.panel.innerHTML);
  assert.match(offHtml, /<select id="mpc-fleet-responsibility-memory-home"/);
  assert.match(offHtml, /data-fleet-settings-action="save-responsibility"/);
  assert.doesNotMatch(offHtml, /moves with the coordinator/);
});

test('a Main change opens the switch dialog and sends NO population write', async () => {
  const client = fleetSwitchPage(SWITCH_ON);
  keepSelfHub(client, SWITCH_ON.selfHub);
  client.context.fetch = ((real) => (url, init) => {
    if (String(url).split('?')[0] === '/api/coordinator-switch/preflight') {
      // Go through the harness's own fetch first: the recorded call is the assertion, the scripted
      // answer is only what the page must render.
      return real(url, init).then(() => ({
        ok: true, status: 200,
        json: () => Promise.resolve({ ok: true, preflightId: 'pf-main', kind: 'switch', targetInstanceId: 'box-b', oldPrimaryId: 'hub-1', blocking: false, facts: [{ id: 'reachable', status: 'ok', text: 'box-b is reachable' }] }),
      }));
    }
    return real(url, init);
  })(client.context.fetch);
  await client.context.showMachinesPanel();
  const before = client.calls.length;

  // The two selects are the user's choice: box-b becomes the main machine.
  client.dom.document.getElementById('mpc-fleet-main').value = 'box-b';
  client.dom.document.getElementById('mpc-fleet-backup').value = 'box-a';
  assert.strictEqual(await client.context.fleetSettingsApplyMain(), true, 'the section handed the change to the dialog');

  const sent = client.calls.slice(before);
  assert.deepStrictEqual(sent.map((call) => call.path), ['/api/coordinator-switch/preflight'], 'the preflight and nothing else');
  assert.strictEqual(sent.some((call) => call.method === 'PUT'), false, 'the coordinator is NOT changed by a direct configuration write');
  const body = JSON.parse(String(sent[0].body));
  assert.strictEqual(body.targetInstanceId, 'box-b');
  assert.strictEqual(body.kind, 'switch');

  const dialogs = client.dom.document.body.children.filter((node) => typeof node.getAttribute === 'function' && node.getAttribute('data-machine-hub-modal') !== null);
  assert.strictEqual(dialogs.length, 1, 'exactly ONE switch dialog is mounted on the page');
  assert.match(String(dialogs[0].innerHTML), /<h3 id="machine-hub-dialog-title"[^>]*>Make Box box-b the coordinator\?<\/h3>/, 'with the confirm dialog\'s own title');
  assert.match(String(dialogs[0].innerHTML), /box-b is reachable/, 'and its preflight facts');
});

test('a Backup-only change runs the preflight and the start, and words both in the section status', async () => {
  const client = fleetSwitchPage(SWITCH_ON);
  keepSelfHub(client, SWITCH_ON.selfHub);
  client.context.fetch = ((real) => (url, init) => {
    const path = String(url).split('?')[0];
    if (path === '/api/coordinator-switch/preflight') {
      return real(url, init).then(() => ({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, preflightId: 'pf-backup', kind: 'backup', blocking: false, facts: [] }) }));
    }
    if (path === '/api/coordinator-switch') {
      return real(url, init).then(() => ({ ok: true, status: 202, json: () => Promise.resolve({ ok: true, switch: { switchId: 'sw-backup', phase: 'preparing' } }) }));
    }
    return real(url, init);
  })(client.context.fetch);
  await client.context.showMachinesPanel();
  const before = client.calls.length;

  client.dom.document.getElementById('mpc-fleet-main').value = 'hub-1'; // unchanged: the main machine stays
  client.dom.document.getElementById('mpc-fleet-backup').value = 'box-b'; // only the backup moves
  assert.strictEqual(await client.context.fleetSettingsApplyMain(), true);

  const sent = client.calls.slice(before).filter((call) => call.path.indexOf('/api/coordinator-switch') === 0);
  assert.deepStrictEqual(sent.map((call) => call.method), ['POST', 'POST'], 'preflight, then start');
  assert.strictEqual(JSON.parse(String(sent[0].body)).kind, 'backup');
  assert.strictEqual(JSON.parse(String(sent[0].body)).targetInstanceId, 'box-b');
  const start = JSON.parse(String(sent[1].body));
  assert.strictEqual(start.preflightId, 'pf-backup', 'the start carries the preflight it just checked');
  assert.ok(start.requestId, 'and one request id');
  assert.strictEqual(client.calls.some((call) => call.method === 'PUT'), false, 'never a direct configuration write');
  assert.match(client.dom.document.getElementById('mpc-fleet-status').textContent, /Switch started/);
});

test('a blocking backup preflight shows the block texts and starts nothing', async () => {
  const client = fleetSwitchPage(SWITCH_ON);
  keepSelfHub(client, SWITCH_ON.selfHub);
  client.context.fetch = ((real) => (url, init) => {
    if (String(url).split('?')[0] === '/api/coordinator-switch/preflight') {
      return real(url, init).then(() => ({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, preflightId: 'pf-block', kind: 'backup', blocking: true, facts: [{ id: 'never-synced', status: 'block', text: 'box-b has never synced' }] }) }));
    }
    return real(url, init);
  })(client.context.fetch);
  await client.context.showMachinesPanel();
  const before = client.calls.length;

  client.dom.document.getElementById('mpc-fleet-main').value = 'hub-1';
  client.dom.document.getElementById('mpc-fleet-backup').value = 'box-b';
  assert.strictEqual(await client.context.fleetSettingsApplyMain(), false, 'a blocked change is not started');
  const sent = client.calls.slice(before).filter((call) => call.path.indexOf('/api/coordinator-switch') === 0);
  assert.strictEqual(sent.length, 1, 'the preflight ran; no start was posted');
  assert.strictEqual(client.dom.document.getElementById('mpc-fleet-status').textContent, 'box-b has never synced');
});

// Fold: tests/coordinator-switch-ui.test.js now lives here — same subject (the coordinator
// switch surface that public/js/fleet-settings-view.js builds).
//
// The ONE coordinator switch surface both Machines
// pages mount — folded into public/js/fleet-settings-view.js (it was
// public/js/coordinator-switch-controls.js; the pinned shells allow no new script tag).
//
// The realm loads the REAL classic scripts the way the two shells load them (presenter, coordinator
// controls, card controller), with the shared fake DOM from tests/helpers/machine-hub-ui-fixture.js.
// Nothing here writes, listens on a port or reads a clock.

const {
  NOW: HUB_NOW, makeDom, makePanel, PAGE, hubBlock, machineRow, selfHub, listData, adapterFor, flushMicrotasks, plain,
} = require('./helpers/machine-hub-ui-fixture.js');

const COORD_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'fleet-settings-view.js'), 'utf8');
const ACCESS_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-access-shared.js'), 'utf8');
const VM_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machines-view-model.js'), 'utf8');
// The view model's coordinator-switch half is
// its own classic script now, loaded by both pages IMMEDIATELY after the view model — the switch
// names this suite reads (`M.machinesSwitchView`) are merged back from it.
const SWITCH_VIEW_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machines-switch-view.js'), 'utf8');

// The fixture realm already holds the presenter + the card controller; add the view model (the
// progress words live behind it), the coordinator surface (folded into
// public/js/fleet-settings-view.js) and the pending trio (folded into
// public/js/machine-access-shared.js), all as classic scripts in page order — pool, view model, its
// switch half, Fleet settings, machine-access-shared.
vm.runInContext(VM_SRC, PAGE, { filename: 'machines-view-model.js' });
vm.runInContext(SWITCH_VIEW_SRC, PAGE, { filename: 'machines-switch-view.js' });
vm.runInContext(COORD_SRC, PAGE, { filename: 'fleet-settings-view.js' });
vm.runInContext(ACCESS_SRC, PAGE, { filename: 'machine-access-shared.js' });

// The module must never reach for a blocking browser prompt. Stub the three on the realm so a
// call would be observable — the assertion is that the count stays at zero.
const PROMPTS = [];
PAGE.alert = (text) => PROMPTS.push(['alert', String(text)]);
PAGE.confirm = (text) => { PROMPTS.push(['confirm', String(text)]); return true; };
PAGE.prompt = (text) => { PROMPTS.push(['prompt', String(text)]); return 'x'; };

const C = PAGE.COORDINATOR_SWITCH_CONTROLS;
const M = PAGE.MACHINES_VIEW_MODEL;

function factsWithSwitch(switchView) {
  return {
    now: HUB_NOW, pool: { hasPool: true, problems: [], members: [] }, rows: [],
    selfHub: Object.assign(selfHub(), switchView === undefined ? {} : { switch: switchView }),
    self: { instanceId: 'hub-1' },
  };
}

/** A fresh per-kind module instance driven by one scripted adapter (the page's own seams). */
function coordinatorFor(kind, doc, adapter) {
  C.reset(kind);
  const module = C.forPage(kind, { document: doc, request: adapter.request, refresh: adapter.refresh, now: () => HUB_NOW });
  module.bindOnce();
  return module;
}

/** A panel controller + adapter for `doc`, with one non-hub peer card already accepted. */
function switchController(doc, handler, refresh) {
  const record = adapterFor(doc, handler, refresh);
  // The page owns ONE per-kind controller (machines-page.js's own `machineHubControlsAccept`), and the
  // switch dialog names machines through it (fleet-settings-view.js `machineName`). A bare
  // `machineHubControlsCreate` would leave the dialog naming nothing (an id is never a
  // label), so the harness registers it the page's way.
  PAGE.machineHubControlsReset();
  const controller = PAGE.machineHubControlsFor('desktop', { document: record.adapter.document, now: () => HUB_NOW, request: record.adapter.request, refresh: record.adapter.refresh });
  controller.acceptMachines(listData([machineRow('box-b', hubBlock({ enabled: false }))]), record.adapter);
  return { record, controller };
}

// ── The progress line's WORDS ──────────────────────────────────────────────────────────
test('every phase renders its own sentence, with the eta in plain words', () => {
  const text = (view, mapCode) => C.coordinatorSwitchProgressText(view, mapCode);
  assert.equal(text({ phase: 'preparing' }), 'Becoming coordinator · getting ready');
  assert.equal(
    text({ phase: 'copying', progress: { domains: 5, total: 5 }, eta: { msRemaining: 1200000 } }),
    'Becoming coordinator · 5 changes left · about 20 min',
  );
  assert.equal(text({ phase: 'copying', progress: { total: 1 }, eta: { msRemaining: 20000 } }), 'Becoming coordinator · 1 change left · less than a minute');
  assert.equal(text({ phase: 'copying', progress: { total: 2 }, eta: { msRemaining: 60000 } }), 'Becoming coordinator · 2 changes left · about a minute');
  assert.equal(text({ phase: 'copying', progress: { total: 2 }, eta: null }), 'Becoming coordinator · 2 changes left · estimating…');
  assert.equal(text({ phase: 'copying' }), 'Becoming coordinator · estimating…');
  assert.equal(
    text({ phase: 'copying', targetId: 'box-b', lastWait: { reason: 'members_reaching_target' }, pendingMembers: ['box-c', 'box-d'] }),
    'Becoming coordinator · waiting for box-c, box-d to reach box-b',
  );
  assert.equal(text({ phase: 'ready' }), 'Becoming coordinator · finishing');
  assert.equal(text({ phase: 'fenced' }), 'Becoming coordinator · finishing');
  assert.equal(text({ phase: 'done', pendingMembers: [] }), 'Coordinator');
  assert.equal(text({ phase: 'done', pendingMembers: ['box-c'] }), 'Coordinator · box-c will pick up the change when online');
  assert.equal(text({}), 'Becoming coordinator');
});

test('a lastError appends the page\'s ONE plain sentence, never a raw code', () => {
  const mapped = C.coordinatorSwitchProgressText(
    { phase: 'copying', progress: { total: 1 }, eta: { msRemaining: 0 }, lastError: { code: 'copy_failed', message: 'copy_failed' } },
    (code) => 'plain<' + code + '>',
  );
  assert.equal(mapped, 'Becoming coordinator · 1 change left · less than a minute · last problem: plain<copy_failed>');
  // With no mapper the message is shown verbatim — still a sentence, never a bare code.
  assert.equal(
    C.coordinatorSwitchProgressText({ phase: 'ready', lastError: { code: 'copy_failed', message: 'The copy stopped' } }),
    'Becoming coordinator · finishing · last problem: The copy stopped',
  );
});

test('the eta helper speaks minutes, not milliseconds', () => {
  assert.equal(C.coordinatorEtaText(60000), 'about a minute');
  assert.equal(C.coordinatorEtaText(20000), 'less than a minute');
  assert.equal(C.coordinatorEtaText(600000), 'about 10 min');
  assert.equal(C.coordinatorEtaText(null), 'estimating…');
  assert.equal(C.coordinatorEtaText(-1), 'estimating…');
});

// ── The view model reads the SAME normalizer ──────────────────────────────────────────────
test('an ABSENT `switch` key is feature-off; `null` is on-with-no-switch; a phase drives "active"', () => {
  assert.equal(M.machinesSwitchView({ selfHub: selfHub() }), null, 'a missing key is null');
  const on = M.machinesSwitchView({ selfHub: selfHub({ switch: null }) });
  assert.deepEqual(plain(on), { present: true, active: false, phase: '', targetId: '' });
  const running = M.machinesSwitchView(factsWithSwitch({ phase: 'copying', targetId: 'box-b', cancellable: true }));
  assert.equal(running.active, true);
  assert.equal(running.targetId, 'box-b');
  assert.equal(running.cancellable, true);
  assert.equal(M.machinesSwitchView(factsWithSwitch({ phase: 'cancelled' })).active, false);
});

// ── the dialog ───────────────────────────────────────────────────────────────────────────────────
test('open() posts the preflight and renders the facts, the Now/After line and the marks', async () => {
  const doc = makeDom({ indexIds: true });
  const { record } = switchController(doc, (p) => {
    if (p === '/api/coordinator-switch/preflight') {
      return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-1', kind: 'switch', targetInstanceId: 'box-b', oldPrimaryId: 'hub-1', blocking: false, facts: [
        { id: 'reachable', status: 'ok', text: 'box-b is reachable' },
        { id: 'copy', status: 'warn', text: 'one member is behind' },
        { id: 'disk', status: 'unknown', text: 'disk pressure not measured' },
      ] } };
    }
    return { ok: true, status: 202, data: { ok: true, switch: { switchId: 'sw-1', phase: 'preparing' } } };
  });
  const module = coordinatorFor('desktop', doc, record.adapter);
  await module.open('box-b', 'switch');
  const html = module.dialog().overlay.innerHTML;
  assert.equal(record.calls[0].path, '/api/coordinator-switch/preflight');
  assert.equal(record.calls[0].options.body.targetInstanceId, 'box-b');
  assert.equal(record.calls[0].options.body.kind, 'switch');
  assert.match(html, /Make box-b the coordinator\?/);
  assert.match(html, /Now: This machine · After: box-b \(and This machine keeps a backup copy\)/);
  assert.match(html, /data-coordinator-fact="reachable" data-status="ok"/);
  assert.match(html, /✓<\/span> box-b is reachable/);
  assert.match(html, /!<\/span> one member is behind/);
  assert.match(html, /\?<\/span> disk pressure not measured/);
  assert.equal(doc.getElementById('machine-hub-dialog-status').textContent, 'Ready to switch — confirm to apply.');
  assert.equal(doc.getElementById('machine-hub-action-confirm').getAttribute('aria-disabled'), 'false');
});

test('Confirm is inert while the preflight blocks, and says so', async () => {
  const doc = makeDom({ indexIds: true });
  const { record } = switchController(doc, (p) => {
    if (p === '/api/coordinator-switch/preflight') {
      return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-1', kind: 'switch', blocking: true, oldPrimaryId: 'hub-1', facts: [{ id: 'offline', status: 'block', text: 'box-b has never synced' }] } };
    }
    return { ok: true, status: 202, data: { ok: true } };
  });
  const module = coordinatorFor('desktop', doc, record.adapter);
  await module.open('box-b', 'switch');
  assert.equal(doc.getElementById('machine-hub-action-confirm').getAttribute('aria-disabled'), 'true');
  assert.equal(doc.getElementById('machine-hub-action-confirm').disabled !== true, true, 'never a bare `disabled` attribute');
  assert.match(module.dialog().overlay.innerHTML, /✕<\/span> box-b has never synced/);
  assert.equal(await module.confirm(), false);
  assert.equal(record.calls.filter((call) => call.path === '/api/coordinator-switch').length, 0, 'a blocked Confirm sends no start');
  assert.equal(doc.getElementById('machine-hub-dialog-status').textContent, 'Something blocks this switch — fix it above, then Reload.');
});

test('a takeover needs the acknowledgement before Confirm can send, and carries it', async () => {
  const doc = makeDom({ indexIds: true });
  const { record } = switchController(doc, (p) => {
    if (p === '/api/coordinator-switch/preflight') {
      return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-9', kind: 'takeover', oldPrimaryId: 'hub-1', blocking: false, facts: [{ id: 'reachable', status: 'warn', text: 'hub-1 is not reachable' }] } };
    }
    return { ok: true, status: 202, data: { ok: true, switch: { switchId: 'sw-9', phase: 'preparing' } } };
  });
  const module = coordinatorFor('desktop', doc, record.adapter);
  await module.open('box-b', 'takeover');
  const html = module.dialog().overlay.innerHTML;
  assert.match(html, /Take over as coordinator on box-b\?/);
  assert.match(html, /I understand changes made on This machine since it last sent them stay on This machine until it is back online/);
  assert.match(html, /id="machine-hub-field-takeover-ack"[^>]*data-coordinator-ack="takeover"/, 'the acknowledgement is a real checkbox the delegated change handler owns');
  assert.equal(doc.getElementById('machine-hub-action-confirm').getAttribute('aria-disabled'), 'true', 'unacknowledged takeover is inert');
  assert.equal(await module.confirm(), false);
  assert.equal(record.calls.filter((call) => call.path === '/api/coordinator-switch').length, 0);
  assert.equal(doc.getElementById('machine-hub-dialog-status').textContent, 'Tick the acknowledgement before starting a takeover.');
  // Tick the box the way the browser does: one delegated change event from the very input the markup
  // declared. (The fake DOM's id index registers the id but not the parsed attributes, so the hook is
  // put on that same node here — the production read is the element's own `checked`.)
  const box = doc.getElementById('machine-hub-field-takeover-ack');
  box.setAttribute('data-coordinator-ack', 'takeover');
  box.checked = true;
  doc.dispatchEvent({ type: 'change', target: box });
  assert.equal(doc.getElementById('machine-hub-action-confirm').getAttribute('aria-disabled'), 'false');
  assert.equal(await module.confirm(), true);
  const start = record.calls.find((call) => call.path === '/api/coordinator-switch');
  assert.equal(start.options.body.preflightId, 'pf-9');
  assert.equal(start.options.body.acknowledgeLoss, true);
});

test('the start requestId is minted ONCE per dialog and reused on every retry', async () => {
  const doc = makeDom({ indexIds: true });
  let starts = 0;
  const { record } = switchController(doc, (p) => {
    if (p === '/api/coordinator-switch/preflight') {
      return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-' + (starts + 1), kind: 'switch', oldPrimaryId: 'hub-1', blocking: false, facts: [] } };
    }
    starts += 1;
    if (starts === 1) return { ok: false, status: 409, data: { ok: false, code: 'preflight_stale' } };
    return { ok: true, status: 202, data: { ok: true, switch: { switchId: 'sw-2', phase: 'preparing' } } };
  });
  const module = coordinatorFor('desktop', doc, record.adapter);
  await module.open('box-b', 'switch');
  assert.equal(await module.confirm(), false, 'the stale refusal does not start');
  assert.equal(doc.getElementById('machine-hub-dialog-status').textContent, 'The fleet changed — reopen to re-check.');
  assert.equal(doc.getElementById('machine-hub-action-reload').hidden, false, 'Reload is the ONLY way forward');
  // Reload re-runs the preflight on its own — because the owner clicked it, never silently.
  assert.equal(await module.reload(), true);
  assert.equal(await module.confirm(), true);
  const posts = record.calls.filter((call) => call.path === '/api/coordinator-switch');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].options.body.requestId, posts[1].options.body.requestId, 'a retry is the SAME intent, not a second one');
  assert.notEqual(posts[0].options.body.preflightId, posts[1].options.body.preflightId, 'but the preflight id is the freshly reloaded one');
});

test('cancel() DELETEs the switch and words a past-pivot refusal', async () => {
  const doc = makeDom({ indexIds: true });
  const { record } = switchController(doc, (p) => {
    if (p === '/api/coordinator-switch/preflight') return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-1', kind: 'switch', blocking: false, facts: [] } };
    return { ok: true, status: 202, data: { ok: true } };
  });
  const module = coordinatorFor('desktop', doc, record.adapter);
  await module.open('box-b', 'switch');
  assert.equal(await module.cancel('sw-3'), true);
  const del = record.calls.find((call) => call.options.method === 'DELETE');
  assert.equal(del.path, '/api/coordinator-switch/sw-3');

  // The pivot has passed: the server refuses with its own code.
  const doc2 = makeDom({ indexIds: true });
  const second = switchController(doc2, (p) => {
    if (p === '/api/coordinator-switch/preflight') return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-2', kind: 'switch', blocking: false, facts: [] } };
    if (p === '/api/coordinator-switch') return { ok: true, status: 202, data: { ok: true } };
    return { ok: false, status: 409, data: { ok: false, code: 'switch_past_pivot' } };
  });
  const module2 = coordinatorFor('phone', doc2, second.record.adapter);
  await module2.open('box-b', 'switch');
  await module2.cancel('sw-3');
  assert.equal(doc2.getElementById('machine-hub-dialog-status').textContent, 'Too late to cancel — the switch is finishing');
});

test('the whole flow never calls alert/confirm/prompt', async () => {
  const doc = makeDom({ indexIds: true });
  const { record } = switchController(doc, (p) => {
    if (p === '/api/coordinator-switch/preflight') return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-1', kind: 'switch', blocking: true, facts: [{ id: 'x', status: 'block', text: 'nope' }] } };
    if (p === '/api/coordinator-switch') return { ok: false, status: 409, data: { ok: false, code: 'preflight_blocked' } };
    return { ok: false, status: 409, data: { ok: false, code: 'switch_past_pivot' } };
  });
  const module = coordinatorFor('desktop', doc, record.adapter);
  await module.open('box-b', 'switch');
  await module.confirm();
  await module.reload();
  await module.cancel('sw-1');
  assert.deepEqual(PROMPTS, []);
});

// ── The card button is wired to this dialog through the ONE delegated click ───────────────
test('clicking a card\'s coordinator button opens the switch dialog with its own kind', async () => {
  const doc = makeDom({ indexIds: true });
  const record = adapterFor(doc, (p) => {
    if (p === '/api/coordinator-switch/preflight') {
      return { ok: true, status: 200, data: { ok: true, preflightId: 'pf-1', kind: 'takeover', oldPrimaryId: 'hub-1', blocking: false, facts: [{ id: 'stale', status: 'warn', text: 'hub-1 is not reachable' }] } };
    }
    return { ok: true, status: 202, data: { ok: true } };
  });
  C.reset('desktop');
  PAGE.machineHubControlsReset(); // the page's ONE per-kind controller, registered the page's way
  const controller = PAGE.machineHubControlsFor('desktop', { document: record.adapter.document, now: () => HUB_NOW, request: record.adapter.request, refresh: record.adapter.refresh });
  const panel = makePanel(doc, ['box-b']);
  controller.acceptMachines(listData([machineRow('box-b', hubBlock({ enabled: false }))]), record.adapter);
  controller.paint(panel, record.adapter);
  const card = panel.children[0];
  const button = doc.createElement('button');
  button.setAttribute('data-machine-hub-action', 'coordinator');
  button.setAttribute('data-machine-hub-machine', 'box-b');
  button.setAttribute('data-coordinator-kind', 'takeover');
  card.appendChild(button);
  doc.dispatchEvent({ type: 'click', target: button });
  await flushMicrotasks(8);
  const call = record.calls.find((c) => c.path === '/api/coordinator-switch/preflight');
  assert.ok(call, 'the delegated click reached the switch dialog');
  assert.equal(call.options.body.targetInstanceId, 'box-b');
  assert.equal(call.options.body.kind, 'takeover', 'the button\'s own kind is what is preflighted');
  // The click built the page's ONE per-kind surface (the same instance a later click reuses).
  const opened = PAGE.COORDINATOR_SWITCH_CONTROLS.forPage('desktop');
  assert.match(opened.dialog().overlay.innerHTML, /Take over as coordinator on box-b\?/);
});
