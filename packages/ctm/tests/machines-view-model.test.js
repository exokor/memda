// @test-inputs: ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/js/machines-replicas-view.js ../public/js/machine-access-shared.js ../public/js/machine-pool-shared.js ../public/js/machine-hub-presenter.js ../public/js/machine-hub-switch-words.js ../public/js/fleet-settings-view.js ../public/index.html ../public/m/index.html ../public/js/machines-card-html.js ../public/m/sw.js ../public/js/index/

'use strict';

// The pure Machines view model (fleet states, the per-machine status line,
// role chip, API, error map), unit tier.
//
// The module is exercised twice:
//   * through require() (its module.exports), and
//   * in a vm classic-script realm with machine-pool-shared.js + machine-hub-presenter.js loaded
//     first — exactly how public/index.html and public/m/index.html load them — to prove the
//     browser global window.MACHINES_VIEW_MODEL is the same one object.
//
// Clock-free by construction: the module never reads a clock, and every case passes a fixed
// `facts.now`; the source is also read and asserted to contain no Date.now()/new Date().

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const VM_PATH = path.join(ROOT, 'public', 'js', 'machines-view-model.js');
const VM_SRC = fs.readFileSync(VM_PATH, 'utf8');
// The view model's coordinator-switch half is
// its own classic script now, which both shells load IMMEDIATELY AFTER the view model — and the hub
// presenter's switch words likewise, IMMEDIATELY after the presenter.
const SWITCH_VIEW_PATH = path.join(ROOT, 'public', 'js', 'machines-switch-view.js');
const SWITCH_VIEW_SRC = fs.readFileSync(SWITCH_VIEW_PATH, 'utf8');
// The view model's own box-DB
// copy half is its own classic script now, which both shells load IMMEDIATELY AFTER the switch half.
const REPLICAS_VIEW_PATH = path.join(ROOT, 'public', 'js', 'machines-replicas-view.js');
const REPLICAS_VIEW_SRC = fs.readFileSync(REPLICAS_VIEW_PATH, 'utf8');
// The pending trio rides public/js/machine-access-shared.js, which both pages load AFTER
// the view model — a realm that runs the view model without it degrades to "no asks".
const ACCESS_PATH = path.join(ROOT, 'public', 'js', 'machine-access-shared.js');
const ACCESS_SRC = fs.readFileSync(ACCESS_PATH, 'utf8');
// The card HTML builders are their own classic
// script now, which both shells load IMMEDIATELY AFTER the view model.
const CARD_HTML_PATH = path.join(ROOT, 'public', 'js', 'machines-card-html.js');
const CARD_HTML_SRC = fs.readFileSync(CARD_HTML_PATH, 'utf8');
const POOL_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-pool-shared.js'), 'utf8');
// The pool module's own 1500-line split: the hub-bridge access surface, loaded by the pages first.
const HUB_BRIDGE_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-pool-hub-bridge.js'), 'utf8');
const HUB_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-hub-presenter.js'), 'utf8');
const HUB_SWITCH_WORDS_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'machine-hub-switch-words.js'), 'utf8');
// The view model delegates the coordinator reads (the switch normalizer + the progress
// words) to COORDINATOR_SWITCH_CONTROLS, folded into public/js/fleet-settings-view.js through a guarded
// global — the same way both classic-script pages load it (after the view model). The vm realm below
// gets the source; this realm gets it as a global too.
const COORD_SRC = fs.readFileSync(path.join(ROOT, 'public', 'js', 'fleet-settings-view.js'), 'utf8');
globalThis.COORDINATOR_SWITCH_CONTROLS = require('../public/js/fleet-settings-view.js').COORDINATOR_SWITCH_CONTROLS;
const INDEX_SRC = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const PHONE_INDEX_SRC = fs.readFileSync(path.join(ROOT, 'public', 'm', 'index.html'), 'utf8');
const SW_SRC = fs.readFileSync(path.join(ROOT, 'public', 'm', 'sw.js'), 'utf8');

const M = require('../public/js/machines-view-model.js');
const CARD_HTML = require('../public/js/machines-card-html.js');
const SWITCH_VIEW = require('../public/js/machines-switch-view.js');
const REPLICAS_VIEW = require('../public/js/machines-replicas-view.js');

const NOW = 1750000000000;
const T1_RAW_CODE = /\b[a-z]+(_[a-z0-9]+)+\b/;
const T1_UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/i;
const T1_REV = /\brev \d/;
const T1_SHA = /\b[0-9a-f]{7}\b/;
const T1_SCRIPT = /bin\//;
const ACTION_IDS = ['add', 'make-pool', 'choose-main', 'finish-setup', 'show-machine', 'trust-pool', 'pair-again', 'show-switch'];
const TONES = ['ok', 'warn', 'bad', 'muted'];

// ── fixtures ──────────────────────────────────────────────────────────────────────────────────────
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

// The projection GET /api/machines carries under `selfHub.uplink` while this Mac's
// pool uplink to its coordinator is armed AND linked (`hubLinkKinds(coordinatorId).uplink === true`).
const AWAY_UPLINK = {
  state: 'dialing', coordinatorId: 'hub-2', coordinatorName: 'Hub Two',
  linked: true, openUrl: 'https://hub-two.example:3456',
};

// One fixture per state requires a fixture for every Object.keys(FLEET_STATES).
const FS_FIXTURES = {
  'FS-1': facts({ pool: { hasPool: false }, rows: [], selfHub: selfHub({ population: { configured: false }, hub: hubBlock({ enabled: false, state: 'box' }) }) }),
  'FS-2': facts({ pool: { hasPool: false }, rows: [row('box-a')] }),
  'FS-3': facts({ rows: [row('box-a')], selfHub: selfHub({ population: { configured: false }, hub: hubBlock({ enabled: false, state: 'box' }) }) }),
  'FS-4': facts({ rows: [row('box-a', { hub: hubBlock({ enabled: false, state: 'box' }) })] }),
  'FS-5': facts({ rows: [row('box-a', { health: 'unreachable', lastSeenAt: NOW - 300000 })] }),
  'FS-6': facts({
    rows: [row('box-a')],
    pool: { hasPool: true, problems: [], members: [] },
    selfHub: selfHub({ hub: hubBlock({ observed: { state: 'degraded', ready: false, reason: 'data_catching_up', observedAt: NOW } }) }),
  }),
  'FS-7': facts({ rows: [row('box-a')], pool: { hasPool: true, problems: [], members: [{ instanceId: 'box-a', name: 'box-a', problems: ['trust_not_set'] }] } }),
  // An ACTIVE coordinator switch — every row reachable, so nothing outranks it.
  'FS-8': facts({
    rows: [row('box-b'), row('box-c')],
    selfHub: selfHub({
      switch: {
        switchId: 'switch-1', kind: 'switch', phase: 'copying', targetId: 'box-b', oldPrimaryId: 'hub-1',
        baseRevision: 4, progress: { domains: 5, total: 5 }, eta: { msRemaining: 1200000 },
        pendingMembers: null, lastWait: null, lastError: null, cancellable: true,
      },
    }),
  }),
  // This Mac is AWAY — its pool uplink to the coordinator is LINKED (the
  // coordinator holds a link over it) while its only member row, the coordinator's own, is unreachable
  // from here; so the bar names the coordinator and links its public origin.
  'FS-9': facts({
    rows: [row('hub-2', { displayName: 'Hub Two', health: 'unreachable', lastSeenAt: NOW - 300000 })],
    selfHub: selfHub({
      population: {
        configured: true, revision: 4, poolId: 'abcdefghijkl',
        assignment: { poolId: 'abcdefghijkl', authorityId: 'cfg-authority', revision: 2, coordinatorIds: ['hub-2'] },
      },
      uplink: AWAY_UPLINK,
    }),
  }),
  'FS-10': facts({ rows: [row('box-a', { health: 'unreachable', lastSeenAt: NOW - 300000 })], uplinkSelf: { armed: true, connected: false, downSince: NOW - 660000, coordinatorId: 'coord-a', coordinatorName: 'Coord A', lastCause: '' } }), // this computer's own uplink is ARMED and 11 min down — the bar says so instead of blaming the machines
};

// ── Fleet states ────────────────────────────────────────────────────────────────────
test('every FLEET_STATES key has a fixture and the model returns exactly that state', () => {
  const keys = Object.keys(M.FLEET_STATES);
  assert.deepEqual(keys.sort(), ['FS-1', 'FS-10', 'FS-2', 'FS-3', 'FS-4', 'FS-5', 'FS-6', 'FS-7', 'FS-8', 'FS-9']);
  for (const key of keys) {
    assert.ok(FS_FIXTURES[key], `no fixture for ${key}`);
    assert.equal(M.machinesFleetStatus(FS_FIXTURES[key]).state, key);
  }
});

test('FS-1/2/3/5/7/8 carry a non-null action; FS-4/6/9/10 carry none', () => {
  for (const key of ['FS-1', 'FS-2', 'FS-3', 'FS-5', 'FS-7', 'FS-8']) {
    const fleet = M.machinesFleetStatus(FS_FIXTURES[key]);
    assert.ok(fleet.action, `${key} must carry an action (no dead ends)`);
    assert.ok(ACTION_IDS.includes(fleet.action.id), `${key} action id ${fleet.action.id}`);
    assert.ok(fleet.action.label.length > 0, `${key} action label`);
  }
  // The away state carries no button: its control is the link the bar renders. The self-unreachable state carries none either: its only control is the shared ×.
  for (const key of ['FS-4', 'FS-6', 'FS-9', 'FS-10']) {
    assert.equal(M.machinesFleetStatus(FS_FIXTURES[key]).action, null);
  }
});

test('the exact sentences, explains and actions', () => {
  const f1 = M.machinesFleetStatus(FS_FIXTURES['FS-1']);
  assert.deepEqual({ s: f1.sentence, e: f1.explain, a: f1.action }, {
    s: 'Only this computer so far',
    e: 'Add another computer to start sessions on it from here.',
    a: { id: 'add', label: 'Add a machine' },
  });

  const f2 = M.machinesFleetStatus(facts({ pool: { hasPool: false }, rows: [row('box-a')] }));
  assert.equal(f2.sentence, '1 machine connected · not a pool yet');
  assert.equal(f2.explain, 'A pool lets box-c keep shared history and memory for every machine. Your sessions already show either way.');
  assert.deepEqual(f2.action, { id: 'make-pool', label: 'Make these a pool' });

  const f3 = M.machinesFleetStatus(FS_FIXTURES['FS-3']);
  assert.equal(f3.sentence, 'No coordinator chosen yet');
  assert.equal(f3.explain, 'Finish setup to start sharing history.');
  assert.deepEqual(f3.action, { id: 'finish-setup', label: 'Finish setup' });

  const f7 = M.machinesFleetStatus(FS_FIXTURES['FS-7']);
  assert.equal(f7.sentence, "Pooled · this computer doesn't trust the pool yet");
  assert.equal(f7.explain, 'Until it does, each machine asks before connecting.');
  assert.deepEqual(f7.action, { id: 'trust-pool', label: 'Trust my pool' });

  // FS-4 counts THIS Mac too: the fixture has one row plus self, so the fleet reads "All 2 machines".
  // (The first state above stays rows.length — "1 machine connected · not a pool yet" counts the others.)
  const f4 = M.machinesFleetStatus(FS_FIXTURES['FS-4']);
  assert.equal(f4.sentence, 'All 2 machines connected · box-c keeps shared history');
  assert.equal(f4.tone, 'ok');

  const f6 = M.machinesFleetStatus(FS_FIXTURES['FS-6']);
  // The banner names the machine the shared history comes from.
  assert.equal(f6.sentence, 'Catching up on shared history from box-c');
  // The catch-up reasons word out to this sentence's own tail, so the banner says their
  // sentence ONCE — there is no second `explain` line repeating it (the rotation sub-branch keeps its
  // own distinct explain, asserted below).
  assert.equal(f6.explain, undefined);
});

test('the pooled state picks choose-main with 2+ enabled hubs, else finish-setup', () => {
  const twoHubs = M.machinesFleetStatus(facts({
    rows: [row('box-a', { hub: hubBlock({ coordinatorIds: ['box-a'] }) })],
    selfHub: selfHub({ population: { configured: false } }),
  }));
  assert.deepEqual(twoHubs.action, { id: 'choose-main', label: 'Choose the main machine' });
  assert.equal(twoHubs.explain, 'Two machines can collect shared history — pick one.');
});

test('the rotation state uses N = secret.of - secret.converged', () => {
  const f = M.machinesFleetStatus(facts({
    rows: [row('box-a')],
    pool: { hasPool: true, problems: ['rotation_waiting'], members: [], secret: { of: 3, converged: 1, waiting: ['box-a'] } },
  }));
  assert.equal(f.state, 'FS-6');
  assert.equal(f.sentence, 'Pooled · 2 machines still picking up the new pool key');
  assert.equal(f.explain, 'A sleeping machine catches up when it wakes.');
});

test('first match wins — an empty row list is the bare state even when not pooled and unconfigured', () => {
  const f = M.machinesFleetStatus(facts({ rows: [], pool: { hasPool: false } }));
  assert.equal(f.state, 'FS-1');
  // FS-5 beats everything else.
  const g = M.machinesFleetStatus(facts({ rows: [row('box-a', { health: 'unreachable', lastSeenAt: NOW })], pool: { hasPool: false } }));
  assert.equal(g.state, 'FS-5');
});

// ── per-machine status line ───────────────────────────────────────────────────────────────
test('1+3+4 returns line 1 (not reachable), and a pending ask returns section access', () => {
  const line1 = M.machinesCardStatus(row('box-a', {
    health: 'unreachable',
    lastSeenAt: NOW - 120000,
    stats: { checkedAt: NOW, sample: { tasks: { needsYou: 2 } } },
    agents: { claude: 'signed_out' },
  }), { now: NOW });
  assert.match(line1.text, /^Not reachable/);
  assert.equal(line1.tone, 'bad');

  const ask = M.machinesCardStatus(row('box-a'), { now: NOW, pending: { 'box-a': 1 } });
  assert.equal(ask.section, 'access');
  assert.equal(ask.text, 'Wants to use this computer — review in Access');
});

test('lines 3/4/5/6/7 in order', () => {
  const needsYou = M.machinesCardStatus(row('box-a', { stats: { checkedAt: NOW, sample: { tasks: { needsYou: 2 } } } }), { now: NOW });
  assert.equal(needsYou.text, '2 sessions need you');

  const signedOut = M.machinesCardStatus(row('box-a', { agents: { claude: 'signed_out' } }), { now: NOW });
  assert.equal(signedOut.text, 'Claude is signed out — sign in under Agents & skills');
  assert.equal(signedOut.section, 'agents');

  const behind = M.machinesCardStatus(row('box-a', { fleet: { reason: 'behind', target: 'abcdef1' } }), { now: NOW });
  assert.equal(behind.tone, 'pending');
  assert.ok(!T1_SHA.test(behind.text), `fleet status keeps no sha: ${behind.text}`);

  const stale = M.machinesCardStatus(row('box-a', { stats: { checkedAt: NOW - 10 * 60000, sample: { cpuPct: 1 } } }), { now: NOW });
  assert.match(stale.text, /^Showing stats from /);

  const online = M.machinesCardStatus(row('box-a', { lastSeenAt: NOW }), { now: NOW });
  assert.equal(online.text, 'Online · seen just now');
  assert.equal(online.tone, 'ok');
});

test('the status line is {text, tone, section} with a valid tone', () => {
  const out = M.machinesCardStatus(row('box-a'), { now: NOW });
  assert.deepEqual(Object.keys(out).sort(), ['section', 'text', 'tone']);
  assert.ok(TONES.includes(out.tone));
});

// ── "Not checked for …" instead of "Online"
const POOL = require('../public/js/machine-pool-shared.js');
const NOT_CHECKED_1H = { text: 'Not checked for 1h', tone: 'warn', section: 'details' };

test('a reachable row whose lastSeenAt is older than the shared window reads step 6b', () => {
  assert.deepEqual(M.machinesCardStatus(row('box-a', { lastSeenAt: NOW - 3600000 }), { now: NOW }), NOT_CHECKED_1H);
  // The threshold is the ONE shared MACHINE_STATS_STALE_MS (3 min), not a new constant: 2 min is
  // still inside it (rule 7), and the comparison is strictly-greater at the boundary.
  assert.equal(M.machinesCardStatus(row('box-a', { lastSeenAt: NOW - 120000 }), { now: NOW }).text, 'Online · seen 2m ago');
  assert.equal(M.machinesCardStatus(row('box-a', { lastSeenAt: NOW - 3 * 60000 }), { now: NOW }).text, 'Online · seen 3m ago');
  assert.deepEqual(M.machinesCardStatus(row('box-a', { lastSeenAt: NOW - 3 * 60000 - 1 }), { now: NOW }), { text: 'Not checked for 3m', tone: 'warn', section: 'details' });
});

test('the browser realm (window.MACHINES_VIEW_MODEL) produces the same 6b line', () => {
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(HUB_BRIDGE_SRC, ctx, { filename: 'machine-pool-hub-bridge.js' });
  vm.runInContext(POOL_SRC, ctx, { filename: 'machine-pool-shared.js' });
  vm.runInContext(VM_SRC, ctx, { filename: 'machines-view-model.js' });
  // A cross-realm object has this realm's Object.prototype, so compare the fields, not identity.
  const out = sandbox.MACHINES_VIEW_MODEL.machinesCardStatus(row('box-a', { lastSeenAt: NOW - 3600000 }), { now: NOW });
  assert.deepEqual({ text: out.text, tone: out.tone, section: out.section }, NOT_CHECKED_1H);
});

test('a fresh (or absent) lastSeenAt still reads "Online · seen …"', () => {
  const fresh = M.machinesCardStatus(row('box-a', { lastSeenAt: NOW - 60000 }), { now: NOW });
  assert.ok(fresh.text.startsWith('Online · seen '), fresh.text);
  assert.equal(fresh.tone, 'ok');
  assert.equal(M.machinesCardStatus(row('box-a'), { now: NOW }).text, 'Online · seen just now');
  assert.equal(M.machinesCardStatus(row('box-a', { lastSeenAt: NOW }), { now: NOW }).text, 'Online · seen just now');
});

test('rule 6 (stats stale) still wins over 6b when both fire', () => {
  const both = M.machinesCardStatus(row('box-a', {
    lastSeenAt: NOW - 3600000,
    stats: { checkedAt: NOW - 10 * 60000, sample: { cpuPct: 1 } },
  }), { now: NOW });
  assert.match(both.text, /^Showing stats from /);
  assert.equal(both.tone, 'muted');
  // A stale stats stamp with a FRESH probe is rule 6 alone — 6b does not reach it.
  const statsOnly = M.machinesCardStatus(row('box-a', { lastSeenAt: NOW, stats: { checkedAt: NOW - 10 * 60000 } }), { now: NOW });
  assert.match(statsOnly.text, /^Showing stats from /);
});

test('rules 1–5 still win over 6b', () => {
  const stale = { lastSeenAt: NOW - 3600000 };
  const r1 = M.machinesCardStatus(row('box-a', Object.assign({ health: 'unreachable' }, stale)), { now: NOW });
  assert.match(r1.text, /^Not reachable/);
  assert.equal(r1.tone, 'bad');
  const r2 = M.machinesCardStatus(row('box-a', Object.assign({}, stale)), { now: NOW, pending: { 'box-a': 1 } });
  assert.equal(r2.section, 'access');
  const r3 = M.machinesCardStatus(row('box-a', Object.assign({ stats: { checkedAt: NOW, sample: { tasks: { needsYou: 2 } } } }, stale)), { now: NOW });
  assert.equal(r3.text, '2 sessions need you');
  const r4 = M.machinesCardStatus(row('box-a', Object.assign({ agents: { codex: 'signed_out' } }, stale)), { now: NOW });
  assert.equal(r4.section, 'agents');
  const r5 = M.machinesCardStatus(row('box-a', Object.assign({ fleet: { reason: 'behind', target: 'abcdef1' } }, stale)), { now: NOW });
  assert.equal(r5.text, 'Behind — queued');
  assert.equal(r5.tone, 'pending');
});

test('the label flips no health and leaves the self card byte-identical', () => {
  const stale = row('box-a', { lastSeenAt: NOW - 3600000 });
  assert.equal(M.machinesCardStatus(stale, { now: NOW }).tone, 'warn');
  // The same row is still reachable — the picker and "New session here" never see the label.
  assert.equal(POOL.machineIsOffline(stale), false);
  assert.equal(POOL.machineIsOffline(row('box-b', { health: 'unreachable' })), true);
  // The self card reads local samples, not a probe, and is unchanged.
  const view = M.machinesViewModel(Object.assign(facts(), { rows: [stale] }));
  assert.deepEqual(view.cards[0].status, { text: 'Online · seen just now', tone: 'ok', section: '' });
  assert.equal(view.cards[0].self, true);
  assert.equal(view.cards[1].status.text, 'Not checked for 1h');
});

// ── a reachable row whose coordinator lane keeps failing says so
test('a reachable row with >=3 consecutive coordinator failures reads the warn line, in plain words', () => {
  const failing = M.machinesCardStatus(
    row('box-a', { coordinatorSync: { ok: false, code: 'population_transport_failed', consecutiveFailures: 3, at: NOW } }),
    { now: NOW },
  );
  assert.deepEqual(failing, {
    text: 'Reachable, but coordinator sync keeps failing. It retries on its own.',
    tone: 'warn',
    section: 'details',
    code: 'population_transport_failed',
  });
  // Exactly at the threshold: 3 fires, and the streak is counted, not the one code.
  assert.equal(M.machinesCardStatus(row('box-a', { coordinatorSync: { ok: false, code: 'population_transport_failed', consecutiveFailures: 9 } }), { now: NOW }).tone, 'warn');
});

// ── The card's plain
//    sentence for every coordinator-sync code is exercised in tests/coordinator-switch-ui-truth.test.js
//    beside the switch half that now carries the map.

test('ok, below-threshold and no-data rows keep the line they had', () => {
  // ok (a lane that recovered) — the streak is 0, so the healthy fallthrough stands.
  const recovered = M.machinesCardStatus(
    row('box-a', { lastSeenAt: NOW, coordinatorSync: { ok: true, code: 'ok', consecutiveFailures: 0, at: NOW } }),
    { now: NOW },
  );
  assert.deepEqual(recovered, { text: 'Online · seen just now', tone: 'ok', section: '' });
  // 2 failures is not yet "failing" (the >=3 threshold).
  const two = M.machinesCardStatus(
    row('box-a', { lastSeenAt: NOW, coordinatorSync: { ok: false, code: 'population_transport_failed', consecutiveFailures: 2 } }),
    { now: NOW },
  );
  assert.deepEqual(two, { text: 'Online · seen just now', tone: 'ok', section: '' });
  // No data at all: the field is absent, so the text is byte-identical to what it was.
  assert.deepEqual(M.machinesCardStatus(row('box-a', { lastSeenAt: NOW }), { now: NOW }), { text: 'Online · seen just now', tone: 'ok', section: '' });
});

// ── Error text map ────────────────────────────────────────────────────────────────────────
test('every code maps to plain text', () => {
  const codes = [
    // The map
    'setup_required', 'coordinator_unreachable', 'catalog_pending', 'owner_channel_required',
    'population_revision_conflict', 'migration_required', 'display_name_too_long', 'machines_unavailable',
    'hub_bridge_unavailable', 'pairing_code_invalid', 'pairing_string_invalid', 'trust_not_set',
    'legacy_not_in_pool', 'rotation_waiting', 'rotation_window_expired', 'pool_member_exists',
    'pool_easy_disabled', 'no_route',
    // The catch-up / hub readiness reasons (lib/hub-role-lifecycle.js OBSERVED_REASONS)
    'data_setup_required', 'data_catching_up',
    // raw-code sites (machines-page.js + machine-hub-presenter.js)
    'sign_in_origin_unavailable', 'sign_in_unavailable', 'machine_self_failed', 'machine_remove_failed',
    'pool_leave_failed', 'address_required', 'trust_write_failed', 'grant_failed', 'deny_failed',
    'revoke_failed', 'preflight_stale', 'role_revision_conflict', 'unreachable',
  ];
  for (const code of codes) {
    const text = M.machinesErrorText(code);
    assert.ok(text && text.length > 0, `${code} has no text`);
    assert.ok(!T1_RAW_CODE.test(text), `${code} leaks a raw code: ${text}`);
    assert.ok(!T1_UUID.test(text) && !T1_REV.test(text) && !T1_SHA.test(text) && !T1_SCRIPT.test(text), `${code}: ${text}`);
  }
});

test('an unknown code returns the fallback when given, else the default', () => {
  assert.equal(M.machinesErrorText('totally_unknown_code', 'Try again'), 'Try again');
  const dflt = M.machinesErrorText('totally_unknown_code');
  assert.ok(!T1_RAW_CODE.test(dflt));
  assert.match(dflt, /Technical details/);
  // A fallback that is itself a raw code is never surfaced.
  assert.ok(!T1_RAW_CODE.test(M.machinesErrorText('totally_unknown_code', 'display_name_too_long')));
  // A compound "<code>: <detail>" still resolves the code.
  assert.equal(M.machinesErrorText('machines_unavailable: fetch failed'), M.machinesErrorText('machines_unavailable'));
});

// ── Role chip (the chip is the role sentence's own short word)
test('machinesRoleChip', () => {
  assert.deepEqual(M.machinesRoleChip(hubBlock(), { now: NOW }), { text: 'Access hub', tone: 'ok' });
  assert.deepEqual(M.machinesRoleChip(null, { now: NOW }), { text: 'Box', tone: 'muted' });
  assert.deepEqual(M.machinesRoleChip(hubBlock({ enabled: false, state: 'box', observed: { state: 'box', ready: false, reason: '', observedAt: NOW } }), { now: NOW }), { text: 'Box', tone: 'muted' });
  // The chip is the ROLE, so it no longer changes with the status — the status sentence
  // (in the card's Data & role section) carries "Becoming an access hub…" / "Needs attention".
  assert.deepEqual(M.machinesRoleChip(hubBlock({ state: 'promoting', observed: { state: 'promoting', ready: false, reason: '', observedAt: NOW } }), { now: NOW }), { text: 'Access hub', tone: 'pending' });
  assert.deepEqual(M.machinesRoleChip(hubBlock({ state: 'draining', observed: { state: 'draining', ready: false, reason: '', observedAt: NOW } }), { now: NOW }), { text: 'Access hub', tone: 'pending' });
  assert.deepEqual(M.machinesRoleChip(hubBlock({ state: 'degraded', observed: { state: 'degraded', ready: false, reason: 'setup_required', observedAt: NOW } }), { now: NOW }), { text: 'Access hub', tone: 'warn' });
  assert.deepEqual(M.machinesRoleChip(hubBlock({ state: 'degraded', observed: { state: 'degraded', ready: false, reason: 'broken', observedAt: NOW } }), { now: NOW }), { text: 'Access hub', tone: 'warn' });
  assert.deepEqual(M.machinesRoleChip(hubBlock({ state: 'failed', observed: { state: 'failed', ready: false, reason: '', observedAt: NOW } }), { now: NOW }), { text: 'Access hub', tone: 'bad' });
  assert.deepEqual(M.machinesRoleChip(hubBlock({ observed: {} }), { now: NOW }), { text: 'Access hub', tone: 'pending' });
  // The coordinator's own card says so; a box names the machine it is reached through.
  assert.equal(M.machinesRoleChip(hubBlock(), { now: NOW, instanceId: 'hub-1', facts: facts() }).text, 'Coordinator');
  assert.equal(M.machinesRoleChip(hubBlock({ enabled: false, state: 'box' }), { now: NOW, instanceId: 'box-a', facts: facts() }).text, 'Box');
});

// ── machinesViewModel shape ────────────────────────────────────────────────────────────────
test('machinesViewModel returns the shape with the fixed section order', () => {
  const view = M.machinesViewModel(facts({ rows: [row('box-a', { hub: hubBlock({ enabled: false, state: 'box' }) })], pending: { 'box-a': 1 } }));
  assert.deepEqual(Object.keys(view).sort(), ['cards', 'fleet', 'settings']);
  assert.deepEqual(M.MACHINES_SECTION_ORDER, ['details', 'agents', 'access', 'role']);
  assert.equal(view.cards.length, 2); // self + one box
  assert.equal(view.cards[0].self, true);
  const card = view.cards[1];
  // `role` is the card's ONE role sentence.
  // `lanKey` joined the card shape — the LAN-key identity alarm, null on a healthy row.
  // `staleNote` joined the card shape — the quiet note a machine gone > 24 h carries,
  // null on a live card.
  // `replicas` joined the card shape — this box's own box-DB copy rows, [] when unread.
  assert.deepEqual(Object.keys(card).sort(), ['asks', 'chip', 'glance', 'health', 'id', 'lanKey', 'name', 'overflow', 'replicas', 'role', 'sections', 'self', 'staleNote', 'status']);
  // The card carries its OWN pending browser asks (the shell renders them as the "Waiting
  // for you" region, so neither page threads the rows through its own markup). Always an array.
  assert.deepEqual(card.asks, [], 'a read/exec ask is not a browser ask');
  assert.equal(card.role, 'Box — runs sessions; reached through box-c');
  assert.deepEqual(card.sections.map((s) => s.key), ['details', 'agents', 'access', 'role']);
  const access = card.sections.find((s) => s.key === 'access');
  assert.equal(access.open, true, 'a pending ask forces Access open');
  assert.equal(access.badge, '1 waiting');
  // A pool-key row has nothing to upgrade; an env-token row does.
  assert.deepEqual(card.overflow.map((o) => o.id), ['hide', 'remove']);
  const envCard = M.machinesViewModel(facts({ rows: [row('box-a', { peerCredential: 'env' })] })).cards[1];
  assert.deepEqual(envCard.overflow.map((o) => o.id), ['hide', 'upgrade', 'remove']);
  assert.equal(card.glance.cpu.length > 0, true);
  // The label says "since CTM started" and the size is HUMAN (the shared presenter's own
  // formatter), never the raw 557900000.
  assert.equal(view.settings.trafficText,
    'CTM data exchanged with other machines since CTM started: 532 MB (approximate)');
  assert.equal(/\d{4,}/.test(view.settings.trafficText), false, 'no raw byte count');
  // A zero counter reads "0 B"; a missing one reads "unknown".
  assert.equal(M.machinesViewModel(facts({ selfHub: selfHub({ traffic: { applicationBytes: 0, partial: true } }) })).settings.trafficText,
    'CTM data exchanged with other machines since CTM started: 0 B (approximate)');
  assert.equal(M.machinesViewModel(facts({ selfHub: selfHub({ traffic: null }) })).settings.trafficText,
    'CTM data exchanged with other machines since CTM started: unknown (approximate)');
});

test('machinesViewModel: the glance reads the REAL row shape (stats.sample) and the injected clock', () => {
  const sample = {
    cpuPct: 12.4, memUsedBytes: 8589934592, memTotalBytes: 17179869184,
    tasks: { running: 1, needsYou: 2, idle: 1 },
    // A sleep INSIDE the last 24 h: the presenter can only see it against the injected now.
    power: { onAC: true, lastSleepAt: NOW - 3600000 },
  };
  const view = M.machinesViewModel(facts({
    rows: [row('box-a', { stats: { sample, checkedAt: NOW } })],
  }));
  const glance = view.cards[1].glance;
  assert.deepEqual(Object.keys(glance).sort(), ['cpu', 'mem', 'power', 'tasks']);
  assert.equal(glance.cpu, '12%');
  assert.equal(glance.mem, '50%');
  assert.equal(glance.tasks, '1 running · 2 needs you · 1 idle');
  assert.match(glance.power, /AC · slept 1×/);
});

test('machinesViewModel: no pending ask leaves Access closed and badge-less', () => {
  const view = M.machinesViewModel(facts({ rows: [row('box-a')] }));
  const access = view.cards[1].sections.find((s) => s.key === 'access');
  assert.equal(access.open, false);
  assert.equal(access.badge, '');
});

// ── No clock ──────────────────────────────────────────────────────────────────────────────
test('the module source never calls Date.now() or new Date() with no argument', () => {
  assert.ok(!/Date\.now\s*\(/.test(VM_SRC), 'module calls Date.now()');
  assert.ok(!/new\s+Date\s*\(\s*\)/.test(VM_SRC), 'module calls new Date() with no argument');
});

test('a frozen facts.now produces stable output', () => {
  const frozen = Object.freeze(facts({ rows: [Object.freeze(row('box-a'))], pending: Object.freeze({}) }));
  const a = JSON.stringify(M.machinesViewModel(frozen));
  const b = JSON.stringify(M.machinesViewModel(frozen));
  assert.equal(a, b);
});

// ── Size ──────────────────────────────────────────────────────────────────────────────────
// Raised this budget from 1200 to 1280 (the module measured 1271 lines): the away-hub state
// (FS-9), its own status/detail helpers and the fleet bar's optional link are additive, and the file's
// real cap (`lint/file-size.config.json` maxFileLines) is 1500. Nothing here was compacted to fit.
// Machines row names raised it again to 1310 (the module measured 1300 lines): `machinesVmRowProbed`
// and the `probed` flag threaded through `machinesVmRoleSentence`/`machinesRoleChip` are what tell an
// un-probed row ("Box — not read yet") from a box that published no usable role — additive, and again
// nothing was compacted to fit. Same 1500-line real cap.
// Raised the module to the 1500-line
// real cap: the switch's own truth surface (steps/counts/chip model, the inline panel's HTML, the poll
// plan and the members-reach row) lives HERE, because no new <script> tag may be added to either page
// and `fleet-settings-view.js`/`machine-hub-presenter.js` were already at their own cap. The count is
// asserted against the same number `file-size-lint` enforces (the file now sits exactly at it).
// The card-markup change raised it to 1450 (the
// module measured 1400 lines): the card's own pending-browser grouping — `asks` per card, the count the
// status line reads, and the raw rows the shell renders as the "Waiting for you" region — lives HERE
// because `public/js/app/machines-page.js` and `public/m/machines.js` are frozen at their own ceilings.
// Raised it to the 1500 real cap
// (the module measured 1498 lines): the fresh-outage predicate, its PT "not seen since" note and the
// member-issue staleness guard are additive, nothing was compacted to fit. The file now sits just under
// the lint's own cap, so this budget (1450 -> 1500) moves with it and the lint remains the hard line.
test('the module is back under 1500 lines', () => {
  const lines = VM_SRC.split('\n').length - 1; // wc -l, the number the lint enforces
  assert.ok(lines <= 1500, `line count ${lines}`); // the lint's own cap is 1500
});

// ── exports: module.exports AND window.MACHINES_VIEW_MODEL (one object) ───────────────────────────
test('exports the surface on module.exports', () => {
  assert.deepEqual(Object.keys(M).sort(), [
    'FLEET_STATES', 'MACHINES_FLEET_CLASSES', 'MACHINES_FLEET_CLASSES_PHONE',
    // 'MACHINES_SECTIONS_KEY' sorts before 'MACHINES_SECTION_ORDER' ('S' < '_').
    'MACHINES_SECTIONS_KEY', 'MACHINES_SECTION_ORDER', 'MACHINES_VM_SECTION_TITLES',
    'machinesCardStatus', 'machinesCoordinator', 'machinesErrorText',
    'machinesFleetAction', 'machinesFleetBarHtml',
    'machinesFleetFacts', 'machinesFleetMount', 'machinesFleetStatus',
    // The ONE pending count out of the raw grants rows, its repaint gate, and the page paint.
    'machinesPaintPending', 'machinesPendingSignature', 'machinesRoleChip',
    'machinesSectionsCapture', 'machinesSectionsRead', 'machinesSectionsWrite',
    // The switch truth surface — the banner/card/panel model, the panel's HTML, the poll
    // plan and the members-reach preflight row. The first two of these 4, plus
    // `machinesSwitchFleetStatus`/`machinesSwitchHighlightTarget` and the 11 machinesVm* names below, are
    // what adds to the surface: 4 downward
    // helpers public/js/machines-switch-view.js binds (the card builders' own contract) and the 5 moved
    // names THIS file's remaining code still calls (the fleet status, the highlight target, the step
    // number, and the coordinator id pair behind the role sentence). Nothing the surface carried before
    // the split is gone — the 8 switch names are merged back from the child's own exports.
    'machinesSwitchFleetStatus', 'machinesSwitchHighlightTarget',
    'machinesSwitchProgressText', 'machinesSwitchTruthModel', 'machinesSwitchView', 'machinesViewModel',
    // The 8 downward helpers the extracted card builders call (public/js/machines-card-html.js
    // binds them through its guarded Node require; in a browser they are already globals from this file).
    // The box-DB copy half's own two names (its join + the view model's ONE attach hook),
    // merged back from public/js/machines-replicas-view.js exactly as the switch half's are.
    'machinesVmAttachReplicas', 'machinesVmBytes', 'machinesVmCoordinatorIds', 'machinesVmEscape', 'machinesVmGlobal',
    'machinesVmHubPresenter', 'machinesVmIsRecord', 'machinesVmIsStale', 'machinesVmMainMachineName', 'machinesVmNameForId',
    'machinesVmNum', 'machinesVmPacificTime', 'machinesVmPendingCounts', 'machinesVmReplicasFor', 'machinesVmRowName', 'machinesVmSelfHub', 'machinesVmShared',
    'machinesVmSharedValue', 'machinesVmSwitchPanelHtml', 'machinesVmSwitchPoll',
    'machinesVmSwitchReachFacts', 'machinesVmSwitchStepNumber', 'machinesVmSwitchTruth',
    // The card's sentence map for a coordinator-sync code moved to the switch half.
    'machinesVmSyncText', 'machinesVmText',
  ]);
});

// ── The card HTML builders' own surface ─────
test('machines-card-html.js exports the 11 names the view model used to carry', () => {
  assert.deepEqual(Object.keys(CARD_HTML).sort(), [
    'MACHINES_CARD_ACTS', 'MACHINES_CARD_CLASSES', 'MACHINES_CARD_CLASSES_PHONE', 'MACHINES_CARD_ELS',
    'machinesCardAccessHtml', 'machinesCardAgentsHtml', 'machinesCardAsksRegionHtml', 'machinesCardDetailsHtml', 'machinesCardEls', 'machinesCardRelaySetupHtml', 'machinesCardReplicasHtml', 'machinesCardSectionHtml',
    'machinesCardShellHtml', 'machinesCardStaleNoteHtml', 'machinesFleetAwayFix', 'machinesFleetBarHidden', 'machinesFleetCardSelfPrefix', 'machinesFleetCardStatsSuffix', 'machinesFleetDismiss', 'machinesFleetDismissHtml', 'machinesFleetIssuesKey', 'machinesFleetMoreCount',
    'machinesFleetRowRank', 'machinesFleetSelfDown', 'machinesRelayHubSetupEnabled', 'machinesSignInRowHtml', 'machinesVmSelfUplinkDown', // the fleet-truth helpers (the bar's ×/dismiss key, self-uplink outage, outbound-only advice, stats age, machine-only count)
  ]);
  // A plain Node require renders the card shell — no DOM, no page, no other script.
  const html = CARD_HTML.machinesCardShellHtml({ machineId: 'box-a', health: 'reachable', name: 'Box A', self: false, classes: CARD_HTML.MACHINES_CARD_CLASSES }, {});
  assert.equal(typeof html, 'string');
  assert.ok(html.includes('<article '), `the card shell renders an <article> (got ${html.slice(0, 80)})`);
  assert.ok(html.includes('data-machine-id="box-a"'), 'the card carries its machine id');
});

// ── The alarm's client
// half — the card carries the served fields RAW, and BOTH surfaces render the same words, the same
// 12-hex prefix and the same ONE control on the ONE delegated dispatcher they already bind.
const alarmHtml = (fields, phone) => CARD_HTML.machinesCardShellHtml({
  card: { lanKey: Object.assign({ state: '', spki: '', code: '' }, fields) }, machineId: 'box-a', health: 'reachable', name: 'Box A', self: false,
  classes: phone ? CARD_HTML.MACHINES_CARD_CLASSES_PHONE : CARD_HTML.MACHINES_CARD_CLASSES, acts: phone ? CARD_HTML.MACHINES_CARD_ACTS.phone : undefined,
}, {});

test('the alarm renders the same label, prefix and ONE control on both surfaces', () => {
  const SPKI = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'.repeat(2);
  const fields = { state: 'unproven', spki: SPKI, code: 'lan_key_proof_invalid' };
  assert.equal(M.machinesViewModel(facts({ rows: [row('box-a', { lanKeyState: 'unproven', presentedSpki: SPKI, lanKeyProof: 'lan_key_proof_invalid' })] })).cards[1].lanKey.spki, SPKI, 'the row view passes the served fields through raw');
  for (const [surface, html] of [['desktop', alarmHtml(fields)], ['phone', alarmHtml(fields, true)]]) {
    assert.ok(html.includes('data-lan-key-state="unproven"') && html.includes('LAN key changed — not proven'), `${surface}: the alarm names its state and label`);
    assert.ok(html.includes('proof refused: lan_key_proof_invalid'), `${surface}: a refused proof names its code`);
    assert.ok(html.includes('data-lan-key-spki>' + SPKI.slice(0, 12) + '<') && !html.includes(SPKI), `${surface}: the first 12 hex of the leaf, never the whole pin`);
    assert.match(html, /<button type="button" class="[^"]*" data-fleet-action="lan-repin">Re-verify<\/button>/, `${surface}: Re-verify rides the shared dispatcher`);
    assert.ok(!/<button[^>]*onclick=/.test(html.split('data-lan-key-state')[1] || '') && !/trust anyway/i.test(html), `${surface}: no inline handler, no trust-anyway`);
  }
});

test('only a changed/unproven key alarms — a healthy or re-pinned row is untouched', () => {
  const bare = alarmHtml({ state: 'changed', spki: 'ab'.repeat(32) });
  assert.ok(bare.includes('LAN key changed — not proven') && !bare.includes('proof refused'), 'a bare mismatch has no code clause');
  for (const state of ['', 'repinned']) assert.ok(!alarmHtml({ state }).includes('data-lan-key-state'), `${state || 'no'} key state ⇒ no alarm`);
});

test('the delegated Re-verify POSTs the re-pin route for the card it sits on, then repaints', async () => {
  const sandbox = {}; sandbox.window = sandbox; sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  for (const src of [HUB_BRIDGE_SRC, POOL_SRC, VM_SRC, SWITCH_VIEW_SRC, CARD_HTML_SRC, COORD_SRC, ACCESS_SRC, HUB_SRC, HUB_SWITCH_WORDS_SRC]) vm.runInContext(src, ctx, { filename: 'machines-card-html.js' });
  const dispatch = (caps, node, id) => sandbox.MACHINES_VIEW_MODEL.machinesFleetAction(caps, 'lan-repin', node, id);
  const node = { closest: (sel) => (sel === '[data-machine-id]' ? { getAttribute: () => 'box-a' } : null), getAttribute: () => 'lan-repin' };
  const calls = [];
  const caps = { request: (url, init) => { calls.push({ url, method: init && init.method }); return Promise.resolve({ ok: true }); }, toast: (t) => calls.push({ toast: t }), reload: () => { calls.push({ reload: true }); return true; } };
  assert.equal(await dispatch(caps, node, ''), true, 'the id comes from the clicked node’s own card');
  assert.deepEqual(calls, [{ url: '/api/machines/box-a/lan-repin', method: 'POST' }, { toast: 'LAN key re-verified.' }, { reload: true }]);
  // A REFUSED proof: plain words (— never a raw code), then a repaint whose refreshed row carries the
  // verdict. Never overridable, never a silent no-op, and inert when the page hands no seam or no id.
  const refused = [];
  assert.equal(await dispatch({ request: () => Promise.reject({ code: 'lan_key_proof_invalid', payload: { code: 'lan_key_proof_invalid' } }), toast: (t) => refused.push(t), reload: () => { refused.push('reload'); return true; } }, node, 'box-a'), true);
  assert.ok(refused.length === 2 && refused[0] && !/lan_key_proof_invalid/.test(refused[0]) && refused[1] === 'reload', 'a refusal says so in plain words — no raw code — then repaints');
  for (const [c, n, id] of [[{}, node, 'box-a'], [caps, null, ''], [caps, { closest: () => null }, '']]) assert.equal(await dispatch(c, n, id), false, 'no seam / no id ⇒ inert');
  assert.equal(M.machinesFleetAction(caps, 'lan-repin', node, 'box-a'), false, 'a realm without the card script is inert, never a throw');
});

test('exports the surface on window.MACHINES_VIEW_MODEL in a browser-shaped realm', () => {
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  // Page order — hub bridge, pool, view model, its switch half, its
  // replicas half, the card HTML builders, Fleet settings (which carries COORDINATOR_SWITCH_CONTROLS),
  // machine-access-shared (which carries the pending trio), hub presenter, and the presenter's own
  // switch words.
  for (const src of [HUB_BRIDGE_SRC, POOL_SRC, VM_SRC, SWITCH_VIEW_SRC, REPLICAS_VIEW_SRC, CARD_HTML_SRC, COORD_SRC, ACCESS_SRC, HUB_SRC, HUB_SWITCH_WORDS_SRC]) vm.runInContext(src, ctx, { filename: 'machines-view-model.js' });
  assert.equal(typeof sandbox.MACHINES_VIEW_MODEL, 'object');
  assert.deepEqual(Object.keys(sandbox.MACHINES_VIEW_MODEL).sort(), Object.keys(M).sort());
  assert.equal(sandbox.MACHINES_VIEW_MODEL.machinesFleetStatus(facts({ rows: [] })).state, 'FS-1');
  // The card builders arrive as globals of their own script (the var re-declarations of the
  // view model's helpers are a no-op there), and the card file's own surface object is the Node one.
  assert.equal(typeof sandbox.machinesCardShellHtml, 'function', 'the card shell is a global after the card script');
  assert.equal(typeof sandbox.machinesVmEscape, 'function', 'the view model globals survive the card script');
  assert.deepEqual(Object.keys(sandbox.MACHINES_CARD_HTML).sort(), Object.keys(CARD_HTML).sort());
});

test('both index.html shells load the module right after machine-pool-shared.js', () => {
  const deskPool = INDEX_SRC.indexOf('js/machine-pool-shared.js');
  const deskVm = INDEX_SRC.indexOf('src="js/machines-view-model.js');
  assert.ok(deskPool > 0 && deskVm > deskPool, 'desktop index.html must load the view model after the pool presenter');
  assert.match(INDEX_SRC.slice(deskVm, deskVm + 80), /__CTM_ASSET_EPOCH__/);

  const phonePool = PHONE_INDEX_SRC.indexOf('/js/machine-pool-shared.js');
  const phoneVm = PHONE_INDEX_SRC.indexOf('src="/js/machines-view-model.js');
  assert.ok(phonePool > 0 && phoneVm > phonePool, 'phone index.html must load the view model after the pool presenter');
  assert.match(PHONE_INDEX_SRC.slice(phoneVm, phoneVm + 80), /__CTM_MOBILE_ASSET__/);
});

// Both shells load the view model's own three split halves right
// after it, at their own versioned URLs, and the phone's cached shell precaches them right after it too.
// html is a comment-free run of the shell between the two tags, so "right after" means the next tag is
// the NEXT split child: put machines-switch-view.js between the view model and the card builders,
// and put machines-replicas-view.js between that switch half and the card builders.
test('both shells load the view model, its switch half, its replicas half, then the card builders — and sw.js precaches all four', () => {
  const gapAfter = (html, firstTag, nextTag, shell) => {
    const first = html.indexOf(firstTag);
    const next = html.indexOf(nextTag);
    assert.ok(first > 0, `${shell} must load ${firstTag}`);
    assert.ok(next > first, `${shell} must load ${nextTag} after it`);
    assert.equal(html.slice(first + firstTag.length, next).replace(/<!--[\s\S]*?-->/g, '').trim(), '',
      `only a comment may separate the ${shell} tags`);
  };
  const DESKTOP = ['js/machines-view-model.js', 'js/machines-switch-view.js', 'js/machines-replicas-view.js', 'js/machines-card-html.js'];
  for (let i = 0; i < DESKTOP.length - 1; i += 1) {
    gapAfter(INDEX_SRC, `<script src="${DESKTOP[i]}?v=__CTM_ASSET_EPOCH__"></script>`,
      `<script src="${DESKTOP[i + 1]}?v=__CTM_ASSET_EPOCH__"></script>`, 'desktop index.html');
  }
  const PHONE = DESKTOP.map((rel) => '/' + rel);
  for (let i = 0; i < PHONE.length - 1; i += 1) {
    gapAfter(PHONE_INDEX_SRC, `<script src="${PHONE[i]}?v=__CTM_MOBILE_ASSET__"></script>`,
      `<script src="${PHONE[i + 1]}?v=__CTM_MOBILE_ASSET__"></script>`, 'phone index.html');
  }

  const sw = (rel) => SW_SRC.indexOf("'/" + rel + "?v=__CTM_MOBILE_ASSET__'");
  for (let i = 0; i < DESKTOP.length - 1; i += 1) {
    assert.ok(sw(DESKTOP[i]) > 0 && sw(DESKTOP[i + 1]) > sw(DESKTOP[i]),
      `public/m/sw.js must precache ${DESKTOP[i + 1]} after ${DESKTOP[i]}`);
  }
});

// ── (model half): no raw code / uuid / rev / sha / script in visible text ─────────────────────
function collectVisibleStrings(view) {
  const out = [];
  const push = (v) => { if (typeof v === 'string' && v) out.push(v); };
  push(view.fleet.sentence);
  push(view.fleet.explain);
  if (view.fleet.action) push(view.fleet.action.label);
  for (const card of view.cards) {
    push(card.name);
    push(card.role);
    if (card.chip) push(card.chip.text);
    push(card.status.text);
    push(card.glance.cpu); push(card.glance.mem); push(card.glance.power); push(card.glance.tasks);
    for (const section of card.sections) { push(section.title); push(section.badge); }
    for (const item of card.overflow) push(item.label);
  }
  push(view.settings.mainMachine.current);
  push(view.settings.mainMachine.backup);
  push(view.settings.trafficText);
  push(view.settings.queueText);
  return out;
}

test('no visible string carries a raw code, uuid, rev, sha or script path', () => {
  const fixtures = [FS_FIXTURES['FS-1'], FS_FIXTURES['FS-2'], FS_FIXTURES['FS-3'], FS_FIXTURES['FS-4'], FS_FIXTURES['FS-5'], FS_FIXTURES['FS-6'], FS_FIXTURES['FS-7'], FS_FIXTURES['FS-8'], FS_FIXTURES['FS-9'], FS_FIXTURES['FS-10']];
  for (const fixture of fixtures) {
    for (const text of collectVisibleStrings(M.machinesViewModel(fixture))) {
      assert.ok(!T1_RAW_CODE.test(text), `raw code in visible text: ${text}`);
      assert.ok(!T1_UUID.test(text), `uuid in visible text: ${text}`);
      assert.ok(!T1_REV.test(text), `rev in visible text: ${text}`);
      assert.ok(!T1_SHA.test(text), `sha in visible text: ${text}`);
      assert.ok(!T1_SCRIPT.test(text), `script path in visible text: ${text}`);
    }
  }
});

// ── meta: abuse / fuzz ───────────────────────────────────────────────────────────────────────────
test('meta: 200 random fact bundles never throw and always return a valid fleet status', () => {
  let seed = 123456789;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  const HEALTH = ['reachable', 'unreachable', 'unknown', 'restarting', 'unhealthy'];
  for (let i = 0; i < 200; i += 1) {
    const count = Math.floor(rnd() * 6);
    const rows = [];
    for (let j = 0; j < count; j += 1) {
      rows.push({
        instanceId: `m-${i}-${j}`,
        displayName: rnd() > 0.5 ? `row ${j}` : undefined,
        health: HEALTH[Math.floor(rnd() * HEALTH.length)],
        lastSeenAt: rnd() > 0.5 ? NOW - Math.floor(rnd() * 1e6) : 0,
        hub: rnd() > 0.5 ? hubBlock({ enabled: rnd() > 0.5, state: 'ready' }) : null,
      });
    }
    const bundle = {
      now: NOW,
      rows,
      pool: rnd() > 0.4
        ? { hasPool: rnd() > 0.3, problems: rnd() > 0.6 ? ['rotation_waiting'] : [], members: rnd() > 0.5 ? [{ instanceId: 'm-0-0', name: 'x', problems: [] }] : [], secret: { of: Math.floor(rnd() * 4), converged: Math.floor(rnd() * 4), waiting: [] } }
        : null,
      selfHub: rnd() > 0.2 ? selfHub({ population: { configured: rnd() > 0.4 } }) : null,
      self: rnd() > 0.3 ? { instanceId: 'hub-1', settings: { displayName: 'box-c' } } : null,
      pending: rnd() > 0.7 ? { 'm-0-0': 1 } : null,
    };
    let fleet;
    assert.doesNotThrow(() => { fleet = M.machinesFleetStatus(bundle); });
    assert.ok(Object.prototype.hasOwnProperty.call(M.FLEET_STATES, fleet.state), `bad state ${fleet.state}`);
    assert.ok(TONES.includes(fleet.tone), `bad tone ${fleet.tone}`);
    if (fleet.action) assert.ok(ACTION_IDS.includes(fleet.action.id), `bad action ${fleet.action.id}`);
    assert.doesNotThrow(() => M.machinesViewModel(bundle));
  }
});

// ── The fleet bar (render half), its ONE action dispatcher, and the mount
// The SAME bar on BOTH surfaces — the class map is the only difference — so
// every assertion below runs twice, once per surface, straight off the rendered HTML string.
const SURFACES = [
  { name: 'desktop', classes: M.MACHINES_FLEET_CLASSES, prefix: 'mpc-fleet-' },
  { name: 'phone', classes: M.MACHINES_FLEET_CLASSES_PHONE, prefix: 'mp-fleet-' },
];

function barFor(key, surface) {
  return M.machinesFleetBarHtml(M.machinesFleetStatus(FS_FIXTURES[key]), surface.classes);
}

// The bar renders ESCAPED text, so the assertions compare against the same escaper the module reuses
// (machine-pool-shared.js) rather than duplicating its map here.
const ESC = require('../public/js/machine-pool-shared.js').machineEscape;

test('render half: every FLEET_STATES key renders its sentence on both surfaces', () => {
  for (const surface of SURFACES) {
    for (const key of Object.keys(M.FLEET_STATES)) {
      const fleet = M.machinesFleetStatus(FS_FIXTURES[key]);
      const html = barFor(key, surface);
      assert.match(html, new RegExp('class="' + surface.prefix + 'bar"'), `${surface.name} ${key} bar class`);
      assert.match(html, new RegExp('data-fleet-state="' + key + '"'), `${surface.name} ${key} state`);
      assert.match(html, new RegExp('data-tone="' + fleet.tone + '"'), `${surface.name} ${key} tone`);
      assert.ok(html.includes('>' + ESC(fleet.sentence) + '<'), `${surface.name} ${key} sentence not rendered: ${fleet.sentence}`);
      if (fleet.explain) assert.ok(html.includes('>' + ESC(fleet.explain) + '<'), `${surface.name} ${key} explain not rendered`);
    }
  }
});

test('render half: the action button exists exactly once, enabled, and carries its ids', () => {
  for (const surface of SURFACES) {
    for (const key of Object.keys(M.FLEET_STATES)) {
      const fleet = M.machinesFleetStatus(FS_FIXTURES[key]);
      const html = barFor(key, surface);
      const buttons = html.match(/<button/g) || [];
      // the state's own control, any `also` entry's control, then that ONE shared ×.
      assert.equal(buttons.length, (fleet.action ? 1 : 0) + (fleet.also || []).filter((o) => o.action).length + (fleet.dismissKey ? 1 : 0), `${surface.name} ${key} button count`);
      assert.ok(!/disabled/.test(html), `${surface.name} ${key} renders a disabled control`);
      assert.ok(!/aria-disabled/.test(html), `${surface.name} ${key} renders aria-disabled`);
      if (!fleet.action) continue;
      assert.ok(html.includes('data-fleet-action="' + fleet.action.id + '"'), `${surface.name} ${key} action id`);
      assert.ok(html.includes('>' + fleet.action.label + '</button>'), `${surface.name} ${key} action label`);
      const machineAttr = 'data-machine-id="' + fleet.action.machineId + '"';
      assert.equal(html.includes(machineAttr), !!fleet.action.machineId, `${surface.name} ${key} machine id`);
    }
  }
});

test('fixtures: trust_not_set -> Trust my pool, rotation_waiting -> the catch-up state, expired -> Pair again', () => {
  const untrusted = M.machinesFleetStatus(FS_FIXTURES['FS-7']);
  assert.equal(untrusted.state, 'FS-7');
  assert.deepEqual(untrusted.action, { id: 'trust-pool', label: 'Trust my pool' });

  const waiting = M.machinesFleetStatus(facts({
    rows: [row('box-a')],
    pool: { hasPool: true, problems: ['rotation_waiting'], members: [], secret: { of: 2, converged: 1, waiting: ['box-a'] } },
    selfHub: selfHub({ hub: hubBlock({ observed: { state: 'degraded', ready: false, reason: 'rotation_waiting', observedAt: NOW } }) }),
  }));
  assert.equal(waiting.state, 'FS-6');
  assert.equal(waiting.action, null);

  const expired = M.machinesFleetStatus(facts({
    rows: [row('box-a', { displayName: 'example-laptop-a' })],
    pool: { hasPool: true, problems: ['rotation_window_expired'], members: [], secret: { of: 2, converged: 1, waiting: ['box-a'] } },
  }));
  assert.equal(expired.state, 'FS-5');
  assert.equal(expired.action.id, 'pair-again');
  assert.match(expired.action.label, /^Pair .* again$/);
});

// ── The coordinator switch's own fleet state ────────────────────────
test('the switch state reads the active switch and carries the progress words', () => {
  const fleet = M.machinesFleetStatus(FS_FIXTURES['FS-8']);
  assert.equal(fleet.state, 'FS-8');
  assert.equal(fleet.tone, 'muted');
  assert.equal(fleet.sentence, 'Switching coordinator to box-b');
  assert.equal(fleet.explain, 'Becoming coordinator · 5 changes left · about 20 min');
  assert.deepEqual(fleet.action, { id: 'show-switch', label: 'Show progress' });
});

test('the switch state never buries the pair-again state, and an ABSENT `switch` key keeps today\'s state', () => {
  const broken = facts({
    rows: [row('box-a', { health: 'unreachable', lastSeenAt: NOW - 300000 })],
    selfHub: selfHub({ switch: { phase: 'copying', targetId: 'box-b' } }),
  });
  assert.equal(M.machinesFleetStatus(broken).state, 'FS-5');
  // The feature OFF is a MISSING key, never `null` — `switch: null` is the feature on with no switch.
  assert.equal(M.machinesFleetStatus(facts({ rows: [], selfHub: selfHub({ switch: null }) })).state, 'FS-1');
  assert.equal(M.machinesFleetStatus(facts({ rows: [] })).state, 'FS-1');
  // A finished switch is not "switching".
  assert.equal(M.machinesFleetStatus(facts({ rows: [], selfHub: selfHub({ switch: { phase: 'done', targetId: 'box-b' } }) })).state, 'FS-1');
});

test('show-switch highlights the switch TARGET, or does nothing without one', () => {
  const highlighted = [];
  const card = { scrollIntoView() {}, classList: { add(cls) { highlighted.push(cls); } } };
  const doc = { getElementById: () => ({ querySelector: (sel) => (sel.includes('box-b') ? card : null) }) };
  assert.equal(M.machinesFleetAction({ doc, facts: () => FS_FIXTURES['FS-8'] }, 'show-switch'), true);
  assert.deepEqual(highlighted, [M.MACHINES_FLEET_CLASSES.highlight]);
  assert.equal(M.machinesFleetAction({ doc, facts: () => facts({ rows: [] }) }, 'show-switch'), false);
});

// ── The away-hub banner ───────────────────────────────────────
/** The away fixture, with one override at a time. */
function away(over) {
  return facts(Object.assign({
    rows: [row('hub-2', { displayName: 'Hub Two', health: 'unreachable', lastSeenAt: NOW - 300000 })],
    selfHub: selfHub({ uplink: AWAY_UPLINK }),
  }, over || {}));
}
/** The same fixture with one `selfHub.uplink` field replaced. */
function awayUplink(over) {
  return away({ selfHub: selfHub({ uplink: Object.assign({}, AWAY_UPLINK, over) }) });
}
const LAN_ROW = (id) => row(id, { displayName: id, health: 'reachable', lastProbePath: { kind: 'local_network', url: 'http://192.0.2.9:3456', checkedAt: NOW } });
const COORD_LAN_ROW = row('hub-2', { displayName: 'Hub Two', health: 'reachable', lastProbePath: { kind: 'local_network', url: 'http://192.0.2.5:3456', checkedAt: NOW } });

test('a LINKED uplink with no local-network member is the away state, and the bar links the public origin', () => {
  const fleet = M.machinesFleetStatus(FS_FIXTURES['FS-9']);
  assert.equal(fleet.state, 'FS-9');
  assert.equal(fleet.tone, 'muted');
  assert.equal(fleet.action, null);
  assert.equal(fleet.sentence, "You're away from your machines — open them through Hub Two");
  assert.deepEqual(fleet.link, { href: 'https://hub-two.example:3456', label: 'https://hub-two.example:3456' });
  for (const surface of SURFACES) {
    const html = barFor('FS-9', surface);
    assert.ok(html.includes('<a class="mpc-fleet-link" href="https://hub-two.example:3456" target="_blank" rel="noopener">'),
      `${surface.name}: the bar carries the coordinator's public origin as a link`);
    assert.ok(!html.includes('<button'), `${surface.name}: FS-9 offers no button — the link IS the control`);
  }
});

test('a member reachable on the LOCAL NETWORK suppresses the away state (the fleet is not "away")', () => {
  const fleet = M.machinesFleetStatus(away({
    // A FRESH outage (seen 5 min ago), so the row is still a fleet issue — an unreachable
    // coordinator row that was never seen would now be stale and leave the bar.
    rows: [row('hub-2', { displayName: 'Hub Two', health: 'unreachable', lastSeenAt: NOW - 300000 }), LAN_ROW('box-a')],
  }));
  assert.notEqual(fleet.state, 'FS-9');
  assert.equal(fleet.state, 'FS-5', 'the unreachable coordinator row still reads its own state');
});

test('an unlinked uplink — or none at all — never shows the away state', () => {
  assert.equal(M.machinesFleetStatus(awayUplink({ linked: false })).state, 'FS-5');
  assert.equal(M.machinesFleetStatus(awayUplink({ linked: undefined })).state, 'FS-5');
  // These two rows carry a fresh last-seen, because a row that was NEVER seen is stale now
  // and would not be a fleet issue at all (that case is asserted in the test above).
  assert.equal(M.machinesFleetStatus(facts({ rows: [row('hub-2', { health: 'unreachable', lastSeenAt: NOW - 300000 })] })).state, 'FS-5');
  // `uplink: null` — the key GET /api/machines writes when this Mac runs no armed uplink.
  assert.equal(M.machinesFleetStatus(facts({ rows: [row('hub-2', { health: 'unreachable', lastSeenAt: NOW - 300000 })], selfHub: selfHub({ uplink: null }) })).state, 'FS-5');
});

test('only a LOCAL NETWORK member cancels the away state — the coordinator’s own LAN row does not', () => {
  // The coordinator is reached OVER the uplink, so its own reachability says nothing about being away.
  assert.equal(M.machinesFleetStatus(away({ rows: [COORD_LAN_ROW] })).state, 'FS-9');
  // A row reached through the relay / a forward is not "on your network" either.
  const relay = row('box-a', { displayName: 'Box A', health: 'reachable', lastProbePath: { kind: 'relay', url: 'https://relay.example', checkedAt: NOW } });
  assert.equal(M.machinesFleetStatus(away({ rows: [row('hub-2', { health: 'unreachable' }), relay] })).state, 'FS-9');
  const forward = row('box-b', { displayName: 'Box B', health: 'reachable', lastProbePath: { kind: 'configured_forward', url: 'http://box-b.localhost:3456', checkedAt: NOW } });
  assert.equal(M.machinesFleetStatus(away({ rows: [row('hub-2', { health: 'unreachable' }), forward] })).state, 'FS-9');
});

test('an unknown coordinator name still reads "the coordinator"', () => {
  assert.equal(M.machinesFleetStatus(awayUplink({ coordinatorName: '' })).sentence,
    "You're away from your machines — open them through the coordinator");
});

test('a non-http(s) openUrl renders NO link at all', () => {
  for (const openUrl of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'ftp://hub.example', 'not a url', '', null]) {
    const fleet = M.machinesFleetStatus(awayUplink({ openUrl }));
    assert.equal(fleet.state, 'FS-9', 'the banner itself stands');
    assert.equal(fleet.link, null, `no link for ${String(openUrl)}`);
    const html = M.machinesFleetBarHtml(fleet, M.MACHINES_FLEET_CLASSES);
    assert.equal(html.includes('<a '), false, `no anchor for ${String(openUrl)}`);
    assert.equal(html.includes('javascript:'), false, `no javascript: url for ${String(openUrl)}`);
  }
});

test('the link’s href is the openUrl, HTML-escaped', () => {
  const fleet = M.machinesFleetStatus(awayUplink({ openUrl: 'https://hub.example/?a=1&b="2"' }));
  assert.deepEqual(fleet.link, { href: 'https://hub.example/?a=1&b="2"', label: 'https://hub.example/?a=1&b="2"' });
  const html = M.machinesFleetBarHtml(fleet, M.MACHINES_FLEET_CLASSES);
  assert.ok(html.includes('href="https://hub.example/?a=1&amp;b=&quot;2&quot;"'), html);
});

test('the bar escapes every field it renders', () => {
  const hostile = M.machinesFleetBarHtml({
    state: 'FS-5"><script>x</script>',
    tone: 'bad',
    sentence: '<img src=x onerror=1>',
    explain: '"quoted" & <b>bold</b>',
    action: { id: 'show"><b', label: '<b>Go</b>', machineId: '"><i' },
  }, M.MACHINES_FLEET_CLASSES);
  assert.ok(!hostile.includes('<img'), 'sentence must be escaped');
  assert.ok(!hostile.includes('<b>bold'), 'explain must be escaped');
  assert.ok(!hostile.includes('<script'), 'state must be escaped');
  assert.ok(!hostile.includes('<b>Go</b>'), 'label must be escaped');
  assert.ok(!/data-machine-id="""/.test(hostile), 'machine id must be escaped');
  assert.equal((hostile.match(/<button/g) || []).length, 1);
});

test('a missing/odd fleet object still renders a valid, actionless bar', () => {
  const html = M.machinesFleetBarHtml(null, null);
  assert.match(html, /^<div class="mpc-fleet-bar" data-fleet-state="" data-tone="muted">/);
  assert.ok(!/<button/.test(html));
});

// ── The client sequence: POST adopt-legacy {} -> PUT trust {default:'pool'} -> reload ─────────
function recordingCaps(extra) {
  const calls = [];
  const toasts = [];
  const events = [];
  const caps = Object.assign({
    request(path, init) {
      calls.push({ path, method: init.method, body: init.body });
      events.push('request:' + init.method + ' ' + path);
      return Promise.resolve({ ok: true, results: [] });
    },
    reload() { events.push('reload'); return 'reloaded'; },
    toast(text) { toasts.push(String(text)); },
    facts: () => facts({ rows: [row('box-a', { displayName: 'example-laptop-a' })] }),
  }, extra || {});
  return { caps, calls, toasts, events };
}

test('make-pool: exactly adopt-legacy {} then trust {default:pool}, then ONE reload', async () => {
  const { caps, calls, events } = recordingCaps();
  const node = { textContent: 'Make these a pool', disabled: false, setAttribute() {}, removeAttribute() {} };
  await M.machinesFleetAction(caps, 'make-pool', node, '');
  assert.deepEqual(calls, [
    { path: '/api/pool/adopt-legacy', method: 'POST', body: {} },
    { path: '/api/hub-bridge/trust', method: 'PUT', body: { default: 'pool' } },
  ]);
  assert.deepEqual(events, ['request:POST /api/pool/adopt-legacy', 'request:PUT /api/hub-bridge/trust', 'reload']);
  assert.equal(node.disabled, false, 'the button is restored after the run');
  assert.equal(node.textContent, 'Make these a pool');
});

test('make-pool: the button says what it is doing WHILE it runs, and is the only disabled moment', async () => {
  const { caps } = recordingCaps();
  const seen = [];
  const node = { textContent: 'Make these a pool', disabled: false, setAttribute() {}, removeAttribute() {} };
  const original = caps.request;
  caps.request = (path, init) => { seen.push({ disabled: node.disabled, label: node.textContent }); return original(path, init); };
  const call = M.machinesFleetAction(caps, 'make-pool', node, '');
  assert.equal(node.disabled, true);
  assert.equal(node.textContent, 'Making a pool…');
  await call;
  assert.deepEqual(seen.map((s) => s.label), ['Making a pool…', 'Making a pool…']);
  assert.ok(seen.every((s) => s.disabled === true));
});

test('make-pool: an {adopted:false, code} row becomes ONE plain toast, named from the facts', async () => {
  const { caps, toasts } = recordingCaps();
  caps.request = (path, init) => (init.method === 'POST'
    ? Promise.resolve({ ok: true, results: [{ id: 'box-a', adopted: false, code: 'trust_not_set' }, { id: 'box-b', adopted: true }] })
    : Promise.resolve({ ok: true }));
  const node = { textContent: 'Make these a pool', disabled: false, setAttribute() {}, removeAttribute() {} };
  await M.machinesFleetAction(caps, 'make-pool', node, '');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /^Couldn't add example-laptop-a to the pool — /);
  assert.ok(!/trust_not_set/.test(toasts[0]), `a raw code leaked into the toast: ${toasts[0]}`);
});

test('make-pool: a failed request toasts the plain fallback and re-arms the button', async () => {
  const { caps, toasts } = recordingCaps();
  caps.request = () => Promise.reject({ code: 'pool_adopt_failed' });
  const node = { textContent: 'Make these a pool', disabled: false, setAttribute() {}, removeAttribute() {} };
  const result = await M.machinesFleetAction(caps, 'make-pool', node, '');
  assert.equal(result, false);
  // `pool_adopt_failed` is an explicit map entry now, worded exactly as the phone
  // page's own fallback so desktop and phone read the same — the ONE toast is still plain words.
  assert.deepEqual(toasts, ["Couldn't make the pool"]);
  assert.deepEqual(toasts.filter((text) => /[_]/.test(text)), [], 'never a raw code');
  assert.equal(node.disabled, false);
  assert.equal(node.textContent, 'Make these a pool');
});

test('trust-pool: PUT trust {default:pool} then reload; a failure toasts', async () => {
  const { caps, calls, events } = recordingCaps();
  await M.machinesFleetAction(caps, 'trust-pool', null, '');
  assert.deepEqual(calls, [{ path: '/api/hub-bridge/trust', method: 'PUT', body: { default: 'pool' } }]);
  assert.deepEqual(events, ['request:PUT /api/hub-bridge/trust', 'reload']);

  const failing = recordingCaps();
  failing.caps.request = () => Promise.reject({ code: 'trust_invalid' });
  await M.machinesFleetAction(failing.caps, 'trust-pool', null, '');
  assert.equal(failing.toasts.length, 1);
  assert.ok(!/trust_invalid/.test(failing.toasts[0]));
});

test('add / pair-again / choose-main open the page’s EXISTING controls', () => {
  const opened = [];
  const caps = {
    openAdd: () => { opened.push('add'); return 'add'; },
    openPairCode: () => { opened.push('pair'); return 'pair'; },
    openConfig: (node) => { opened.push('config:' + (node && node.id)); return 'config'; },
  };
  assert.equal(M.machinesFleetAction(caps, 'add', null, ''), 'add');
  assert.equal(M.machinesFleetAction(caps, 'pair-again', null, ''), 'pair');
  assert.equal(M.machinesFleetAction(caps, 'choose-main', { id: 'b1' }, ''), 'config');
  assert.deepEqual(opened, ['add', 'pair', 'config:b1']);
});

// The server step: finish-setup POSTs /api/population-assignment/auto {} and reloads.
test('finish-setup: POST auto {} then ONE reload, no toast on success', async () => {
  const { caps, calls, events, toasts } = recordingCaps();
  caps.request = (path, init) => { calls.push({ path, method: init && init.method, body: init && init.body }); return Promise.resolve({ ok: true, mainMachine: { state: 'assigned', mainMachineId: 'hub-1', forwarded: [] } }); };
  await M.machinesFleetAction(caps, 'finish-setup', { id: 'b2' }, '');
  assert.deepEqual(calls, [{ path: '/api/population-assignment/auto', method: 'POST', body: {} }]);
  assert.deepEqual(toasts, []);
  assert.deepEqual(events.filter((e) => e === 'reload'), ['reload']);
});

test('finish-setup: needs_choice falls back to the existing dialog, never a reload', async () => {
  const opened = [];
  const caps = {
    request: () => Promise.resolve({ ok: true, mainMachine: { state: 'needs_choice' } }),
    openConfig: (node) => { opened.push('config:' + (node && node.id)); return 'config'; },
    reload: () => { opened.push('reload'); return true; },
  };
  assert.equal(await M.machinesFleetAction(caps, 'finish-setup', { id: 'b2' }, ''), 'config');
  assert.deepEqual(opened, ['config:b2']);
});

test('finish-setup: state failed toasts the PLAIN text, never the raw code', async () => {
  const toasts = [];
  const caps = { request: () => Promise.resolve({ ok: true, mainMachine: { state: 'failed', code: 'population_revision_conflict' } }), toast: (t) => toasts.push(String(t)) };
  await M.machinesFleetAction(caps, 'finish-setup', null, '');
  assert.equal(toasts.length, 1);
  assert.doesNotMatch(toasts[0], /population_revision_conflict/);
  assert.match(toasts[0], /reload and try again/i);
});

test('finish-setup: one plain sentence per machine it could not finish on, named', async () => {
  const toasts = [];
  const factsBundle = facts({ rows: [row('box-a', { displayName: 'example-laptop-a' })] });
  const caps = {
    facts: () => factsBundle,
    request: () => Promise.resolve({ ok: true, mainMachine: { state: 'assigned', mainMachineId: 'hub-1', forwarded: [{ targetInstanceId: 'box-a', ok: false, code: 'owner_channel_required' }] } }),
    toast: (t) => toasts.push(String(t)),
    reload: () => true,
  };
  await M.machinesFleetAction(caps, 'finish-setup', null, '');
  assert.equal(toasts.length, 1);
  assert.match(toasts[0], /example-laptop-a/);
  assert.match(toasts[0], /open its CTM page/);
  assert.doesNotMatch(toasts[0], /owner_channel_required/);
});

test('finish-setup: a failed request toasts the plain fallback', async () => {
  const toasts = [];
  const caps = { request: () => Promise.reject({ code: 'machines_unavailable' }), toast: (t) => toasts.push(String(t)) };
  assert.equal(await M.machinesFleetAction(caps, 'finish-setup', null, ''), false);
  assert.equal(toasts.length, 1);
  assert.doesNotMatch(toasts[0], /machines_unavailable/);
});

test('show-machine scrolls the card and adds the surface highlight for 2 s', () => {
  for (const surface of SURFACES) {
    const added = [];
    const timers = [];
    const card = { classList: { add: (c) => added.push(c), remove: (c) => added.push('-' + c) }, scrolled: 0, scrollIntoView() { this.scrolled += 1; } };
    const doc = {
      getElementById: () => null,
      querySelector: (sel) => (sel === '[data-machine-id="box-a"]' ? card : null),
      body: {},
    };
    const caps = { classes: surface.classes, doc, timers: { set: (fn, ms) => { timers.push(ms); fn(); return 1; } } };
    assert.equal(M.machinesFleetAction(caps, 'show-machine', null, 'box-a'), true);
    assert.equal(card.scrolled, 1, `${surface.name} must scroll the card into view`);
    assert.deepEqual(added, [surface.prefix + 'highlight', '-' + surface.prefix + 'highlight']);
    assert.deepEqual(timers, [2000]);
  }
});

test('show-machine reports false when the card is not on the page (never throws)', () => {
  assert.equal(M.machinesFleetAction({ doc: { getElementById: () => null, querySelector: () => null } }, 'show-machine', null, 'gone'), false);
  assert.equal(M.machinesFleetAction({}, 'show-machine', null, 'gone'), false);
});

// ── machinesFleetMount: ONE delegated listener per surface, bound once ────────────────────────────
function clickNode(action, machineId) {
  return {
    getAttribute(name) {
      if (name === 'data-fleet-action') return action;
      if (name === 'data-machine-id') return machineId || null;
      return null;
    },
  };
}

function fakeContainer() {
  const listeners = {};
  return {
    dataset: {},
    listeners,
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    fire(target) { return listeners.click.map((fn) => fn({ target, preventDefault() { this.prevented = true; } })); },
  };
}

test('machinesFleetMount binds ONE click listener, once, and dispatches data-fleet-action', () => {
  const container = fakeContainer();
  const opened = [];
  const caps = { openAdd: () => { opened.push('add'); } };
  assert.equal(M.machinesFleetMount(container, caps), true);
  assert.equal(M.machinesFleetMount(container, caps), false, 'a re-render never double-binds');
  assert.equal(container.listeners.click.length, 1);
  container.fire({ closest: () => null });
  assert.deepEqual(opened, [], 'a click with no fleet action is not ours');
  container.fire({ closest: (sel) => (sel === '[data-fleet-action]' ? clickNode('add') : null) });
  assert.deepEqual(opened, ['add']);
});

test('machinesFleetMount is inert without a DOM (a bare harness renders, then stops)', () => {
  assert.equal(M.machinesFleetMount(null, {}), false);
  assert.equal(M.machinesFleetMount({}, {}), false);
});

// ── the shared facts adapter: both pages keep this state shape, so neither can drift ──────────────
test('machinesFleetFacts reads the page-state shape both pages keep', () => {
  const state = { machines: [row('box-a')], pool: { hasPool: true }, selfHub: selfHub(), selfInstanceId: 'hub-1', selfSettings: { displayName: 'box-c' }, self: { latest: { cpuPct: 5 } } };
  const f = M.machinesFleetFacts(state, NOW);
  assert.equal(f.now, NOW);
  assert.deepEqual(f.pool, { hasPool: true });
  assert.equal(f.rows, state.machines);
  assert.equal(f.selfHub, state.selfHub);
  assert.deepEqual(f.self, { instanceId: 'hub-1', settings: { displayName: 'box-c' }, latest: { cpuPct: 5 } });
  assert.deepEqual(f.pending, {});
  assert.equal(M.machinesFleetFacts(null, 0).rows.length, 0);
});

// ── The ONE pending count, out of the raw `GET /api/hub-bridge/grants` `.pending` rows ──
test('machinesFleetFacts counts the raw accessPending rows — never a page-computed map', () => {
  const rows = [
    { id: 'ask-1', machineId: 'box-a' }, { id: 'ask-2', machineId: 'box-a' },
    { id: 'ask-3', machineId: 'box-b' }, {}, null,
  ];
  const f = M.machinesFleetFacts({ machines: [], accessPending: rows }, NOW);
  assert.deepEqual(f.pending, { 'box-a': 2, 'box-b': 1 }, 'rows without a machineId are not asks against a machine');

  // A page-supplied count map is ignored: the count is the view model's own, so both pages agree.
  const stale = M.machinesFleetFacts({ machines: [], pending: { 'box-a': 9 }, accessPending: [{ machineId: 'box-a' }] }, NOW);
  assert.deepEqual(stale.pending, { 'box-a': 1 }, '`state.pending` must not be read');

  // A missing or non-array `accessPending` (a bare realm, a failed read) is no asks at all.
  assert.deepEqual(M.machinesFleetFacts({ machines: [] }, NOW).pending, {});
  assert.deepEqual(M.machinesFleetFacts({ machines: [], accessPending: null }, NOW).pending, {});
  assert.deepEqual(M.machinesFleetFacts({ machines: [], accessPending: 'nope' }, NOW).pending, {});
});

test('machinesVmPendingCounts skips rows without a string-able machineId', () => {
  assert.deepEqual(M.machinesVmPendingCounts([{ machineId: 'box-a' }, { machineId: 'box-a' }, { machineId: 7 }]), { 'box-a': 2, '7': 1 });
  assert.deepEqual(M.machinesVmPendingCounts([{ machineId: '' }, { machineId: null }, {}, null]), {}, 'an ask is only an ask against a machine');
  assert.deepEqual(M.machinesVmPendingCounts(null), {});
  assert.deepEqual(M.machinesVmPendingCounts(undefined), {});
  assert.deepEqual(M.machinesVmPendingCounts({ length: 1 }), {}, 'only a real array carries rows');
  assert.deepEqual(M.machinesVmPendingCounts('nope'), {});
});

test('machinesFleetFacts counts the BROWSER asks alone and groups the raw rows per machine', () => {
  const rows = [
    { id: 'ask-1', machineId: 'box-a', kind: 'browser', origin: 'https://example.com' },
    { id: 'ask-2', machineId: 'box-a' }, // a read/exec ask — not a browser request
    { id: 'ask-3', machineId: 'box-b', kind: 'browser', origin: 'https://other.test' },
    {}, null,
  ];
  const f = M.machinesFleetFacts({ machines: [], accessPending: rows }, NOW);
  assert.deepEqual(f.pending, { 'box-a': 2, 'box-b': 1 }, 'every ask still counts');
  assert.deepEqual(f.pendingBrowser, { 'box-a': 1, 'box-b': 1 }, 'only the browser asks feed the status line');
  // The region renders the RAW rows (its own router picks the browser ones), grouped by the
  // machine they are asked OF — each card reads its own group and never a shared array.
  assert.deepEqual(Object.keys(f.asks).sort(), ['box-a', 'box-b']);
  assert.deepEqual(f.asks['box-a'].map((r) => r.id), ['ask-1', 'ask-2']);
  // A pair row counts at its TARGET (that is the card the owner answers on).
  const pair = M.machinesFleetFacts({ machines: [], accessPending: [{ machineId: 'box-a->box-b', kind: 'browser' }] }, NOW);
  assert.deepEqual(pair.pendingBrowser, { 'box-b': 1 });
  assert.deepEqual(Object.keys(pair.asks), ['box-b']);
  // A bare realm / failed read is no asks at all.
  assert.deepEqual(M.machinesFleetFacts({ machines: [], accessPending: null }, NOW).pendingBrowser, {});
  assert.deepEqual(M.machinesFleetFacts({ machines: [], accessPending: null }, NOW).asks, {});
});

test('the card status line reports the browser ask — "N browser requests waiting"', () => {
  const box = (overrides) => Object.assign({ instanceId: 'box-a', health: 'reachable' }, overrides || {});
  // Rung 2, above the read/exec rung 2b and the needs-you rung 3: a browser ask is what the owner
  // answers from the card itself, so it is the line the header reads.
  assert.deepEqual(M.machinesCardStatus(box({ stats: { checkedAt: NOW, sample: { tasks: { needsYou: 3 } } } }), { now: NOW, pendingBrowser: { 'box-a': 1 } }),
    { text: '1 browser request waiting', tone: 'warn', section: '' });
  assert.equal(M.machinesCardStatus(box(), { now: NOW, pendingBrowser: { 'box-a': 2 } }).text, '2 browser requests waiting');
  // A read/exec ask keeps its own line, and the count is per machine.
  assert.equal(M.machinesCardStatus(box(), { now: NOW, pendingBrowser: { 'box-b': 1 }, pending: { 'box-a': 1 } }).text,
    'Wants to use this computer — review in Access');
  assert.equal(M.machinesCardStatus(box(), { now: NOW }).text, 'Online · seen just now', 'no browser ask, no line');
});

test('the card carries its own pending asks, and This Mac carries its own group', () => {
  const rows = [
    { id: 'ask-1', machineId: 'box-a', kind: 'browser', origin: 'https://example.com' },
    { id: 'ask-2', machineId: 'hub-1', kind: 'browser', origin: 'https://example.com' },
  ];
  const view = M.machinesViewModel(M.machinesFleetFacts({ machines: [row('box-a')], self: { instanceId: 'hub-1' }, selfInstanceId: 'hub-1', accessPending: rows }, NOW));
  const self = view.cards[0];
  const member = view.cards[1];
  assert.deepEqual(member.asks.map((r) => r.id), ['ask-1']);
  assert.deepEqual(self.asks.map((r) => r.id), ['ask-2'], 'This Mac reads its own group by its own id');
  assert.equal(member.status.text, '1 browser request waiting');
  // The member card's ask keeps the raw row, so the region can render the sentence and the
  // identity line without a second read.
  assert.equal(member.asks[0].machineId, 'box-a');
});

test('machinesVmPendingCounts counts a pair-keyed ask under its TARGET', () => {
  // The hub bridge keys a relay ask by the PAIR (`<caller>-><target>`), so 'A->B' is an ask against B.
  assert.deepEqual(M.machinesVmPendingCounts([{ machineId: 'A->B' }, { machineId: 'B' }, {}]), { B: 2 });
  assert.deepEqual(M.machinesVmPendingCounts([{ machineId: 'A->B->C' }]), { C: 1 }, 'the LAST `->` names the target');
  assert.deepEqual(M.machinesVmPendingCounts([{ machineId: 'A->' }]), {}, 'an empty target is not a machine');
  assert.deepEqual(M.machinesVmPendingCounts([{ machineId: 'A->B' }]), { B: 1 }, 'the pair id itself is never a key');
});

test('machinesPendingSignature is a stable string — key order never matters, nothing pending is ""', () => {
  assert.equal(M.machinesPendingSignature([{ machineId: 'box-b' }, { machineId: 'box-a' }, { machineId: 'box-a' }]), 'box-a:2,box-b:1');
  assert.equal(M.machinesPendingSignature([{ machineId: 'box-a' }, { machineId: 'box-a' }, { machineId: 'box-b' }]), 'box-a:2,box-b:1',
    'the same asks in another order sign the same');
  assert.equal(M.machinesPendingSignature([{ machineId: 'box-b' }]), 'box-b:1');
  assert.equal(M.machinesPendingSignature([]), '');
  assert.equal(M.machinesPendingSignature(null), '');
  assert.equal(M.machinesPendingSignature([{}, null]), '', 'rows that are not asks do not sign anything');
});

// The trio rides public/js/machine-access-shared.js, loaded AFTER the view model, so
// the view model resolves it at CALL time. A realm that runs both scripts counts asks exactly as
// before; the view model ALONE — no host to reach — still builds its facts, with `pending` empty, the
// three export keys still functions, and nothing thrown.
test('the moved pending trio is read through the host, and degrades to no asks without it', () => {
  const page = {};
  page.window = page;
  page.globalThis = page;
  const ctx = vm.createContext(page);
  // The host loads AFTER the view model — public/index.html's own order (the trio used to
  // come first, in its own script).
  for (const src of [HUB_BRIDGE_SRC, POOL_SRC, VM_SRC, ACCESS_SRC]) vm.runInContext(src, ctx, { filename: 'machine-access-shared.js' });
  const plain = (value) => JSON.parse(JSON.stringify(value)); // realm objects carry the realm's prototype
  assert.deepEqual(plain(page.MACHINES_VIEW_MODEL.machinesVmPendingCounts([{ machineId: 'box-a' }, { machineId: 'box-a' }, { machineId: 7 }])),
    { 'box-a': 2, '7': 1 }, 'the realm the page builds counts asks as it always did');
  assert.equal(typeof page.machinesPaintPending, 'function', 'the phone app still calls the bare global');
  const facts = page.MACHINES_VIEW_MODEL.machinesFleetFacts({ machines: [], accessPending: [{ machineId: 'box-b' }, { machineId: 'box-b' }] }, NOW);
  assert.deepEqual(plain(facts.pending), { 'box-b': 2 }, 'the view model counts through the host');

  // The pending host absent (a bare Node realm): every read of it degrades — `pending` is {}, the three
  // export keys stay callable functions, nothing throws. The view model's OWN siblings — the
  // switch half and the replicas half its guarded require reaches — are present, exactly as Node resolves
  // them; the helpers and the moved names then bind as they do in a real process.
  const bareModule = { exports: {} };
  const bare = vm.createContext({
    module: bareModule,
    require: (id) => {
      if (id === './machines-switch-view.js') return SWITCH_VIEW;
      if (id === './machines-replicas-view.js') return REPLICAS_VIEW;
      throw new Error('no siblings here');
    },
  });
  vm.runInContext(VM_SRC, bare, { filename: 'machines-view-model.js' });
  const alone = bareModule.exports;
  assert.deepEqual(Object.keys(alone).sort(), Object.keys(M).sort(), 'the keys are the same with the host absent');
  for (const name of ['machinesVmPendingCounts', 'machinesPendingSignature', 'machinesPaintPending']) {
    assert.equal(typeof alone[name], 'function', name + ' stays a function with the host absent');
  }
  assert.deepEqual(plain(alone.machinesVmPendingCounts([{ machineId: 'box-b' }])), {}, 'unresolved counts is an empty map');
  assert.equal(alone.machinesPendingSignature([{ machineId: 'box-b' }]), undefined, 'unresolved signature is undefined');
  assert.equal(alone.machinesPaintPending({}, [], () => {}), undefined, 'unresolved paint is undefined');
  assert.deepEqual(plain(alone.machinesFleetFacts({ machines: [], accessPending: [{ machineId: 'box-b' }] }, NOW).pending), {});
  assert.equal(plain(alone.machinesViewModel({ machines: [] })).cards.length > 0, true, 'the model still builds its cards');
});

// ---- folded from machines-view-model-stranded.test.js (test-file-count ceiling) ----

{
'use strict';

// The "stranded rung" of the machine card's status ladder — commits this box holds that never reached
// origin. The hub's fleet row carries `fleet.stranded = { count, oldestAgeMs }` (lib/fleet-hub.js
// fleetRowFor); the view model turns count > 0 older than MACHINES_VM_STRANDED_WARN_MS (2 h) into one
// warn line on the card's Details section. Everything else falls through to the ladder below it.
//
// The rows are built exactly like tests/machines-view-model.test.js's own row() helper — reachable,
// no pending ask, no sessions needing the owner, no signed-out agent — so rungs 1-4 and 6/6b stay
// quiet and each case reads the rung under test rather than an earlier one.

const test = require('node:test');
const assert = require('node:assert/strict');

const M = require('../public/js/machines-view-model.js');

const NOW = 1750000000000;
const HOUR = 3600000;

function row(id, extra) {
  return Object.assign({ instanceId: id, displayName: id, health: 'reachable' }, extra || {});
}

/** A row whose fleet block carries ONLY the stranded summary (no reason, so rung 5 stays silent). */
function strandedRow(id, stranded) {
  return row(id, { fleet: { stranded: stranded } });
}

const ONLINE = { text: 'Online · seen just now', tone: 'ok', section: '' };

// ── the rung fires: count > 0 AND older than the 2 h window ───────────────────────────────────────
test('3 commits held 5 h read one warn Details line', () => {
  const out = M.machinesCardStatus(strandedRow('box-a', { count: 3, oldestAgeMs: 5 * HOUR }), { now: NOW });
  assert.deepEqual(out, { text: '3 commits not on origin for 5h', tone: 'warn', section: 'details' });
});

test('a single commit reads singular', () => {
  const out = M.machinesCardStatus(strandedRow('box-a', { count: 1, oldestAgeMs: 3 * HOUR }), { now: NOW });
  assert.deepEqual(out, { text: '1 commit not on origin for 3h', tone: 'warn', section: 'details' });
});

test('the age is floor(hours), not a rounded one', () => {
  const out = M.machinesCardStatus(strandedRow('box-a', { count: 2, oldestAgeMs: 5 * HOUR + 59 * 60000 }), { now: NOW });
  assert.equal(out.text, '2 commits not on origin for 5h');
});

test('the window is strictly greater — 2 h exactly is still online', () => {
  assert.deepEqual(M.machinesCardStatus(strandedRow('box-a', { count: 4, oldestAgeMs: 2 * HOUR }), { now: NOW }), ONLINE);
  assert.equal(
    M.machinesCardStatus(strandedRow('box-a', { count: 4, oldestAgeMs: 2 * HOUR + 1 }), { now: NOW }).text,
    '4 commits not on origin for 2h');
});

// ── the rung falls through: too young, nothing held, unknown ──────────────────────────────────────
test('count > 0 inside the 2 h window falls through to Online', () => {
  assert.deepEqual(M.machinesCardStatus(strandedRow('box-a', { count: 3, oldestAgeMs: 1 * HOUR }), { now: NOW }), ONLINE);
});

test('count 0 — and count 0 with a stale age — falls through', () => {
  assert.deepEqual(M.machinesCardStatus(strandedRow('box-a', { count: 0, oldestAgeMs: 9 * HOUR }), { now: NOW }), ONLINE);
  assert.deepEqual(M.machinesCardStatus(strandedRow('box-a', { count: 0, oldestAgeMs: 0 }), { now: NOW }), ONLINE);
});

test('stranded null, stranded non-record, or no fleet block at all falls through', () => {
  assert.deepEqual(M.machinesCardStatus(strandedRow('box-a', null), { now: NOW }), ONLINE);
  assert.deepEqual(M.machinesCardStatus(strandedRow('box-a', '3 commits'), { now: NOW }), ONLINE);
  assert.deepEqual(M.machinesCardStatus(row('box-a'), { now: NOW }), ONLINE);
  assert.deepEqual(M.machinesCardStatus(row('box-a', { fleet: {} }), { now: NOW }), ONLINE);
  assert.deepEqual(M.machinesCardStatus(row('box-a', { fleet: 'not a record' }), { now: NOW }), ONLINE);
});

test('an unreadable count or age is unknown, never a fabricated line', () => {
  // machinesVmNum() answers 0 for anything not numeric — null, undefined, '', NaN and a bare word.
  assert.deepEqual(M.machinesCardStatus(strandedRow('box-a', {}), { now: NOW }), ONLINE);
  assert.deepEqual(M.machinesCardStatus(strandedRow('box-a', { count: null, oldestAgeMs: null }), { now: NOW }), ONLINE);
  assert.deepEqual(M.machinesCardStatus(strandedRow('box-a', { count: 3, oldestAgeMs: null }), { now: NOW }), ONLINE);
  assert.deepEqual(M.machinesCardStatus(strandedRow('box-a', { count: 3, oldestAgeMs: 'ages ago' }), { now: NOW }), ONLINE);
});

test('numeric strings from JSON are read as numbers', () => {
  const out = M.machinesCardStatus(strandedRow('box-a', { count: '3', oldestAgeMs: String(5 * HOUR) }), { now: NOW });
  assert.deepEqual(out, { text: '3 commits not on origin for 5h', tone: 'warn', section: 'details' });
});

// ── precedence: an earlier rung still wins ────────────────────────────────────────────────────────
test('a warn fleet line (rung 5) outranks the stranded line (rung 5b)', () => {
  // `already_attempted` with a timeout verdict is machineFleetLine's warn tone (machine-pool-shared.js
  // machineFleetVerdictLine), and the same row carries a stranded summary that would fire on its own.
  const both = row('box-a', {
    fleet: { reason: 'already_attempted', lastVerdict: { verdict: 'timeout' }, stranded: { count: 3, oldestAgeMs: 5 * HOUR } },
  });
  assert.deepEqual(M.machinesCardStatus(both, { now: NOW }), { text: 'Update timed out', tone: 'warn', section: 'details' });
  // The rung 5b line is what the SAME row reads once the fleet update is no longer failing.
  assert.equal(M.machinesCardStatus(strandedRow('box-a', { count: 3, oldestAgeMs: 5 * HOUR }), { now: NOW }).text,
    '3 commits not on origin for 5h');
});

test('rungs 1-3 also keep precedence over the stranded line', () => {
  const unreachable = row('box-a', { health: 'offline', fleet: { stranded: { count: 3, oldestAgeMs: 5 * HOUR } } });
  assert.match(M.machinesCardStatus(unreachable, { now: NOW }).text, /^Not reachable/);
  const pending = row('box-a', { fleet: { stranded: { count: 3, oldestAgeMs: 5 * HOUR } } });
  assert.equal(M.machinesCardStatus(pending, { now: NOW, pending: { 'box-a': 1 } }).text, 'Wants to use this computer — review in Access');
  const needsYou = row('box-a', {
    stats: { sample: { tasks: { needsYou: 2 } } },
    fleet: { stranded: { count: 3, oldestAgeMs: 5 * HOUR } },
  });
  assert.equal(M.machinesCardStatus(needsYou, { now: NOW }).text, '2 sessions need you');
});

test('the stranded line is {text, tone, section} with the warn tone', () => {
  const out = M.machinesCardStatus(strandedRow('box-a', { count: 2, oldestAgeMs: 4 * HOUR }), { now: NOW });
  assert.deepEqual(Object.keys(out).sort(), ['section', 'text', 'tone']);
  assert.equal(out.tone, 'warn');
  assert.equal(out.section, 'details');
  // The module's own rule: the visible text carries no raw code, sha or script path.
  assert.doesNotMatch(out.text, /\b[a-z]+(_[a-z0-9]+)+\b|[0-9a-f]{7}|bin\//);
});
}
