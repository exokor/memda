// @test-inputs: ../public/js/machine-hub-presenter.js ../public/js/machine-hub-switch-words.js ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/js/machines-card-html.js ../public/js/machine-pool-shared.js ../public/js/machine-pool-hub-bridge.js ../public/js/machine-join-pool.js ../public/js/machine-access-shared.js ../public/js/machine-phone-origin.js
'use strict';
// desktop/phone Machines parity.
//
// ONE fixture rendered through BOTH pages' own realms, then compared on surface-independent facts
// read back out of the HTML: the ordered (card id, chip text, status text, section keys, section
// badges, overflow ids) per card, and the fleet bar's state/sentence/action. The two surfaces are
// allowed to differ only in class names (`mpc-*` vs `mp-*`) and in the action attribute they emit
// (inline `onclick=` vs the phone's delegated `data-machine-*`) — both are per-surface inputs to the
// SAME shared builders (public/js/machines-view-model.js), never a second card implementation.
//
// The realms are loaded the way each page loads them:
//   desktop — public/index.html order, through tests/helpers/machines-page-harness.js;
//  phone — public/m/index.html order (fleet-settings-view.js included).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const S = require('./helpers/machines-page-harness');

const ROOT = S.ROOT;
const NOW = S.NOW;

// ── the phone realm ─────────────────────────────────────────────────────────────────────────────
// public/m/index.html's order for the modules the Machines card renders from (machine-hub-presenter.js
// is loaded after machine-access-shared.js there; nothing below reads a DOM at load time).
const PHONE_FILES = [
  ['js/machine-pool-hub-bridge.js', 'public/js/machine-pool-hub-bridge.js'],
  ['js/machine-pool-shared.js', 'public/js/machine-pool-shared.js'],
  ['js/machines-view-model.js', 'public/js/machines-view-model.js'],
  // Each split child right after its parent.
  ['js/machines-switch-view.js', 'public/js/machines-switch-view.js'],
  ['js/machines-card-html.js', 'public/js/machines-card-html.js'],
  ['js/fleet-settings-view.js', 'public/js/fleet-settings-view.js'],
  ['js/machine-access-shared.js', 'public/js/machine-access-shared.js'],
  // The phone-origin fleet fact, split out of machine-access-shared.js — public/m/index.html
  // loads it immediately after that module, so the phone realm must run it too.
  ['js/machine-phone-origin.js', 'public/js/machine-phone-origin.js'],
  // public/m/index.html loads the Join-a-pool flow (public/js/machine-join-pool.js) right
  // after the phone-origin module and before /m/machines.js — the phone realm must run it too, because
  // the cloud-over-SSH builder this spec compares lives there.
  ['js/machine-join-pool.js', 'public/js/machine-join-pool.js'],
  ['js/machine-hub-presenter.js', 'public/js/machine-hub-presenter.js'],
  ['js/machine-hub-switch-words.js', 'public/js/machine-hub-switch-words.js'],
  ['m/machines.js', 'public/m/machines.js'],
];
const PHONE_SOURCE = PHONE_FILES.map(([name, rel]) => [name, fs.readFileSync(path.join(ROOT, rel), 'utf8')]);

function loadPhoneRealm() {
  // `encodeURIComponent` is a browser global the cloud-over-SSH flow reads the saved ssh-agent setting
  // with (`/api/settings?key=…`), so the realm needs it exactly as public/m/index.html's page has it.
  const context = { console, Promise, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, URL, isFinite: Number.isFinite, encodeURIComponent };
  vm.createContext(context);
  for (const [name, source] of PHONE_SOURCE) vm.runInContext(source, context, { filename: name });
  assert.ok(context.CtmPhoneMachines && typeof context.CtmPhoneMachines.create === 'function',
    'public/m/machines.js must publish CtmPhoneMachines');
  assert.ok(typeof context.machinesFleetBarHtml === 'function', 'the view model must be in the phone realm');
  assert.ok(typeof context.fleetSettingsSectionHtml === 'function', 'fleet-settings-view.js must be in the phone realm');
  return context;
}

function phoneSurface(realm) {
  return realm.CtmPhoneMachines.create({
    esc: (value) => String(value == null ? '' : value),
    now: () => NOW,
    api: () => Promise.reject(new Error('no transport in this spec')),
    toast: () => {},
  });
}

// ── the ONE fixture ─────────────────────────────────────────────────────────────────────────────
// This Mac (a pool coordinator) + 2 members: a reachable hub, and an unreachable box carrying an away
// reason AND a pending access request. The pool exists and names a main machine (hub-1).
const SELF_ID = 'self-1';
const MEMBERS = [
  S.member('hub-1', {
    displayName: 'Hub One',
    health: 'reachable',
    peerCredential: 'pool',
    // A hub that is still becoming one — a full role block, so the card's ROLE sentence
    // is the hub's own ("Access hub — shows every machine's sessions") and its chip reads "Access hub".
    hub: {
      configured: true, enabled: true, revision: 2, state: 'promoting', historyMode: 'on-demand',
      coordinatorIds: [], capabilities: ['hub-role-v1'],
      observed: { state: 'promoting', ready: false, reason: '', observedAt: NOW },
    },
    // An https origin this device has never dialled, so the shared "Sign in to <member> too"
    // row (with its `/m/` hint) renders on BOTH surfaces.
    url: 'https://hub-one.example:3456',
    urls: ['https://hub-one.example:3456'],
    stats: { sample: S.sample(NOW), checkedAt: NOW },
  }),
  S.member('box-2', {
    displayName: 'Box Two',
    health: 'unreachable',
    peerCredential: 'env',
    awayReason: 'away_path_down',
    lastSeenAt: NOW - 300000,
    stats: { sample: S.sample(NOW - 600000), checkedAt: NOW - 600000 },
  }),
];
const POOL = {
  hasPool: true,
  poolId: 'abcdefghijkl',
  members: [
    { instanceId: SELF_ID, name: 'This Mac', kind: 'pool' },
    { instanceId: 'hub-1', name: 'Hub One', kind: 'pool' },
    { instanceId: 'box-2', name: 'Box Two', kind: 'pool' },
  ],
  problems: [],
  secret: { generation: 1, of: 0, converged: 0, waiting: [] },
};
const SELF_HUB = {
  instanceId: SELF_ID,
  displayName: 'This Mac',
  hub: { enabled: true, state: 'hub' },
  population: {
    configured: true, revision: 4, poolId: 'abcdefghijkl',
    assignment: { poolId: 'abcdefghijkl', authorityId: 'hub-1', revision: 2, coordinatorIds: ['hub-1'] },
  },
  traffic: null, bulk: null,
};
const HISTORIES = {
  'hub-1': [S.sample(NOW - 60000), S.sample(NOW)],
  'box-2': [S.sample(NOW - 600000)],
};
const SELF_STATS = { instanceId: SELF_ID, latest: S.sample(NOW), samples: [S.sample(NOW - 60000), S.sample(NOW)] };
const SELF_SETTINGS = { displayName: 'This Mac', favorite: 0, hidden: 0 };
// The raw `GET /api/hub-bridge/grants` `.pending` rows both pages hold. The ONE pending count
// (public/js/machines-view-model.js `machinesVmPendingCounts`) turns these into `{ 'box-2': 1 }` inside
// `machinesFleetFacts` — neither page carries a count map of its own any more.
const PENDING_ROWS = [{ id: 'ask-1', machineId: 'box-2', callerSessionId: 'beef5678aa', tier: 'read' }];

// ── rendering one surface ───────────────────────────────────────────────────────────────────────
// The phone-origin fact moved to public/js/machine-phone-origin.js, loaded immediately after
// js/machine-access-shared.js on both pages. The desktop surface comes from
// tests/helpers/machines-page-harness.js, whose fixed source list predates the split (that shared
// helper is outside this split's file list), so each desktop realm this file builds runs the new file
// here — the page's own order — and nothing else changes. The phone realm lists it in PHONE_FILES.
const PHONE_ORIGIN_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-phone-origin.js'), 'utf8');
function loadMachinesPage(opts) {
  const client = S.loadMachinesPage(opts);
  vm.runInContext(PHONE_ORIGIN_SOURCE, client.context, { filename: 'machine-phone-origin.js' });
  return client;
}

// `pendingRows` is a parameter so a case can swap the fixture (a PAIR-keyed ask, `a->b`).
function renderDesktop(pendingRows = PENDING_ROWS) {
  const client = loadMachinesPage({ now: () => NOW });
  Object.assign(client.context._machinesPageState, {
    loaded: true, loading: false, error: '',
    machines: MEMBERS, pool: POOL, selfHub: SELF_HUB,
    selfInstanceId: SELF_ID, selfSettings: SELF_SETTINGS, self: SELF_STATS,
    histories: HISTORIES,
    accessPending: pendingRows.map((row) => ({ ...row })),
    hubNetworkSuspect: false,
  });
  client.context.renderMachinesPage();
  const html = String(client.dom.panel.innerHTML);
  const fleet = client.context.machinesFleetStatus(client.context.machinesFleetFacts(client.context._machinesPageState, NOW));
  return { html, fleet };
}

function renderPhone(pendingRows = PENDING_ROWS) {
  const realm = loadPhoneRealm();
  const surface = phoneSurface(realm);
  Object.assign(surface.state, {
    loaded: true, loading: false, error: '',
    machines: MEMBERS.map((machine) => ({ ...machine })), pool: POOL, selfHub: SELF_HUB,
    selfInstanceId: SELF_ID, selfSettings: SELF_SETTINGS, self: SELF_STATS,
    histories: HISTORIES, accessStatus: null,
    accessPending: pendingRows.map((row) => ({ ...row })),
  });
  const html = surface.bodyHtml();
  const fleet = realm.machinesFleetStatus(realm.machinesFleetFacts(surface.state, NOW));
  return { html, fleet };
}

// ── reading the rendered HTML back ──────────────────────────────────────────────────────────────
// Every fact below is emitted by the SHARED builders with a surface-independent hook: the class-name
// tables change the `mpc-*`/`mp-*` token, never the `data-*` attribute or the id.
const CARD_RE = /<article class="[^"]*" data-machine-id="([^"]*)" data-health="[^"]*" data-el="([^"]*)">([\s\S]*?)<\/article>/g;
const SECTION_RE = /<details class="(?:mp|mpc)-section[^"]*" data-section="([^"]*)"[^>]*><summary class="[^"]*(?:mp|mpc)-section-head"[^>]*><span class="[^"]*(?:mp|mpc)-section-title"[^>]*>[^<]*<\/span>(?:<span class="[^"]*(?:mp|mpc)-badge"[^>]*>([^<]*)<\/span>)?/g;
const OVERFLOW_RE = /<details class="(?:mp|mpc)-overflow">([\s\S]*?)<\/details>/;

/** The chip texts a card renders, in order: the role chip and (This Mac only) the self badge. */
function chipsOf(cardHtml) {
  return (cardHtml.match(/<span class="[^"]*(?:mp|mpc)-chip[^"]*"[^>]*>[^<]*<\/span>/g) || [])
    .map((span) => span.replace(/^<span\b[^>]*>/, '').replace(/<\/span>$/, ''));
}

/** The ONE status line. */
function statusOf(cardHtml) {
  const m = /<span class="[^"]*(?:mp|mpc)-status[^"]*"[^>]*>([^<]*)<\/span>/.exec(cardHtml);
  return m ? m[1] : '';
}

/** The section keys in render order, with each section's badge text ('' when none). */
function sectionsOf(cardHtml) {
  const out = [];
  SECTION_RE.lastIndex = 0;
  let m;
  while ((m = SECTION_RE.exec(cardHtml)) !== null) out.push({ key: m[1], badge: m[2] || '' });
  return out;
}

/** The overflow items in render order, as surface-independent ids (hide/show/upgrade/remove). */
function overflowOf(cardHtml) {
  const block = OVERFLOW_RE.exec(cardHtml);
  if (!block) return [];
  const buttons = block[1].match(/<button[^>]*>[\s\S]*?<\/button>/g) || [];
  return buttons.map((button) => {
    if (/(?:machinesPageConfirmRemove\(|data-machine-remove=)/.test(button)) return 'remove';
    if (/(?:machinesPageUpgradeConnection\(|data-machine-join=)/.test(button)) return 'upgrade';
    const label = button.replace(/^<button[^>]*>/, '').replace(/<\/button>$/, '');
    if (/Show in picker/.test(label)) return 'show';
    if (/Hide from picker/.test(label)) return 'hide';
    return 'other:' + label;
  });
}

function cardsOf(html) {
  const out = [];
  let m;
  CARD_RE.lastIndex = 0;
  while ((m = CARD_RE.exec(String(html))) !== null) {
    out.push({ id: m[1], el: m[2], chips: chipsOf(m[3]), status: statusOf(m[3]), sections: sectionsOf(m[3]), overflow: overflowOf(m[3]) });
  }
  return out;
}

const fleetOf = (fleet) => ({ state: fleet.state, sentence: fleet.sentence, action: fleet.action ? fleet.action.label : '' });

/** The parity assertion itself: the phone's list must equal the desktop's, entry for entry. */
function compareSurfaces(desktop, phone) {
  assert.deepStrictEqual(phone.cards, desktop.cards, 'the phone must render the desktop\'s cards, in the same order');
  assert.deepStrictEqual(phone.fleet, desktop.fleet, 'the phone must render the desktop\'s fleet state, sentence and action');
}

const summary = (rendered) => ({ cards: cardsOf(rendered.html), fleet: fleetOf(rendered.fleet) });

test('the phone and the desktop render the same cards, sections, badges, overflow items and fleet bar', () => {
  const desktop = renderDesktop();
  const phone = renderPhone();
  const desktopSummary = summary(desktop);
  const phoneSummary = summary(phone);

  compareSurfaces(desktopSummary, phoneSummary);

  // The comparison is not vacuous: 3 cards (This Mac + 2 members), the sections in order — This
  // Mac has no Agents section (there is nothing to sign in on this machine), every member has all four.
  assert.strictEqual(desktopSummary.cards.length, 3, 'This Mac + 2 members');
  assert.deepStrictEqual(desktopSummary.cards.map((card) => card.id), [SELF_ID, 'hub-1', 'box-2']);
  assert.deepStrictEqual(desktopSummary.cards.map((card) => card.sections.map((section) => section.key)), [
    ['details', 'access', 'role'],
    ['details', 'agents', 'access', 'role'],
    ['details', 'agents', 'access', 'role'],
  ], 'the sections, in order');
  assert.deepStrictEqual(desktopSummary.cards[2].sections, [
    { key: 'details', badge: '' },
    { key: 'agents', badge: '' },
    { key: 'access', badge: '1 waiting' },
    { key: 'role', badge: '' },
  ], 'the pending ask badges and forces open the Access section');
  // The chip is the ROLE sentence's own word — hub-1 IS this pool's assignment
  // primary, so its card reads "Coordinator"; the "still becoming one" part of the story is the
  // status sentence in the card's Data & role section, not a second chip.
  assert.deepStrictEqual(desktopSummary.cards[1].chips, ['Coordinator'], 'the coordinator row carries the role chip');
  assert.deepStrictEqual(desktopSummary.cards[2].overflow, ['hide', 'upgrade', 'remove'], 'a legacy env-token row offers Upgrade connection');

  // The same non-vacuous facts hold on the phone side (it is not comparing two empty lists).
  assert.deepStrictEqual(phoneSummary.cards.map((card) => card.id), desktopSummary.cards.map((card) => card.id));
  assert.strictEqual(phoneSummary.fleet.state, desktopSummary.fleet.state);
  assert.ok(phoneSummary.fleet.sentence.length > 0, 'the fleet bar has a sentence on both surfaces');
});

test('negative control: dropping ONE section on the phone side makes the comparison fail', () => {
  const desktop = summary(renderDesktop());
  const phone = renderPhone();
  // The same render, with the member card's `agents` section renamed — exactly what a phone that had
  // kept its own card markup (no shared section keys) would produce.
  const mutated = String(phone.html).replace('data-section="agents"', 'data-section="agents-phone-only"');
  assert.notStrictEqual(mutated, String(phone.html), 'the fixture mutation must actually land');

  const broken = summary({ html: mutated, fleet: phone.fleet });
  assert.throws(() => compareSurfaces(desktop, broken), (error) => {
    assert.ok(error instanceof assert.AssertionError, 'the comparison must fail as an assertion');
    assert.match(error.message, /cards/, 'the failure names the field that diverged');
    return true;
  });
  // …and the same fixture WITHOUT the mutation still passes, so the control is proving the mutation.
  compareSurfaces(desktop, summary(phone));
});

// ── A PAIR-keyed ask lands on its TARGET's card ───────────────────────────────
// The hub bridge keys a relay ask by the PAIR (`<caller>-><target>`, lib/hub-bridge-access.js
// `relayKey`). ONE such row, and it must reach box-2 — the id after the LAST `->` — on BOTH surfaces:
// the badge through the shared count, the row itself through the shared row filter.
const PAIR_PENDING_ROWS = [{ id: 'ask-pair-1', machineId: 'box-1->box-2', callerSessionId: 'beef5678aa', tier: 'read' }];

/** The inner HTML of ONE card, by its machine id. */
function cardHtmlOf(html, id) {
  CARD_RE.lastIndex = 0;
  let m;
  while ((m = CARD_RE.exec(String(html))) !== null) if (m[1] === id) return m[3];
  return '';
}

test('a pair-keyed ask (`box-1->box-2`) badges and lists on its target box-2, on both surfaces', () => {
  const desktop = renderDesktop(PAIR_PENDING_ROWS);
  const phone = renderPhone(PAIR_PENDING_ROWS);
  compareSurfaces(summary(desktop), summary(phone));

  const box2 = cardsOf(desktop.html).find((card) => card.id === 'box-2');
  assert.deepStrictEqual(box2.sections, [
    { key: 'details', badge: '' },
    { key: 'agents', badge: '' },
    { key: 'access', badge: '1 waiting' },
    { key: 'role', badge: '' },
  ], 'the pair ask badges box-2 (its target) and forces the Access section open');
  assert.match(cardHtmlOf(desktop.html, 'box-2'), /data-pending-id="ask-pair-1"/, 'the ask row is listed on box-2');

  // The phone renders the same facts, from the same shared builders: same sections, same badge.
  // (The phone's own `phoneAccessMount` fills each card's `[data-el="B23"]` node from the DOM after
  // this string is rendered, so the ROW is asserted on the desktop render — the same shared filter —
  // and the badge/count parity is what this spec compares.)
  assert.deepStrictEqual(cardsOf(phone.html).find((card) => card.id === 'box-2').sections, box2.sections);
  assert.match(cardHtmlOf(phone.html, 'box-2'), /<span class="mp-badge">1 waiting<\/span>/);

  // Nothing is attributed to This Mac — the ask is keyed by the TARGET, never the pair's source.
  assert.doesNotMatch(cardHtmlOf(desktop.html, SELF_ID), /data-pending-id="ask-pair-1"/);
});

test('the phone page shows Fleet settings, the Copy code button and the shared sign-in hint', () => {
  const phone = renderPhone();
  const html = String(phone.html);

  // The ONE Fleet settings section, rendered by public/js/fleet-settings-view.js.
  assert.match(html, /<details class="mpc-fleet-settings" data-fleet-settings data-section="fleet:settings"/,
    'the Fleet settings section is rendered on the phone');
  assert.match(html, /<span class="mpc-section-title">Fleet settings<\/span>/);
  // The desktop renders the same section from the same module (it is the last thing on both pages).
  assert.match(String(renderDesktop().html), /<details class="mpc-fleet-settings" data-fleet-settings/);

  // The one-tap Copy code, from the same hook the desktop card's sign-in block uses.
  const realm = loadPhoneRealm();
  const surface = phoneSurface(realm);
  surface.state.signIn['box-2-claude'] = {
    flow: { status: 'running', codeEntry: 'browser', userCode: 'BCDFGHJK', verificationUrl: 'https://example.com/device' },
  };
  const block = surface.signInBlockHtml({ instanceId: 'box-2', agents: { claude: 'signed_out' } });
  assert.match(block, /<button type="button" class="mp-btn" data-sign-in-copy-code>Copy code<\/button>/, 'no Copy code button rendered it');
  assert.match(block, /<code data-sign-in-user-code>BCDFGHJK<\/code>/);

  // The ONE shared sign-in-hint helper — the same `origin + '/m/'` hint the desktop card shows.
  const hub = { instanceId: 'hub-1', displayName: 'Hub One', urls: ['https://hub-one.example:3456'] };
  const hint = surface.signInRowHtml(hub);
  assert.match(hint, /Sign in to Hub One too/);
  assert.match(hint, /<span class="mp-signin-hint">https:\/\/hub-one\.example:3456\/m\/<\/span>/, 'the /m/ hint is on the phone');
  const desktopHtml = String(renderDesktop().html);
  assert.match(desktopHtml, /<span class="mpc-signin-hint">https:\/\/hub-one\.example:3456\/m\/<\/span>/, '…and on the desktop');
});

// Remote access lives on the coordinator card. The coordinator is the population assignment's first
// id (the fixture's is hub-1); the sentence comes from the row's OWN probe facts, and the phone
// plan the page already fetched drives the page strip.

/** Render BOTH surfaces over one member list, with the plan each surface would hold. */
function renderSurfaces(machines, opts) {
  const o = opts || {};
  const client = loadMachinesPage({ now: () => NOW });
  Object.assign(client.context._machinesPageState, {
    loaded: true, loading: false, error: '',
    machines, pool: POOL, selfHub: o.selfHub || SELF_HUB,
    selfInstanceId: SELF_ID, selfSettings: SELF_SETTINGS, self: SELF_STATS,
    histories: HISTORIES, accessPending: [], hubNetworkSuspect: false,
    accessStatus: o.accessStatus || null,
  });
  if (o.plan) client.context._phoneAccessPlan = o.plan;
  client.context.renderMachinesPage();
  const realm = loadPhoneRealm();
  if (o.plan) realm._phoneAccessPlan = o.plan;
  const surface = phoneSurface(realm);
  Object.assign(surface.state, {
    loaded: true, loading: false, error: '',
    machines: machines.map((machine) => ({ ...machine })), pool: POOL, selfHub: o.selfHub || SELF_HUB,
    selfInstanceId: SELF_ID, selfSettings: SELF_SETTINGS, self: SELF_STATS,
    histories: HISTORIES, accessStatus: o.accessStatus || null, accessPending: [],
  });
  return { desktop: String(client.dom.panel.innerHTML), phone: String(surface.bodyHtml()), context: client.context };
}

/** One card's inner HTML, by machine id, on each surface. */
function cardOf(html, id) {
  return cardHtmlOf(html, id);
}

/** The path sentence a card carries — the `reached` row's value. */
function reachOf(html, id) {
  const m = /data-el="(?:A17|B25)" data-reach-path="[^"]*"><dt>Reached<\/dt><dd>([^<]*)<\/dd>/.exec(cardOf(html, id));
  return m ? m[1] : '';
}

const REACH_MEMBERS = [
  S.member('hub-1', { displayName: 'Hub One', health: 'reachable', url: 'http://192.0.2.5:3456', urls: ['http://192.0.2.5:3456'], lastProbePath: { kind: 'local_network', url: 'http://192.0.2.5:3456', checkedAt: NOW } }),
  S.member('box-2', { displayName: 'Box Two', health: 'reachable', url: 'https://192.0.2.6:3466', urls: ['https://192.0.2.6:3466'], lastProbePath: { kind: 'local_network', url: 'https://192.0.2.6:3466', checkedAt: NOW } }),
  S.member('box-3', { displayName: 'Box Three', health: 'reachable', url: 'https://relay.example', lastProbePath: { kind: 'relay', url: 'https://relay.example', checkedAt: NOW } }),
  S.member('box-4', { displayName: 'Box Four', health: 'reachable', transport: 'reach', url: 'http://127.0.0.1:41234', lastProbePath: { kind: 'reach', url: 'http://127.0.0.1:41234', checkedAt: NOW } }),
  S.member('box-5', { displayName: 'Box Five', health: 'unreachable' }),
];

test('each card says how THIS page reaches it, from the row’s own probe facts', () => {
  const rendered = renderSurfaces(REACH_MEMBERS);
  for (const surface of ['desktop', 'phone']) {
    const html = rendered[surface];
    assert.equal(reachOf(html, SELF_ID), 'On your network', surface + ': This Mac is local');
    assert.equal(reachOf(html, 'hub-1'), 'On your network · checked just now', surface + ': a LAN probe over http');
    assert.equal(reachOf(html, 'box-2'), 'On your network — direct, encrypted · checked just now', surface + ': a LAN probe over https');
    assert.equal(reachOf(html, 'box-3'), 'Through the relay · checked just now', surface + ': the relay origin answered');
    assert.equal(reachOf(html, 'box-4'), 'Through Hub One (coordinator) · checked just now', surface + ': a live reach link');
    assert.equal(reachOf(html, 'box-5'), 'Not reachable', surface + ': no probe path and not reachable');
  }
  // The two surfaces agree word for word — the same shared builder, the same class-free text.
  for (const id of [SELF_ID, 'hub-1', 'box-2', 'box-3', 'box-4', 'box-5']) {
    assert.equal(reachOf(rendered.phone, id), reachOf(rendered.desktop, id), id + ' reads the same on both');
  }
});

test('a non-coordinator card says access is not needed and offers no enrollment', () => {
  const rendered = renderSurfaces(REACH_MEMBERS);
  const box = cardOf(rendered.desktop, 'box-3');
  // The ONE internet row owns the sentence — no `Remote access:` line, no state, no link.
  assert.match(box, /<div class="mpc-fact" data-access-row="internet" data-el="B26" data-net-state="not-needed" data-net-scope="remote"><dt>Internet access<\/dt><dd>Not needed — reached through Hub One<\/dd><\/div>/);
  assert.doesNotMatch(box, /Remote access:/, 'the old second line is gone');
  assert.doesNotMatch(box, /Set up internet access/, 'no relay enrollment on a non-coordinator card');
  assert.doesNotMatch(box, /Manage on that machine/, 'and no per-machine enroll link either');
  // The phone says the same sentence (same shared builder).
  assert.match(cardOf(rendered.phone, 'box-3'), /data-access-row="internet"[^>]*data-net-state="not-needed"[^>]*><dt>Internet access<\/dt><dd>Not needed — reached through Hub One<\/dd>/);
  // With NO coordinator assigned, the row is the view's own — no not-needed state, and its link is back.
  const noCoordinator = renderSurfaces(REACH_MEMBERS, { selfHub: { ...SELF_HUB, population: { configured: false, revision: 0, poolId: '', assignment: null } } });
  const unassigned = cardOf(noCoordinator.desktop, 'box-3');
  assert.doesNotMatch(unassigned, /data-net-state="not-needed"/, 'no coordinator → the view owns the row');
  assert.match(unassigned, /Manage on that machine/, 'and the row keeps its own manage link');
});

test('the coordinator card lists its public paths with their state, and Settings when none works', () => {
  const hub = S.member('hub-1', {
    displayName: 'Hub One',
    health: 'reachable',
    url: 'https://hub-one.example:3456',
    urls: ['https://hub-one.example:3456'],
    access: {
      checkedAt: NOW,
      methods: [
        { pluginId: 'relay', availability: 'available', enabled: true, enrolled: true, connector: 'connected', origin: 'https://relay.example' },
        { pluginId: 'dev-tunnel', availability: 'available', enabled: false, reason: 'disabled_by_user' },
      ],
    },
  });
  const rendered = renderSurfaces([hub]);
  const card = cardOf(rendered.desktop, 'hub-1');
  // The coordinator's card carries the SAME one row, printing the chosen method's own state
  // and the view's ONE link — the separate `<span class="mpc-remote-path">` list is gone.
  assert.match(card, /data-access-row="internet" data-el="B26" data-net-state="connected" data-net-scope="remote"><dt>Internet access<\/dt><dd>Relay: Enabled · connected · https:\/\/relay.example · last reported just now <a href="https:\/\/hub-one\.example:3456\/#setup&amp;tab=access">Manage on that machine<\/a><\/dd>/);
  assert.doesNotMatch(card, /mpc-remote-path/, 'the paths list is not rendered');
  // The phone renders the same words with its own class tokens.
  const phoneCard = cardOf(rendered.phone, 'hub-1');
  assert.match(phoneCard, /data-access-row="internet" data-el="B26" data-net-state="connected" data-net-scope="remote"><dt>Internet access<\/dt><dd>Relay: Enabled · connected · https:\/\/relay.example · last reported just now <a href="https:\/\/hub-one\.example:3456\/#setup&amp;tab=access">Manage on that machine<\/a><\/dd>/);
  assert.doesNotMatch(phoneCard, /mp-remote-path/, 'the phone drops the paths list too');

  // Nothing works: the row says Off, and the ONE link is still the view's own manage link.
  const dead = S.member('hub-1', {
    displayName: 'Hub One', health: 'reachable', url: 'https://hub-one.example:3456',
    access: { checkedAt: NOW, methods: [{ pluginId: 'relay', availability: 'available', enabled: false, reason: 'disabled_by_user' }] },
  });
  const none = cardOf(renderSurfaces([dead]).desktop, 'hub-1');
  assert.match(none, /data-access-row="internet"[^>]*data-net-state="off"/);
  assert.match(none, /<dd>Relay: Off · last reported just now <a href="https:\/\/hub-one\.example:3456\/#setup&amp;tab=access">Manage on that machine<\/a><\/dd>/);
  assert.doesNotMatch(none, /Set up remote access/, 'the old setup prompt is gone');
});

test('the page strip names the coordinator’s public path, or prompts when it has none', () => {
  const anchorPlan = {
    ok: true, anchorReason: 'coordinator',
    anchor: { instanceId: 'hub-1', name: 'Hub One', publicUrls: ['https://hub-one.example:3456'], ready: true, anchorReason: 'coordinator' },
  };
  const withAnchor = renderSurfaces(REACH_MEMBERS, { plan: anchorPlan });
  assert.match(withAnchor.desktop, /<div class="mpc-strip" data-phone-anchor="coordinator">Phones connect to Hub One at <code>https:\/\/hub-one\.example:3456<\/code><\/div>/);
  assert.match(withAnchor.phone, /<div class="mp-strip" data-phone-anchor="coordinator">Phones connect to Hub One at <code>https:\/\/hub-one\.example:3456<\/code><\/div>/, 'the same builder, the phone’s own class token');

  // `coordinator_not_public`: the coordinator has no public path yet.
  const notPublic = renderSurfaces(REACH_MEMBERS, {
    plan: { ok: true, anchorReason: 'coordinator_not_public', anchor: { instanceId: 'box-2', name: 'Box Two', publicUrls: ['https://box-two.example'], ready: true } },
  });
  assert.match(notPublic.desktop, /data-phone-anchor="coordinator_not_public">Phones can’t reach Hub One yet — <a href="#setup&amp;tab=access">set up remote access on it<\/a>/);

  // Another machine's anchor (`first_public` / `override`) is NOT the coordinator: nothing to say.
  const other = renderSurfaces(REACH_MEMBERS, {
    plan: { ok: true, anchorReason: 'first_public', anchor: { instanceId: 'box-2', name: 'Box Two', publicUrls: ['https://box-two.example'], ready: true } },
  });
  assert.doesNotMatch(other.desktop, /data-phone-anchor=/, 'an anchor that is not the coordinator renders no strip');
  // No plan at all (the page has not read one yet) — and no coordinator: no strip either.
  assert.doesNotMatch(renderSurfaces(REACH_MEMBERS).desktop, /data-phone-anchor=/);
  const noCoordinator = renderSurfaces(REACH_MEMBERS, {
    selfHub: { ...SELF_HUB, population: { configured: false, revision: 0, poolId: '', assignment: null } },
    plan: anchorPlan,
  });
  assert.doesNotMatch(noCoordinator.desktop, /data-phone-anchor=/, 'no coordinator → no strip');
});

// ── The phone row on the coordinator card ────────
// The card's `<dt>` already reads "Phone URL", so the shared line's own prefix is stripped and the
// value reads on its own — "phone.example → Hub One", "Moving to Hub One…", "Is not on the
// coordinator: <plain words>", "Follow check not running (last checked 4m ago)". The phone row rides
// the `phone` fact after `key`, and only on the coordinator's card.
//
// The verdict travels as a per-machine FLEET FACT. On a hub that is NOT the coordinator the
// fact comes from the coordinator's own ROW (`row.hub.phoneOrigin` — the coordinator published it in
// its manifest's hub block), never from this machine's `selfHub.phoneOrigin`, which on a
// non-coordinator is `not_coordinator`. The LOCAL `selfHub.phoneOrigin` is what the coordinator's own
// card reads (the next test), and both go through the ONE `renderPhoneOriginLine`.
const hubWithOrigin = (phoneOrigin) => S.member('hub-1', {
  displayName: 'Hub One', health: 'reachable', peerCredential: 'pool',
  hub: { enabled: true, state: 'hub', phoneOrigin },
});

test('the coordinator card’s Phone URL row is the shared line with its prefix stripped', () => {
  const withOrigin = (phoneOrigin) => renderSurfaces([hubWithOrigin(phoneOrigin)]);
  const rowOf = (html) => {
    const m = /<div class="(?:mp|mpc)-fact" data-access-row="phone"><dt>Phone URL<\/dt><dd>([^<]*)<\/dd>/.exec(cardOf(html, 'hub-1'));
    return m ? m[1] : '';
  };

  const held = withOrigin({ state: 'held', hostname: 'phone.example' });
  assert.equal(rowOf(held.desktop), 'phone.example → Hub One', 'held: the host then the coordinator’s name, no prefix');
  assert.equal(rowOf(held.phone), 'phone.example → Hub One', 'the same value on the phone');
  assert.match(cardOf(held.desktop, 'hub-1'), /<div class="mpc-fact" data-access-row="phone"><dt>Phone URL<\/dt><dd>phone\.example → Hub One<\/dd><\/div>/);
  assert.match(cardOf(held.phone, 'hub-1'), /<div class="mp-fact" data-access-row="phone"><dt>Phone URL<\/dt><dd>phone\.example → Hub One<\/dd><\/div>/);

  assert.equal(rowOf(withOrigin({ state: 'claiming' }).desktop), 'Moving to Hub One…', 'claiming: the first letter is upper-cased');
  assert.equal(rowOf(withOrigin({ state: 'blocked', reason: 'relay_not_enrolled' }).desktop),
    'Is not on the coordinator: not enrolled in the relay', 'blocked: the reason in plain words');

  // The coordinator's card with NO fact says the follow check is not running…
  assert.equal(rowOf(renderSurfaces([hubWithOrigin(null)]).desktop), 'Follow check not running', 'a missing fact on the coordinator card is news');
  assert.doesNotMatch(cardOf(renderSurfaces([S.member('box-2', { displayName: 'Box Two' })]).desktop, 'box-2'), /data-access-row="phone"/,
    'a non-coordinator card carries no phone row');
  // …and this machine's OWN verdict (`not_coordinator`) still renders nothing on its own card.
  assert.doesNotMatch(cardOf(held.desktop, SELF_ID), /data-access-row="phone"/,
    'this machine is not the coordinator — its own card carries no phone row');
});

// ── The away-hub banner on BOTH surfaces ────────────────────────────
test('an away hub reads the same sentence on both surfaces and links the same origin', () => {
  const coord = S.member('hub-2', { displayName: 'Hub Two', health: 'unreachable', lastSeenAt: NOW - 300000 });
  const awayHub = {
    ...SELF_HUB,
    uplink: { state: 'dialing', coordinatorId: 'hub-2', coordinatorName: 'Hub Two', linked: true, openUrl: 'https://hub-two.example:3456' },
  };
  const rendered = renderSurfaces([coord], { selfHub: awayHub });
  for (const surface of ['desktop', 'phone']) {
    const html = rendered[surface];
    assert.match(html, /data-fleet-state="FS-9"/, surface + ': the away banner is the fleet bar');
    assert.match(html, /You&#39;re away from your machines — open them through Hub Two/, surface + ': the sentence names the coordinator');
    // ONE link class token on both surfaces (the phone's own sheet styles it — public/m/app.css).
    assert.match(html, /<a class="mpc-fleet-link" href="https:\/\/hub-two\.example:3456" target="_blank" rel="noopener">https:\/\/hub-two\.example:3456<\/a>/,
      surface + ': the coordinator’s public origin is linked');
  }
  // The phone legitimately differs in its fleet-bar class tokens; the sentence and the link do not.
  assert.match(rendered.phone, /class="mp-fleet-bar" data-fleet-state="FS-9"/);
  assert.match(rendered.desktop, /class="mpc-fleet-bar" data-fleet-state="FS-9"/);

  // A member that answers on the local network is the "not away" case: the banner is gone.
  const near = S.member('box-2', {
    displayName: 'Box Two', health: 'reachable',
    lastProbePath: { kind: 'local_network', url: 'http://192.0.2.6:3456', checkedAt: NOW },
  });
  const home = renderSurfaces([coord, near], { selfHub: awayHub });
  for (const surface of ['desktop', 'phone']) {
    assert.doesNotMatch(home[surface], /data-fleet-state="FS-9"/, surface + ': a local member cancels the banner');
    assert.match(home[surface], /data-fleet-state="FS-5"/, surface + ': and the unreachable row keeps its own state');
  }
});

// ── Vocabulary golden ─────────────────────────────────────────────────────────────────────
// Lives in this file (a block, so its realm helpers stay private) to keep the tests tier under its
// test-file-count ceiling; it checks BOTH surfaces, like everything above.
{

// The VOCABULARY GOLDEN (block below).
//
// Every machine card shows ONE ROLE sentence and ONE STATUS sentence, from the CLOSED table. This
// file renders every row of both tables through the REAL builders — the presenter's Data & role
// section (`machineHubCardHtml`) and the card view model + card HTML builder both surfaces render
// from — and fails if the card FACE carries a word the owner cannot act on: `Unconfigured`,
// `Degraded`, `Desired:` or a bare `rev N`. The revision and the raw reason code stay readable in
// Details.
//
// The modules run in ONE vm classic-script realm, exactly as public/index.html loads them (the
// presenter words a server code through the view model's ONE plain map, which is a global there), so
// every case drives the shipped code and asserts what it produced. Phone and desktop are the SAME
// builders with the two class/action maps.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
// public/index.html's own order for the four modules a Machines card renders from.
const REALM_FILES = [
  'public/js/machine-pool-hub-bridge.js',
  'public/js/machine-pool-shared.js',
  'public/js/machines-view-model.js',
  // The view model's switch half, then its card builders; the presenter's switch words
  // right after the presenter — the desktop page's own run.
  'public/js/machines-switch-view.js',
  'public/js/machines-card-html.js',
  'public/js/machine-hub-presenter.js',
  'public/js/machine-hub-switch-words.js',
];
function loadRealm() {
  const context = vm.createContext({
    console, Promise, Number, Math, Object, Array, String, Boolean, JSON, Date, RegExp, URL,
    isFinite: Number.isFinite, setTimeout, clearTimeout,
  });
  for (const rel of REALM_FILES) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), context, { filename: rel });
  }
  return context;
}
const R = loadRealm();
const P = R.MACHINE_HUB_PRESENTER;
const esc = R.machinesVmEscape();

const NOW = 1750000000000;
const HUB_ID = 'hub-1';
const BOX_ID = 'box-a';

// The words that may never reach the card face.
const FORBIDDEN_FACE = [
  { re: /Unconfigured/, word: 'Unconfigured' },
  { re: /Degraded/, word: 'Degraded' },
  { re: /Desired:/, word: 'Desired:' },
  { re: /\brev \d+\b/, word: 'rev N' },
];

// ── fixtures: ONE canonical row shape, exactly what /api/machines publishes ──────────────────────
function hubBlock(overrides) {
  return Object.assign({
    configured: true,
    enabled: true,
    revision: 3,
    state: 'ready',
    historyMode: 'on-demand',
    coordinatorIds: [HUB_ID],
    capabilities: ['hub-role-v1'],
    checkedAt: NOW,
    observed: { state: 'ready', ready: true, reason: '', observedAt: NOW },
  }, overrides || {});
}

function row(id, extra) {
  return Object.assign({ instanceId: id, displayName: id, health: 'reachable' }, extra || {});
}

/** The page's own facts: the self hub block carries the population assignment (the coordinator). */
function facts(overrides) {
  return Object.assign({
    now: NOW,
    pool: { hasPool: true, problems: [], members: [], secret: { generation: 1, of: 0, converged: 0, waiting: [] } },
    rows: [],
    selfHub: {
      instanceId: HUB_ID,
      displayName: 'box-c',
      hub: hubBlock(),
      population: {
        configured: true,
        revision: 4,
        poolId: 'abcdefghijkl',
        assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority', revision: 2, coordinatorIds: [HUB_ID] },
      },
      traffic: null, bulk: null,
    },
    self: { instanceId: HUB_ID, settings: { displayName: 'box-c' } },
    pending: {},
  }, overrides || {});
}

/** The same facts, naming a BACKUP as well (the role table's second row). */
function backupFacts(overrides) {
  const base = facts();
  base.selfHub.population.assignment.coordinatorIds = [HUB_ID, BOX_ID];
  base.pool.members = [{ instanceId: HUB_ID, name: 'box-c' }, { instanceId: BOX_ID, name: 'Box A' }];
  return Object.assign(base, overrides || {});
}

/** The same facts with NO coordinator assigned anywhere ("…reached through this hub"). */
function unassignedFacts(overrides) {
  const base = facts();
  base.selfHub.hub = hubBlock({ enabled: false, state: 'box', coordinatorIds: [] });
  base.selfHub.population = { configured: false, revision: 0, poolId: 'abcdefghijkl', assignment: null };
  return Object.assign(base, overrides || {});
}

// ── the two renderers: the card's own HTML, and the presenter's Data & role section ──────────────
/** ONE card through the SHIPPED builder, for one surface. `sections` stays empty: the face only. */
function cardFaceHtml(card, surface) {
  const phone = surface === 'phone';
  return R.machinesCardShellHtml({
    card,
    machineId: card.id,
    health: card.health,
    name: card.name,
    ariaLabel: 'Machine name',
    self: card.self === true,
    favorite: false,
    history: null,
    store: {},
    classes: phone ? R.MACHINES_CARD_CLASSES_PHONE : R.MACHINES_CARD_CLASSES,
    acts: phone ? R.MACHINES_CARD_ACTS.phone : R.MACHINES_CARD_ACTS.desktop,
  }, {});
}

const DETAILS_RE = /<details class="machine-hub-details">[\s\S]*?<\/details>/;

/** The presenter's Data & role section, EXCLUDING its own Details rows. */
function roleSectionFaceHtml(hubView, opts) {
  return P.cardHtml(hubView, opts).replace(DETAILS_RE, '');
}

/** The presenter's Details rows alone — where the revision and the raw proof stay readable. */
function roleSectionDetailsHtml(hubView, opts) {
  const match = DETAILS_RE.exec(P.cardHtml(hubView, opts));
  return match ? match[0] : '';
}

/** Every visible string of ONE card, both surfaces, plus the presenter's own section. */
function faceHtmlFor(card, hubBlockRaw) {
  const hub = P.normalize(hubBlockRaw, { now: NOW });
  const opts = { instanceId: card.id, name: card.name, now: NOW };
  return [cardFaceHtml(card, 'desktop'), cardFaceHtml(card, 'phone'), roleSectionFaceHtml(hub, opts)].join('\n');
}

/** A sentence is "rendered" whether the surface escaped it (an apostrophe) or not. */
function rendersText(html, text) {
  return html.indexOf(text) !== -1 || html.indexOf(esc(text)) !== -1;
}

function assertNoForbiddenFaceWords(html, label) {
  for (const { re, word } of FORBIDDEN_FACE) {
    assert.equal(re.test(html), false, `${label}: "${word}" reached the card face:\n${html}`);
  }
}

// ── ROLE table ─────────────────────────────────────────────────────────────────────────────
// | machine | role sentence |
const ROLE_CASES = [
  {
    name: 'the assignment coordinator',
    role: 'Coordinator — phones and away machines connect here',
    chip: 'Coordinator',
    card: (view) => view.cards[0], // This Mac is coordinatorIds[0]
    facts: () => facts({ rows: [row(BOX_ID, { hub: hubBlock({ coordinatorIds: [] }) })] }),
  },
  {
    name: 'the assignment backup',
    role: 'Backup — keeps a copy, ready to take over',
    chip: 'Backup',
    card: (view) => view.cards[1], // box-a is coordinatorIds[1]
    facts: () => backupFacts({ rows: [row(BOX_ID, { hub: hubBlock({ coordinatorIds: [] }) })] }),
  },
  {
    name: 'hub enabled, not coordinator/backup',
    role: 'Access hub — shows every machine\'s sessions',
    chip: 'Access hub',
    card: (view) => view.cards[1],
    facts: () => facts({ rows: [row(BOX_ID, { hub: hubBlock({ coordinatorIds: [] }) })] }),
  },
  {
    name: 'not a hub, configured',
    role: 'Box — runs sessions; reached through box-c',
    chip: 'Box',
    card: (view) => view.cards[1],
    facts: () => facts({ rows: [row(BOX_ID, { hub: hubBlock({ enabled: false, state: 'box', coordinatorIds: [] }) })] }),
  },
  {
    name: 'not a hub, unconfigured at revision 0',
    role: 'Box — runs sessions; reached through box-c',
    chip: 'Box',
    card: (view) => view.cards[1],
    facts: () => facts({ rows: [row(BOX_ID, { hub: hubBlock({ configured: false, enabled: false, revision: 0, state: 'unconfigured', coordinatorIds: [] }) })] }),
  },
  {
    // PROBED, and it published a manifest (its build block rides the row) — it simply carries no
    // hub-role block. That is "an older version", and it stays worded that way.
    name: 'no hub block published',
    role: 'Box (older version — update to change its role)',
    chip: 'Box',
    card: (view) => view.cards[1],
    facts: () => facts({ rows: [row(BOX_ID, { build: { sha: 'abc1234' } })] }),
  },
  {
    // NEVER READ: no manifest block, no hostname, no host sample, no hub block — a registry
    // placeholder (a seeded peer, or a reach-link row). It is not an older build of anything.
    name: 'never probed at all',
    role: 'Box — not read yet',
    chip: 'Box',
    card: (view) => view.cards[1],
    facts: () => facts({ rows: [row(BOX_ID)] }),
  },
  {
    name: 'older capability',
    role: 'Box (older version — update to change its role)',
    chip: 'Box',
    card: (view) => view.cards[1],
    facts: () => facts({ rows: [row(BOX_ID, { hub: hubBlock({ capabilities: [] }) })] }),
  },
  {
    name: 'a malformed block',
    role: 'Box (older version — update to change its role)',
    chip: 'Box',
    card: (view) => view.cards[1],
    facts: () => facts({ rows: [row(BOX_ID, { hub: hubBlock({ enabled: 'yes' }) })] }),
  },
];

test('every ROLE row renders its sentence, on the card and on the chip, on both surfaces', () => {
  for (const roleCase of ROLE_CASES) {
    const view = R.machinesViewModel(roleCase.facts());
    const card = roleCase.card(view);
    assert.equal(card.role, roleCase.role, roleCase.name + ': the card carries the role sentence');
    assert.equal(card.chip && card.chip.text, roleCase.chip, roleCase.name + ': the chip is the sentence\'s own word');
    for (const surface of ['desktop', 'phone']) {
      const html = cardFaceHtml(card, surface);
      assert.ok(rendersText(html, roleCase.role), roleCase.name + ' (' + surface + '): the role sentence is rendered');
    }
  }
});

test('a box with no hub role and no coordinator says "Box — runs sessions; reached through this hub"', () => {
  const view = R.machinesViewModel(unassignedFacts({ rows: [row(BOX_ID, { hub: hubBlock({ enabled: false, state: 'box', coordinatorIds: [] }) })] }));
  const box = view.cards[1];
  assert.equal(box.role, 'Box — runs sessions; reached through this hub');
  assert.equal(box.chip.text, 'Box');
  for (const surface of ['desktop', 'phone']) {
    assert.ok(cardFaceHtml(box, surface).indexOf('Box — runs sessions; reached through this hub') !== -1, surface);
  }
});

// ── STATUS table ───────────────────────────────────────────────────────────────────────────
// | state | status sentence |
const STATUS_CASES = [
  { name: 'observed ready and fresh', status: 'Ready', block: () => hubBlock() },
  {
    name: 'degraded + data_catching_up',
    status: 'Catching up on shared history',
    block: () => hubBlock({ observed: { state: 'degraded', ready: false, reason: 'data_catching_up', observedAt: NOW } }),
  },
  {
    name: 'degraded + native_catching_up',
    status: 'Catching up on shared history',
    block: () => hubBlock({ observed: { state: 'degraded', ready: false, reason: 'native_catching_up', observedAt: NOW } }),
  },
  {
    name: 'degraded + setup_required',
    status: 'No coordinator chosen yet — pick one with "Make coordinator"',
    block: () => hubBlock({ observed: { state: 'degraded', ready: false, reason: 'setup_required', observedAt: NOW } }),
  },
  {
    name: 'degraded + coordinator_unreachable',
    status: "Can't reach the coordinator right now",
    block: () => hubBlock({ observed: { state: 'degraded', ready: false, reason: 'coordinator_unreachable', observedAt: NOW } }),
  },
  {
    name: 'degraded + catalog_pending',
    status: 'Still getting the session list',
    block: () => hubBlock({ observed: { state: 'degraded', ready: false, reason: 'catalog_pending', observedAt: NOW } }),
  },
  {
    name: 'degraded + data_setup_required',
    status: 'Shared history copies are not set up yet',
    block: () => hubBlock({ observed: { state: 'degraded', ready: false, reason: 'data_setup_required', observedAt: NOW } }),
  },
  {
    name: 'promoting',
    status: 'Becoming an access hub…',
    block: () => hubBlock({ state: 'promoting', observed: { state: 'promoting', ready: false, reason: '', observedAt: NOW } }),
  },
  {
    name: 'draining',
    status: 'Stopping being an access hub…',
    block: () => hubBlock({ state: 'draining', observed: { state: 'draining', ready: false, reason: '', observedAt: NOW } }),
  },
  {
    name: 'failed',
    status: 'Role change failed',
    block: () => hubBlock({ state: 'failed', observed: { state: 'failed', ready: false, reason: 'coordinator_unreachable', observedAt: NOW } }),
  },
  {
    name: 'ready but stale',
    status: 'Not heard from in 4m',
    block: () => hubBlock({ observed: { state: 'ready', ready: true, reason: '', observedAt: NOW - 4 * 60000 } }),
  },
  { name: 'no observed proof yet', status: 'Not heard from yet', block: () => hubBlock({ observed: undefined }) },
  { name: 'a malformed block', status: "Can't read this machine's role", block: () => hubBlock({ enabled: 'yes' }) },
];

test('every STATUS row renders its sentence on the card, on both surfaces', () => {
  for (const statusCase of STATUS_CASES) {
    const block = statusCase.block();
    const view = R.machinesViewModel(facts({ rows: [row(BOX_ID, { hub: block })] }));
    const card = view.cards[1];
    const hub = P.normalize(block, { now: NOW });
    assert.equal(P.readiness(hub, { now: NOW }).label, statusCase.status, statusCase.name + ': the presenter\'s status sentence');
    for (const surface of ['desktop', 'phone']) {
      const html = roleSectionFaceHtml(hub, { instanceId: card.id, name: card.name, now: NOW }) + cardFaceHtml(card, surface);
      assert.ok(rendersText(html, statusCase.status), statusCase.name + ' (' + surface + '): the status sentence is rendered');
    }
    assertNoForbiddenFaceWords(faceHtmlFor(card, block), statusCase.name);
    // The status sentence itself is plain words — never a raw reason code.
    assert.equal(/\b[a-z]+(_[a-z0-9]+)+\b/.test(statusCase.status), false, statusCase.name + ': the sentence is plain words');
  }
});

// ── The card FACE never carries an internal word, for ANY state ───────────────────────────
test('no card face carries Unconfigured / Degraded / Desired: / a bare rev N, on either surface', () => {
  const blocks = STATUS_CASES.map((statusCase) => statusCase.block())
    .concat(ROLE_CASES.map((roleCase) => roleCase.facts().rows[0].hub));
  for (const block of blocks) {
    const view = R.machinesViewModel(facts({ rows: [row(BOX_ID, { hub: block })] }));
    for (const card of view.cards) {
      assertNoForbiddenFaceWords(faceHtmlFor(card, block), 'card ' + card.id);
    }
    // The fleet bar's own sentence, explain line and action label are part of the face too.
    const fleet = view.fleet;
    assertNoForbiddenFaceWords([fleet.sentence, fleet.explain, fleet.action ? fleet.action.label : ''].join(' '), 'fleet bar');
  }
  // Non-vacuous: the very patterns really do catch the vocabulary that left the face.
  const oldFace = 'Unconfigured (older version) · Degraded · Desired: hub — readiness unconfirmed · rev 3';
  for (const { re, word } of FORBIDDEN_FACE) {
    assert.equal(re.test(oldFace), true, 'the "' + word + '" pattern matches the old vocabulary');
  }
});

// ── The owner's two screenshot states ─────────────────────────────────────────────────────
test('the owner\'s screenshot states render both sentences', () => {
  const catchingUp = hubBlock({ observed: { state: 'degraded', ready: false, reason: 'data_catching_up', observedAt: NOW } });
  const hubViewFacts = facts({ rows: [row(BOX_ID, { hub: catchingUp })] });
  const hubCard = R.machinesViewModel(hubViewFacts).cards[1];
  const hubFace = faceHtmlFor(hubCard, catchingUp);
  assert.ok(rendersText(hubFace, 'Access hub — shows every machine\'s sessions'), 'the hub card names its role');
  assert.ok(rendersText(hubFace, 'Catching up on shared history'), 'and its status');

  const boxBlock = hubBlock({ enabled: false, state: 'box', coordinatorIds: [] });
  const boxView = R.machinesViewModel(unassignedFacts({ rows: [row(BOX_ID, { hub: boxBlock })] }));
  assert.ok(faceHtmlFor(boxView.cards[1], boxBlock)
    .indexOf('Box — runs sessions; reached through this hub') !== -1, 'the owner\'s box card');
});

// ── The revision and the raw reason code stay readable in Details ─────────────────────────
test('the revision and the raw reason code stay readable in Details', () => {
  const block = hubBlock({ revision: 7, observed: { state: 'degraded', ready: false, reason: 'data_catching_up', observedAt: NOW } });
  const hub = P.normalize(block, { now: NOW });
  const opts = { instanceId: BOX_ID, name: BOX_ID, now: NOW };
  const html = P.cardHtml(hub, opts);

  // The raw code rides the attribute (other code reads it), and the Details rows keep the revision.
  assert.match(html, /data-hub-reason="data_catching_up"/);
  assert.match(roleSectionDetailsHtml(hub, opts), /<dt>Revision<\/dt><dd>7<\/dd>/);
  assert.ok(P.facts(hub, opts).some((detail) => detail.label === 'Revision' && detail.value === '7'), 'the Details rows keep Revision');
  // …and the face itself carries neither.
  assertNoForbiddenFaceWords(roleSectionFaceHtml(hub, opts), 'details excluded');
});

// ── the fleet banner ──────────────────────────────────────────────────────────────────────
test('the fleet banner names the coordinator, or says no coordinator is chosen yet', () => {
  const catchingUp = R.machinesFleetStatus(facts({
    rows: [row(BOX_ID)],
    selfHub: Object.assign(facts().selfHub, {
      hub: hubBlock({ observed: { state: 'degraded', ready: false, reason: 'data_catching_up', observedAt: NOW } }),
    }),
  }));
  assert.equal(catchingUp.sentence, 'Catching up on shared history from box-c');
  // ONE line — the catch-up sentence already ends in the reason's own words, so the banner
  // carries no second `explain` repeating them.
  assert.equal(catchingUp.explain, undefined);

  const noCoordinator = R.machinesFleetStatus(unassignedFacts({ rows: [row(BOX_ID)] }));
  assert.equal(noCoordinator.sentence, 'No coordinator chosen yet');
  assertNoForbiddenFaceWords([catchingUp.sentence, catchingUp.explain, noCoordinator.sentence, noCoordinator.explain].join(' '), 'banner');
});

// ── the map is the ONE vocabulary ────────────────────────────────────────────────────────────────
test('the plain map words the four hub reasons exactly once', () => {
  assert.equal(R.machinesErrorText('setup_required'), 'No coordinator chosen yet — pick one with "Make coordinator"');
  assert.equal(R.machinesErrorText('data_catching_up'), 'Catching up on shared history');
  assert.equal(R.machinesErrorText('native_catching_up'), 'Catching up on shared history');
  assert.equal(R.machinesErrorText('coordinator_unreachable'), "Can't reach the coordinator right now");
  assert.equal(R.machinesErrorText('data_setup_required'), 'Shared history copies are not set up yet');
});
}

// ── This Mac's own open asks, on BOTH surfaces
// The door records an ask against the machine that RUNS it, so this machine's own card is where the
// owner answers it: both surfaces mount the ask there (desktop `machinesSelfCardHtml`, phone
// `selfCardHtml`), and neither gains a trust select for it (policy is per OTHER machine).
test('a browser ask for THIS machine mounts on its own card, on both surfaces', () => {
  const selfAsk = {
    id: 'ask-self', machineId: SELF_ID, callerSessionId: 'wp5-lead', kind: 'browser', tier: 'browser',
    op: 'new_page', origin: 'https://wikipedia.org', summary: 'https://wikipedia.org',
  };
  const memberAsk = { id: 'ask-member', machineId: 'box-2', callerSessionId: 'beef5678aa', tier: 'read' };
  const selfCardOf = (html) => {
    const m = new RegExp('<article class="[^"]*" data-machine-id="' + SELF_ID + '"[\\s\\S]*?</article>').exec(html);
    assert.ok(m, 'the self card rendered');
    return m[0];
  };
  const desktop = selfCardOf(renderDesktop([selfAsk, memberAsk]).html);
  const phone = selfCardOf(renderPhone([selfAsk, memberAsk]).html);
  for (const [surface, card] of [['desktop', desktop], ['phone', phone]]) {
    // The asks lead the card in their own region — directly under the header and
    // above Details, so the owner answers without opening anything.
    assert.match(card, /data-machine-asks-region="1"/, surface + ': the self card lists its own asks');
    assert.match(card, new RegExp('data-machine-asks-region="1"[^>]*data-machine-id="' + SELF_ID + '"'), surface + ': the region names the machine');
    assert.ok(card.indexOf('data-machine-asks-region="1"') < card.indexOf('data-section="details"'),
      surface + ': the asks region sits above Details');
    assert.match(card, /data-browser-ask="1"/, surface + ': the browser ask renders the browser card');
    assert.match(card, /https:\/\/wikipedia\.org/, surface + ': with the origin the refusal named');
    assert.match(card, /data-hub-bridge="browser-allow" data-pending-id="ask-self"/, surface + ': and its own Allow');
    assert.doesNotMatch(card, /data-pending-id="ask-member"/, surface + ': a member\'s ask is not this card\'s');
    assert.doesNotMatch(card, /(?:mp|mpc)-trust-select/, surface + ': still no trust select on the self card');
  }
});

// ── The Join and Add dialogs say the same thing on both pages. ONE builder
// renders each dialog
// (public/js/machine-access-shared.js `machinesJoinDialogHtml` / `machinesAddFormHtml` +
// `machinesAddDialogHtml`), and each page names it through its own wrapper: the desktop through
// public/js/app/machines-page.js's openers, the phone through the two wrappers public/m/machines.js
// calls (`machinePhoneShowCodeDialogHtml` / `machinesPhoneAddDialogHtml`). The ids, the class maps and
// the desktop's own footer Close may differ — never a sentence, a label, a placeholder or a hint.
const JOIN_POOL_SHEET_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-join-pool.js'), 'utf8');
const sheetEsc = (value) => String(value == null ? '' : value);

/** The desktop realm with the flow script in it, exactly as public/index.html loads it. */
function desktopRealm() {
  const client = S.loadMachinesPage({ now: () => NOW });
  vm.runInContext(JOIN_POOL_SHEET_SOURCE, client.context, { filename: 'js/machine-join-pool.js' });
  return client;
}

/** The desktop's mounted sheet bytes, through the page's OWN opener (the flow script in its realm). */
async function desktopSheet(which) {
  const client = desktopRealm();
  if (which === 'join') await client.context.openJoinPoolDialog();
  else client.context.openAddMachineDialog();
  return String(client.context._machinesPageDialog.overlay.innerHTML);
}

/** The phone's sheet bytes, from the SAME wrappers public/m/machines.js calls. */
const phoneSheet = (which) => String(which === 'join'
  ? loadPhoneRealm().machinePhoneShowCodeDialogHtml(sheetEsc)
  : loadPhoneRealm().machinesPhoneAddDialogHtml(sheetEsc));

const grab = (html, re) => { const m = re.exec(html); return m ? m[1] : null; };

/** The Join dialog's design-visible lines, in reading order (null when one is missing). */
const joinSheetStrings = (html) => [
  grab(html, /<h[23] id="[^"]+-code-title">([^<]*)<\/h[23]>/),
  grab(html, /<p[^>]*>(On a machine already in your pool[^<]*)<\/p>/),
  grab(html, /<summary>(Advanced: connection string)<\/summary>/),
  grab(html, /<button[^>]*id="[^"]+-code-leave"[^>]*>(Leave pool…)<\/button>/),
];

/** The Add dialog's design-visible lines, in reading order. */
const addSheetStrings = (html) => [
  grab(html, /<h[23] id="[^"]+-add-title">([^<]*)<\/h[23]>/),
  grab(html, /<p[^>]*>(On the other machine[^<]*)<\/p>/),
  grab(html, /<label[^>]*for="[^"]+-join-code">([^<]*)<\/label>/),
  grab(html, /id="[^"]+-join-code"[^>]*placeholder="([^"]*)"/),
  grab(html, /<label[^>]*for="[^"]+-join-url">([^<]*)<\/label>/),
  grab(html, /id="[^"]+-join-url"[^>]*placeholder="([^"]*)"/),
  grab(html, /<p id="[^"]+-join-hint"[^>]*>([^<]*)<\/p>/),
  grab(html, /<button[^>]*id="[^"]+-add-cloud"[^>]*>(Add a cloud machine over SSH)<\/button>/),
  grab(html, /<summary>(Advanced: connection string, or code and address)<\/summary>/),
  grab(html, /<label[^>]*for="[^"]+-pair-input">([^<]*)<\/label>/),
  grab(html, /<button[^>]*id="[^"]+-add-confirm"[^>]*>(Add machine)<\/button>/),
];

/** UI: the cloud-over-SSH half, from the ONE builder both shells mount into `{p}-cloud-mount`. */
const cloudSheetStrings = (html) => [
  grab(html, /<label[^>]*for="[^"]+-ssh-target">([^<]*)<\/label>/),
  grab(html, /id="[^"]+-ssh-target"[^>]*placeholder="([^"]*)"/),
  grab(html, /<label[^>]*for="[^"]+-ssh-invitation">([^<]*)<\/label>/),
  grab(html, /id="[^"]+-ssh-invitation"[^>]*placeholder="([^"]*)"/),
  grab(html, /<button[^>]*id="[^"]+-ssh-submit"[^>]*>(Add over SSH)<\/button>/),
  // The install-log panel — its label is the one new literal, and it must read the same on both.
  grab(html, /<p[^>]*id="[^"]+-ssh-log-label"[^>]*>(Install progress)<\/p>/),
  grab(html, /<button[^>]*id="[^"]+-ssh-trust"[^>]*>(Trust and continue)<\/button>/),
  // The ssh_agent_unavailable refusal's own fix — the explicit socket, its save, and the hint.
  grab(html, /<label[^>]*for="[^"]+-ssh-agent-socket">([^<]*)<\/label>/),
  grab(html, /id="[^"]+-ssh-agent-socket"[^>]*placeholder="([^"]*)"/),
  grab(html, /<button[^>]*id="[^"]+-ssh-agent-save"[^>]*>(Save and retry)<\/button>/),
  grab(html, /<p[^>]*>(Leave empty to find the agent automatically\.)<\/p>/),
];

// The expected words, once — the golden both surfaces are read against.
const JOIN_SHEET_GOLDEN = [
  'Join a pool',
  'On a machine already in your pool, click “+ Add machine” and type this code.',
  'Advanced: connection string',
  'Leave pool…',
];
const ADD_SHEET_GOLDEN = [
  'Add a machine',
  'On the other machine, click “Join a pool”, then type the code it shows.',
  'Code shown on the other machine',
  'XXXX-XXXX-XXXX',
  'Address shown on the other machine',
  'https://192.168.x.x:3458',
  'Leave the address empty to find it on this network.',
  'Add a cloud machine over SSH',
  'Advanced: connection string, or code and address',
  'Connection string',
  'Add machine',
];
const CLOUD_SHEET_GOLDEN = ['SSH target', 'user@host', 'Relay invitation', 'ctmrelay1:…', 'Add over SSH', 'Install progress', 'Trust and continue', 'SSH agent socket', '/run/user/1000/ssh-agent.socket', 'Save and retry', 'Leave empty to find the agent automatically.'];

test('the Join dialog says exactly the same thing on the desktop and on the phone', async () => {
  const desktop = joinSheetStrings(await desktopSheet('join'));
  const phone = joinSheetStrings(phoneSheet('join'));
  assert.deepEqual(desktop, JOIN_SHEET_GOLDEN, 'the desktop Join dialog, line by line');
  assert.deepEqual(phone, JOIN_SHEET_GOLDEN, 'the phone Join dialog, line by line');
  assert.deepEqual(phone, desktop, 'one builder, two class maps — no line may drift');
});

test('the Add dialog says exactly the same thing on the desktop and on the phone', async () => {
  const desktopHtml = await desktopSheet('add');
  const phoneHtml = phoneSheet('add');
  assert.deepEqual(addSheetStrings(desktopHtml), ADD_SHEET_GOLDEN, 'the desktop Add dialog, line by line');
  assert.deepEqual(addSheetStrings(phoneHtml), ADD_SHEET_GOLDEN, 'the phone Add dialog, line by line');
  assert.deepEqual(addSheetStrings(phoneHtml), addSheetStrings(desktopHtml), 'one builder, two class maps — no line may drift');
  // UI: both mounts the new behavior needs are on BOTH surfaces, with the same ids modulo prefix.
  for (const html of [desktopHtml, phoneHtml]) {
    assert.match(html, /<div id="[^"]+-nearby" class="[^"]*" role="status" aria-live="polite"><\/div>/, 'the nearby hint mount');
    assert.match(html, /<div id="[^"]+-cloud-mount"><\/div>/, 'the cloud form mount');
  }
});

test('UI: the cloud-over-SSH form says exactly the same thing on the desktop and on the phone', () => {
  const desktopRealmContext = desktopRealm().context;
  const phoneRealmContext = loadPhoneRealm();
  const desktop = cloudSheetStrings(desktopRealmContext.machinesCloudAddFormHtml({ idPrefix: 'machine', classes: desktopRealmContext.MACHINE_ADD_FORM_CLASSES, esc: sheetEsc }));
  const phone = cloudSheetStrings(phoneRealmContext.machinesCloudAddFormHtml({ idPrefix: 'mp', classes: phoneRealmContext.MACHINE_ADD_FORM_CLASSES_PHONE, esc: sheetEsc }));
  assert.deepEqual(desktop, CLOUD_SHEET_GOLDEN, 'the desktop cloud form, line by line');
  assert.deepEqual(phone, CLOUD_SHEET_GOLDEN, 'the phone cloud form, line by line');
  assert.deepEqual(phone, desktop, 'one builder, two class maps — no line may drift');
});

// ── (phone): the agent refusal's own fix, ON the phone realm ────────────────────────
// tests/phone-machines.test/init/{01,02}.js are both AT the 1500-line cap (1498 and 1500 of 1500), so
// this case lives beside the parity golden that already loads the phone realm rather than growing a
// saturated file. The module under test is the phone realm's OWN public/js/machine-join-pool.js, run in
// public/m/index.html's load order above and wired exactly as public/m/machines.js wires it — idPrefix
// 'mp', the phone class map, and the same `json` seam its POST/GET go through.
const PHONE_AGENT_SOCKET = '/run/user/1000/ssh-agent.socket';
const PHONE_AGENT_SETTING = 'machines.sshAgentSocket';

/** The phone Add sheet, wired through the phone realm (no DOM, no clock read of its own). */
function phoneAddSheet(settingsAnswers, sshAnswers) {
  const realm = loadPhoneRealm();
  const nodes = new Map();
  const byId = (id) => { const key = String(id); if (!nodes.has(key)) nodes.set(key, S.makeNode('div')); return nodes.get(key); };
  const calls = [];
  let settings = 0;
  let ssh = 0;
  const json = (path, init) => {
    const routePath = String(path).split('?')[0];
    calls.push({ path: routePath, url: String(path), method: (init && init.method) || 'GET', body: init && init.body });
    if (routePath === '/api/machines/pair/attempt') return Promise.resolve({ ok: false, status: 404, data: { ok: false, error: 'pair_attempt_unknown' } });
    return Promise.resolve(routePath === '/api/settings'
      ? settingsAnswers[Math.min(settings++, settingsAnswers.length - 1)]
      : sshAnswers[Math.min(ssh++, sshAnswers.length - 1)]);
  };
  const dialog = { error: S.makeNode('p'), details: S.makeNode('div'), rawCode: S.makeNode('code') };
  realm.machinesAddDialogWire({
    dialog, doc: { getElementById: byId }, idPrefix: 'mp', classes: realm.MACHINE_ADD_FORM_CLASSES_PHONE, esc: sheetEsc, json,
    now: () => NOW,
    setTimer: () => 1,          // no poll ever fires: every attempt below settles on its POST
    clearTimer: () => {},
  });
  return {
    realm, dialog, calls,
    row: () => byId('mp-ssh-agent-socket-row'),
    socket: () => byId('mp-ssh-agent-socket'),
    callsTo: (routePath) => calls.filter((call) => call.path === routePath),
    // The seam takes the body as an object; round-tripped through JSON so a sandbox-realm object
    // compares with this realm's own literal (deepStrictEqual compares prototypes).
    puts: () => calls.filter((call) => call.path === '/api/settings' && call.method === 'PUT').map((call) => JSON.parse(JSON.stringify(call.body))),
  };
}

test('UI (phone): the agent refusal prefills the socket, "Save and retry" writes it, then re-POSTs ssh-add ONCE', async () => {
  const h = phoneAddSheet(
    [{ ok: true, status: 200, data: { key: PHONE_AGENT_SETTING, value: PHONE_AGENT_SOCKET } }, { ok: true, status: 200, data: { ok: true } }],
    [
      { ok: false, status: 409, data: { ok: false, error: 'ssh_agent_unavailable', tried: [PHONE_AGENT_SOCKET, 'SSH_AUTH_SOCK'], fallback: 'Run ssh-add on this machine, then try again.' } },
      { ok: true, status: 201, data: { ok: true, machine: { instanceId: 'cloud-1' } } },
    ],
  );
  // The phone realm's own cloud form carries the field, under the phone's ids, shipped quiet.
  const markup = String(h.dialog.cloudMount.innerHTML);
  assert.match(markup, /<input id="mp-ssh-agent-socket"[^>]*placeholder="\/run\/user\/1000\/ssh-agent\.socket"/, 'the socket field, phone id');
  assert.match(markup, /<button[^>]*id="mp-ssh-agent-save"[^>]*>Save and retry<\/button>/, 'the save, phone id');
  assert.match(markup, /<div id="mp-ssh-agent-socket-row" hidden>/, 'the field ships quiet — the refusal is what shows it');

  // Any other refusal leaves it quiet; only ssh_agent_unavailable raises it.
  h.realm.machinesCloudPaintRefusal(h.dialog, {}, 'ssh_launch_failed', {});
  assert.strictEqual(h.row().hidden, true, 'a different refusal does not ask for a socket');

  h.dialog.sshTarget.value = 'root@192.0.2.44';
  h.dialog.sshInvitation.value = 'ctmrelay1:top-secret';
  await h.dialog.sshSubmit.listeners.click[0]();
  await S.flush(); await S.flush();

  assert.strictEqual(h.row().hidden, false, 'the refusal offers the one fix it names');
  assert.strictEqual(h.callsTo('/api/settings')[0].method, 'GET', 'the field is prefilled by a read of the setting');
  await h.dialog.sshAgentSocketLoad;
  assert.strictEqual(h.socket().value, PHONE_AGENT_SOCKET, 'the saved socket is what the field shows');

  // Typed with stray whitespace: the write is the trimmed value, and the retry is the submit's own path.
  h.socket().value = '  /run/user/0/other.sock  ';
  await h.dialog.sshAgentSave.listeners.click[0]();
  await S.flush(); await S.flush(); await S.flush();

  assert.deepStrictEqual(h.puts(), [{ [PHONE_AGENT_SETTING]: '/run/user/0/other.sock' }], 'one PUT, the trimmed value');
  assert.strictEqual(h.callsTo('/api/machines/ssh-add').length, 2, 'Save and retry is still ONE POST per click');
  assert.strictEqual(h.row().hidden, true, 'the retry quiets the agent field, exactly like a fresh attempt');
});

test('UI (phone): an EMPTY socket field writes null, and a refused save says so, retrying nothing', async () => {
  const h = phoneAddSheet(
    [
      { ok: true, status: 200, data: { key: PHONE_AGENT_SETTING, value: PHONE_AGENT_SOCKET } },
      { ok: false, status: 400, data: { ok: false, error: 'setting_value_invalid', message: 'machines.sshAgentSocket must be a string (a socket path, or empty for auto-discovery).' } },
    ],
    [{ ok: false, status: 409, data: { ok: false, error: 'ssh_agent_unavailable', tried: [PHONE_AGENT_SOCKET], fallback: 'Run ssh-add on this machine, then try again.' } }],
  );
  h.dialog.sshTarget.value = 'root@192.0.2.44';
  h.dialog.sshInvitation.value = 'ctmrelay1:top-secret';
  await h.dialog.sshSubmit.listeners.click[0]();
  await S.flush(); await S.flush();
  await h.dialog.sshAgentSocketLoad;
  assert.strictEqual(h.socket().value, PHONE_AGENT_SOCKET, 'prefilled');

  h.socket().value = '   ';                       // empty = clear it: discovery finds the agent
  await h.dialog.sshAgentSave.listeners.click[0]();
  await S.flush(); await S.flush(); await S.flush();

  assert.deepStrictEqual(h.puts(), [{ [PHONE_AGENT_SETTING]: null }], 'an empty field writes null, not an empty string');
  assert.strictEqual(h.dialog.error.textContent, 'machines.sshAgentSocket must be a string (a socket path, or empty for auto-discovery).', 'the server\'s own sentence lands in the status area (textContent, never markup)');
  assert.strictEqual(h.callsTo('/api/machines/ssh-add').length, 1, 'a refused save retries nothing');
});

// ── The install log, live (phone)
// The same reason as the agent-refusal suite above: tests/phone-machines.test/init/{01,02}.js are at the 1500-line cap,
// so this case lives beside the parity golden that already loads the phone realm. Both
// legs are DEFERRED so the 500 ms poll really lands while the POST is still in flight.
function phoneLogSheet() {
  const realm = loadPhoneRealm();
  const nodes = new Map();
  const byId = (id) => { const key = String(id); if (!nodes.has(key)) nodes.set(key, S.makeNode('div')); return nodes.get(key); };
  const calls = [];
  const posts = [];
  const gets = [];
  let poll = null;
  const json = (path, init) => {
    const routePath = String(path).split('?')[0];
    calls.push({ path: routePath, url: String(path), method: (init && init.method) || 'GET', body: init && init.body });
    if (routePath === '/api/machines/pair/attempt') { const slot = {}; gets.push(slot); return new Promise((resolve, reject) => { slot.resolve = resolve; slot.reject = reject; }); }
    if (routePath === '/api/machines/ssh-add') { const slot = {}; posts.push(slot); return new Promise((resolve, reject) => { slot.resolve = resolve; slot.reject = reject; }); }
    return Promise.resolve({ ok: true, status: 200, data: {} });
  };
  const dialog = { error: S.makeNode('p'), details: S.makeNode('div'), rawCode: S.makeNode('code') };
  realm.machinesAddDialogWire({
    dialog, doc: { getElementById: byId }, idPrefix: 'mp', classes: realm.MACHINE_ADD_FORM_CLASSES_PHONE, esc: sheetEsc, json, now: () => NOW,
    // The poll is the ONE 500 ms timer; the nearby hint is 3000 ms, so only the flow's own tick lands here.
    setTimer: (fn, ms) => { if (ms === 500) poll = fn; return 1; },
    clearTimer: () => {},
  });
  return {
    realm, dialog, calls, posts, gets,
    log: () => byId('mp-ssh-log'),
    logLabel: () => byId('mp-ssh-log-label'),
    callsTo: (routePath) => calls.filter((call) => call.path === routePath),
    fire: async () => { const fn = poll; poll = null; if (fn) fn(); await S.flush(); await S.flush(); },
  };
}

test('(phone): the polled attempt\'s install lines paint mp-ssh-log as TEXT while the POST is in flight', async () => {
  const h = phoneLogSheet();
  const markup = String(h.dialog.cloudMount.innerHTML);
  assert.match(markup, /<pre id="mp-ssh-log"[^>]*aria-live="polite" hidden><\/pre>/, 'the phone log node, shipped quiet');
  assert.match(markup, /<p id="mp-ssh-log-label"[^>]*>Install progress<\/p>/, 'its label, phone id');

  h.dialog.sshTarget.value = 'root@192.0.2.44';
  h.dialog.sshInvitation.value = 'ctmrelay1:top-secret';
  h.dialog.sshSubmit.listeners.click[0]();
  await S.flush();
  assert.strictEqual(h.posts.length, 1, 'the ONE POST is out');
  assert.strictEqual(h.log().hidden, true, 'quiet until the first line');

  await h.fire();
  assert.strictEqual(h.gets.length, 1, 'the poll asks about the POST\'s own attempt');
  h.gets[0].resolve({ ok: true, status: 200, data: { ok: true, phase: 'reach', steps: [], remainingBoundMs: 20000, lines: ['Installing Node 22…', '<b>literal</b>'] } });
  await S.flush(); await S.flush();

  assert.strictEqual(h.log().hidden, false, 'the log appears with the first line');
  assert.strictEqual(h.logLabel().hidden, false);
  assert.strictEqual(h.log().textContent, 'Installing Node 22…\n<b>literal</b>');
  assert.strictEqual(h.log().textContent.indexOf('<b>literal</b>') !== -1, true, 'a `<b>` in a line is literal TEXT, never markup');

  h.posts[0].resolve({ ok: true, status: 201, data: { ok: true, machine: { instanceId: 'cloud-1' }, caa: { line: 'box.relay.example. CAA 0 issue "letsencrypt.org"' } } });
  await S.flush(); await S.flush(); await S.flush();
  assert.strictEqual(h.dialog.sshCaaLine.textContent, 'box.relay.example. CAA 0 issue "letsencrypt.org"', 'the 201 landed');
  assert.strictEqual(h.callsTo('/api/machines/ssh-add').length, 1, 'still exactly ONE POST');
});
