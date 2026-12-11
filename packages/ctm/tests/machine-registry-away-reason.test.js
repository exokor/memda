'use strict';

// @test-inputs: ../lib/machine-registry.js ../public/js/machines-view-model.js ../public/js/machines-switch-view.js ../public/js/machine-access-shared.js ../public/js/machine-pool-shared.js ../public/js/machine-hub-presenter.js ../public/js/machine-hub-switch-words.js ../public/js/machines-card-html.js ../lib/machine-registry/

// The truth table of
// `machineAwayReason(machine, deps)` — why an UNREACHABLE box whose every dial URL is local-only
// cannot be reached from here, keyed on the one fact this hub can read for itself: whether the away
// path's hub side installed `~/.config/ctm-away-path/proxy.sh` (tools/away-path.sh cmd_install_hub).
//
// Unit tier, clock-free and network-free: the health walk is driven by an injected clock and an
// injected fetch (the same shape tests-integration/machine-registry.test.js uses), and the hub's ONE
// away-path read is aimed at a mkdtemp'd $HOME this file owns — `os.homedir()` honours $HOME on
// POSIX — so the read is real, bounded, and never touches the developer's own config.
//
// The browser-run half (the card renders this copy in a real browser on a /ctm-dev instance) is the lead's; what is
// pinned here is the unit half plus the client half's exact copy, which is the only automated guard
// that the strings still match the shipped copy.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const machines = require('../lib/machine-registry');
const { machineAwayReason } = machines;

const T0 = 1_750_000_000_000; // a fixed hub clock; never Date.now()

// The two all-local dial lists the cases name: a loopback forward and a `.localhost` box name.
const LOCAL_URLS = ['http://127.0.0.1:3556', 'http://box-a.localhost:3556'];

let tmpHome = '';
let savedHome;

// --- the hub's own away-path read (one per sweep) ----------------------------------------------

test.before(() => {
  machines._resetMachineRegistryStateForTests();
  // $HOME is set inside the test lifecycle (never at module top level) and restored in after().
  savedHome = process.env.HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-away-reason-unit-'));
  process.env.HOME = tmpHome;
});

test.after(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

function proxyShPath() {
  return path.join(tmpHome, '.config', 'ctm-away-path', 'proxy.sh');
}

function setProxySh(present) {
  if (!present) {
    fs.rmSync(proxyShPath(), { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(proxyShPath()), { recursive: true });
  fs.writeFileSync(proxyShPath(), '#!/bin/sh\nexit 0\n');
}

// --- fakes -------------------------------------------------------------------------------------

/** In-memory stand-in for db.js's machine owner functions (writes land through dispatchOwnerMutation). */
function createFakeDb(seed = []) {
  const rows = new Map(seed.map((row) => [row.instanceId, { ...row }]));
  return {
    listMachineRows: () => [...rows.values()].map((row) => ({ ...row })),
    recordMachineProbe(instanceId, patch) {
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: String(patch.health || row.health),
        healthDetail: String(patch.healthDetail || ''),
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
      });
      return 1;
    },
    upsertMachineRow: () => 1,
  };
}

/** Every dial throws: the box is unreachable from this hub (the silent-box case). */
async function unreachableFetch() {
  throw new Error('ECONNREFUSED');
}

/** A row the hub HAS seen (`lastSeenAt` older than the 60 s rule), so one missed probe already reads unreachable. */
function row(extra = {}) {
  return {
    instanceId: 'box-1', displayName: 'box', url: '', urls: [], memdaUrl: '',
    enabled: 1, health: 'unreachable', healthDetail: '', lastSeenAt: T0 - 120_000,
    ...extra,
  };
}

/** The reason for a row, with the hub's away path forced present/absent (never read from disk). */
function reasonFor(extra, awayPathProxyExists) {
  return machineAwayReason(row(extra), { awayPathProxyExists });
}

// --- The two reasons ------------------------------------------------------------

test('unreachable + every dial URL local-only + no away path on this hub -> no_away_path', () => {
  assert.equal(reasonFor({ urls: LOCAL_URLS }, false), 'no_away_path');
  // The legacy shape (no roster, a single pinned `url`) reads exactly the same way.
  assert.equal(reasonFor({ url: 'http://127.0.0.1:3556' }, false), 'no_away_path');
});

test('the same row with the hub-side proxy.sh installed -> away_path_down', () => {
  assert.equal(reasonFor({ urls: LOCAL_URLS }, true), 'away_path_down');
  assert.equal(reasonFor({ url: 'http://127.0.0.1:3556' }, true), 'away_path_down');
});

// --- Everything the hub cannot speak for reads null ------------------------------------

test('a reachable box, a box with one public URL, and a row with no dial URL -> null', () => {
  assert.equal(reasonFor({ health: 'reachable', urls: LOCAL_URLS }, false), null);
  assert.equal(reasonFor({ health: 'reachable', urls: LOCAL_URLS }, true), null);
  // Unknown != Dead: the other health states are not "unreachable" either.
  for (const health of ['unknown', 'unhealthy', '']) {
    assert.equal(reasonFor({ health, urls: LOCAL_URLS }, false), null, `health=${health}`);
  }
  // ONE reachable-from-anywhere URL is enough: that box has a dial path the hub did not fail to find.
  assert.equal(reasonFor({ url: 'https://example.com' }, false), null);
  assert.equal(reasonFor({ urls: [...LOCAL_URLS, 'https://example.com'] }, false), null);
  // A public URL FIRST, a local one second — order never matters.
  assert.equal(reasonFor({ urls: ['https://example.com', ...LOCAL_URLS] }, true), null);
  // Nothing to dial at all (a seeded row with a blank url) is not a claim we can make.
  assert.equal(reasonFor({ url: '' }, false), null);
  assert.equal(machineAwayReason({}, { awayPathProxyExists: false }), null);
  assert.equal(machineAwayReason(undefined, { awayPathProxyExists: false }), null);
});

// --- the local-only boundaries ----------------------------------------------------------------

test('local-only boundaries: RFC 1918 edges, loopback, IPv6 and .local/.localhost', () => {
  const cases = [
    // [url, expected reason with no proxy]
    ['http://127.0.0.1:3556', 'no_away_path'],
    ['http://127.255.255.254:3556', 'no_away_path'],
    ['http://10.0.0.2:3556', 'no_away_path'],
    ['http://172.16.0.2:3556', 'no_away_path'],
    ['http://172.31.255.255:3556', 'no_away_path'],
    ['http://192.168.0.2:3556', 'no_away_path'],
    ['http://localhost:3556', 'no_away_path'],
    ['http://box-a.localhost:3556', 'no_away_path'],
    ['http://box-a.local:3556', 'no_away_path'],
    ['http://[::1]:3456', 'no_away_path'],
    ['http://[fc00::1]:3456', 'no_away_path'],
    ['http://[fd12:3456::1]:3456', 'no_away_path'],
    ['http://[fe80::1]:3456', 'no_away_path'],
    // NOT local-only, and each one must fall through to null.
    ['http://172.32.0.1:3556', null],
    ['http://172.15.255.255:3556', null],
    ['http://11.0.0.1:3556', null],
    ['http://192.169.0.1:3556', null],
    ['http://128.0.0.1:3556', null],
    ['http://[fec0::1]:3456', null],
    ['http://[2001:db8::1]:3456', null],
    ['https://example.com', null],
    ['http://box.example.com:3556', null],
    ['http://not-a-url', null],
    ['http://127.0.0.256:3556', null],
  ];
  for (const [url, expected] of cases) {
    assert.equal(reasonFor({ url }, false), expected, url);
  }
});

test('an unparsable dial URL is never local-only, and never masks a parsible local one', () => {
  // The conservative answer: we do not know whether the address is reachable from away, so the card
  // stays silent rather than claiming an away-path problem.
  assert.equal(reasonFor({ urls: ['not a url at all'] }, false), null);
  assert.equal(reasonFor({ urls: ['http://127.0.0.1:3556', 'not a url'] }, false), null);
});

// --- the hub's read, off the request path ------------------------------------------------------

test('before any sweep the hub does not know: awayReason is null (never a filesystem read)', () => {
  machines._resetMachineRegistryStateForTests();
  setProxySh(true); // present on disk — and still not consulted, because no sweep has run
  const db = createFakeDb([row({ health: 'unreachable', urls: LOCAL_URLS })]);
  assert.equal(machines.listMachines({ db }).machines[0].awayReason, null);
  assert.equal(machineAwayReason(row({ health: 'unreachable', urls: LOCAL_URLS }), {}), null);
});

test('after a sweep with ~/.config/ctm-away-path/proxy.sh present -> away_path_down', async () => {
  machines._resetMachineRegistryStateForTests();
  setProxySh(true);
  const db = createFakeDb([row({ urls: LOCAL_URLS, health: 'reachable' })]);
  const sweep = await machines.probeMachinesOnce({ fetchImpl: unreachableFetch }, { db, now: () => T0 });
  assert.equal(sweep.unreachable, 1, 'the sweep recorded the silence');
  const view = machines.listMachines({ db }).machines[0];
  assert.equal(view.health, 'unreachable');
  assert.equal(view.awayReason, 'away_path_down');
});

test('after a sweep with no proxy.sh on this hub -> no_away_path', async () => {
  machines._resetMachineRegistryStateForTests();
  setProxySh(false);
  const db = createFakeDb([row({ urls: LOCAL_URLS, health: 'reachable' })]);
  const sweep = await machines.probeMachinesOnce({ fetchImpl: unreachableFetch }, { db, now: () => T0 });
  assert.equal(sweep.unreachable, 1, 'the sweep recorded the silence');
  const view = machines.listMachines({ db }).machines[0];
  assert.equal(view.health, 'unreachable');
  assert.equal(view.awayReason, 'no_away_path');
});

test('an injected verdict wins over the disk, in the sweep and in the view', async () => {
  machines._resetMachineRegistryStateForTests();
  setProxySh(true); // present, but the caller says otherwise: no filesystem answer is used
  const db = createFakeDb([row({ urls: LOCAL_URLS, health: 'reachable' })]);
  await machines.probeMachinesOnce(
    { fetchImpl: unreachableFetch },
    { db, now: () => T0, awayPathProxyExists: false },
  );
  const view = machines.listMachines({ db, awayPathProxyExists: false }).machines[0];
  assert.equal(view.health, 'unreachable');
  assert.equal(view.awayReason, 'no_away_path');
});

// --- the view the Machines page renders --------------------------------------------------------

test('_machineView / listMachines carries awayReason, and every other row field is untouched', () => {
  machines._resetMachineRegistryStateForTests(); // the sweep tests above leave hubNetworkSuspect set
  const db = {
    listMachineRows: () => [
      row({ instanceId: 'box-local', urls: LOCAL_URLS, health: 'unreachable' }),
      row({ instanceId: 'box-public', url: 'https://example.com', health: 'unreachable' }),
      row({ instanceId: 'box-up', url: 'http://127.0.0.1:3556', health: 'reachable' }),
    ],
  };
  const view = machines.listMachines({ db, awayPathProxyExists: false });
  assert.deepEqual(view.machines.map((m) => m.awayReason), ['no_away_path', null, null]);
  // The view's own health/url/urls are what the reason was derived from — the card renders the same
  // object it was computed on.
  assert.equal(view.machines[0].health, 'unreachable');
  assert.deepEqual(view.machines[0].urls, LOCAL_URLS);
  assert.equal(view.machines[0].visible, false);
  assert.equal(view.hubNetworkSuspect, false);
});

// --- the client half ships the exact copy ------------------------------------------------------

// Moved the card markup into the view model: machinesCardAwayNoteHtml (public/js/
// machines-view-model.js) is where the away note is drawn now. It is a top-level
// classic-script declaration, so it lands as a global in a browser-shaped vm realm built exactly the
// way public/index.html (and tests/machines-view-model.test.js) load the three scripts. The old test
// source-grepped the copy out of machines-page.js; this calls the shipped function and asserts what it
// EMITS — the two reasons branch, the copy is exact, it is escaped through the module's own helper,
// and the note carries its own class hook.
const POOL_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'machine-pool-shared.js'), 'utf8');
// The pool module's own 1500-line split: the hub-bridge access surface, loaded by the pages first.
const HUB_BRIDGE_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'machine-pool-hub-bridge.js'), 'utf8');
const HUB_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'machine-hub-presenter.js'), 'utf8');
// The pending trio is folded into public/js/machine-access-shared.js now, loaded AFTER
// the view model exactly as public/index.html loads it, and the view model resolves it at call time.
const ACCESS_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'machine-access-shared.js'), 'utf8');
const VIEW_MODEL_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'machines-view-model.js'), 'utf8');
// machinesCardAwayNoteHtml moved verbatim into
// public/js/machines-card-html.js, which index.html loads IMMEDIATELY AFTER the view model.
const CARD_HTML_SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'machines-card-html.js'), 'utf8');

function loadViewModelRealm() {
  const sandbox = {};
  vm.createContext(sandbox);
  for (const src of [HUB_BRIDGE_SRC, POOL_SRC, VIEW_MODEL_SRC, CARD_HTML_SRC, ACCESS_SRC, HUB_SRC]) vm.runInContext(src, sandbox, { filename: 'machines-view-model.js' });
  return sandbox;
}

test('the Machines card ships the exact away-path copy (the browser run covers it)', () => {
  const realm = loadViewModelRealm();
  assert.equal(typeof realm.machinesCardAwayNoteHtml, 'function', 'the away note lives in the view model');

  // The copy names the problem in plain words and never a script path.
  const NO_AWAY_PATH = 'Not reachable away from home — no away path is set up on the hub yet.';
  const AWAY_PATH_DOWN = 'Not reachable — the away path is set up, but this machine’s tunnel or forward is down.';
  const note = (text) => '<div class="mpc-note mpc-away-note" data-el="B9">' + text + '</div>';

  assert.equal(realm.machinesCardAwayNoteHtml({ awayReason: 'no_away_path' }), note(NO_AWAY_PATH),
    'no_away_path ships the exact copy');
  assert.equal(realm.machinesCardAwayNoteHtml({ awayReason: 'away_path_down' }), note(AWAY_PATH_DOWN),
    'away_path_down ships its own copy');

  // Only the two known reasons draw a note; every other machine renders nothing at all.
  for (const machine of [{ awayReason: 'something_else' }, { awayReason: null }, { awayReason: '' }, {}, null, undefined]) {
    assert.equal(realm.machinesCardAwayNoteHtml(machine), '', 'only the two known reasons draw a note');
  }

  // The note carries its own class hook, and no script path ever reaches the visible text.
  for (const html of [realm.machinesCardAwayNoteHtml({ awayReason: 'no_away_path' }), realm.machinesCardAwayNoteHtml({ awayReason: 'away_path_down' })]) {
    assert.match(html, /class="mpc-note mpc-away-note"/, 'the note element has its own class hook');
    assert.doesNotMatch(html, /bin\//, 'no script path in the visible text');
  }

  // The copy is escaped through the module's own helper, never interpolated raw: the realm's escaper
  // is what the emitted text goes through, so replacing it changes the bytes inside the note.
  const withMarkerEscaper = loadViewModelRealm();
  withMarkerEscaper.machineEscape = (value) => '«' + value + '»';
  // The class comes from the surface's class table (desktop or phone), so it is escaped too.
  assert.equal(withMarkerEscaper.machinesCardAwayNoteHtml({ awayReason: 'no_away_path' }),
    '<div class="«mpc-note mpc-away-note»" data-el="B9">«' + NO_AWAY_PATH + '»</div>',
    'the no_away_path copy is escaped through the shared helper');
});
