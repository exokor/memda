// @test-inputs: ../lib/pool-routes.js ../lib/machine-access-status.js ../lib/api/machines.js ../lib/api/hub-role.js ../public/js/machine-access-shared.js
'use strict';

// Unit tier.
//
// Four facts, one file:
//   1. lib/machine-access-status.js `lastProbePath.lanSince`: since when has the row's own private-LAN
//      https address been the ONE that answers? A LAN https answer starts the clock; a LAN https answer
//      that follows another LAN https answer keeps it; ANY other answering url resets it to 0; a reach
//      probe (an ephemeral loopback egress port) is 0.
//   2. lib/pool-routes.js `forwardUnused`: the ssh forward this machine installed is no longer needed
//      after 24 h of LAN answers — and it is a PURE read: no clock of its own, no write, ever.
//   3. lib/pool-routes.js `lanListenerUnreachable`: the row advertised a pinned LAN listener and the url
//      that answered was not it.
//   4. the machines row + the card + the owner-channel call render/thread those facts, and the path
//      sentence for an https local_network probe is exactly "On your network — direct, encrypted".
//
// No sleeps, no real ports, every clock injected, and every address assembled at runtime (no private
// IPv4 literal in this file, per the repo's test hygiene rules).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const accessStatus = require('../lib/machine-access-status');
const poolRoutes = require('../lib/pool-routes');
const machinesApi = require('../lib/api/machines');
const hubRoleApi = require('../lib/api/hub-role');
const accessShared = require('../public/js/machine-access-shared');

const HOUR = 60 * 60 * 1000;
const T0 = 1_700_000_000_000;
// Assembled at runtime: a private (RFC1918) address this process never dials.
const LAN_HOST = ['192', '168', '0', '5'].join('.');
const LAN_URL = `https://${LAN_HOST}:3466`;
const OTHER_LAN_HOST = ['192', '168', '0', '9'].join('.');
const OTHER_LAN_URL = `https://${OTHER_LAN_HOST}:3466`;
const PUBLIC_URL = ['https://box', 'example.test:3556'].join('.');
const FORWARD_HOST = ['10', '0', '0', '7'].join('.');
const FORWARD_URL = `https://${FORWARD_HOST}:3466`;
const FINGERPRINT = 'ab'.repeat(32);

/** The probe path `lib/machine-access-status.js` projects for one instance. */
function probePathFor(id, now) {
  const view = accessStatus.viewFields(id, { now });
  return view.lastProbePath;
}

/** A routes object in the `{ routes: {...} }` shape `lib/pool-routes.js` accepts. */
function routesWith(id, url) {
  return { v: 1, routes: { [id]: { kind: 'forward', url } } };
}

// ── 1/2. lanSince + forwardUnused ----------------------------------------------------------------

test('a LAN https answer starts lanSince at that probe, and a later LAN https answer keeps it', async () => {
  accessStatus._resetAccessStatusStateForTests();
  await accessStatus.noteProbe('box-1', LAN_URL, { now: T0 });
  assert.deepEqual(probePathFor('box-1', T0), {
    kind: 'local_network', url: LAN_URL, checkedAt: T0, lanSince: T0,
  });

  // 23 h later the SAME address answered again: the clock is the FIRST of the run, not this probe.
  await accessStatus.noteProbe('box-1', LAN_URL, { now: T0 + 23 * HOUR });
  assert.equal(probePathFor('box-1', T0 + 23 * HOUR).lanSince, T0, 'the clock is kept while the LAN url keeps answering');

  // A DIFFERENT LAN https address of the same row is the same KIND of answer ("the previous
  // recorded url was ALSO such a url"), so the run continues — the LAN path never stopped answering.
  await accessStatus.noteProbe('box-2', LAN_URL, { now: T0 });
  await accessStatus.noteProbe('box-2', OTHER_LAN_URL, { now: T0 + HOUR });
  assert.equal(probePathFor('box-2', T0 + HOUR).lanSince, T0, 'another LAN https address keeps the run');

  // A probe with NO answering url observes no address, so it says nothing and changes nothing.
  await accessStatus.noteProbe('box-1', '', { now: T0 + 24 * HOUR });
  assert.equal(probePathFor('box-1', T0 + 24 * HOUR).lanSince, T0, 'no answering url keeps the clock');
  assert.equal(probePathFor('box-1', T0 + 24 * HOUR).url, LAN_URL, 'and keeps the last answering url');
});

test('any non-LAN answering url resets lanSince to 0, and a reach probe never sets one', async () => {
  accessStatus._resetAccessStatusStateForTests();
  await accessStatus.noteProbe('box-1', LAN_URL, { now: T0 });
  assert.equal(probePathFor('box-1', T0).lanSince, T0);

  // A loopback forward (someone's configured SSH tunnel) is not the LAN address.
  const forwardUrl = `http://127.0.0.1:3556`;
  await accessStatus.noteProbe('box-1', forwardUrl, { now: T0 + HOUR });
  assert.equal(probePathFor('box-1', T0 + HOUR).lanSince, 0, 'a configured forward resets the clock');
  assert.equal(probePathFor('box-1', T0 + HOUR).kind, 'configured_forward');

  // Back on the LAN address: the clock restarts at THIS probe (the previous run was broken).
  await accessStatus.noteProbe('box-1', LAN_URL, { now: T0 + 2 * HOUR });
  assert.equal(probePathFor('box-1', T0 + 2 * HOUR).lanSince, T0 + 2 * HOUR);

  // A public origin resets it too.
  await accessStatus.noteProbe('box-1', PUBLIC_URL, { now: T0 + 3 * HOUR });
  assert.equal(probePathFor('box-1', T0 + 3 * HOUR).lanSince, 0, 'a public origin resets the clock');

  // A plaintext LAN answer proves no encrypted LAN path either.
  await accessStatus.noteProbe('box-1', `http://${LAN_HOST}:3466`, { now: T0 + 4 * HOUR });
  assert.equal(probePathFor('box-1', T0 + 4 * HOUR).lanSince, 0, 'a plaintext LAN answer starts no clock');

  // A reach row answers over an ephemeral loopback egress port, never its own LAN address.
  accessStatus._resetAccessStatusStateForTests();
  await accessStatus.noteReachProbe('box-3', 'http://127.0.0.1:41234', { now: T0 });
  assert.equal(probePathFor('box-3', T0).lanSince, 0, 'a reach probe records no LAN clock');
});

test('forwardUnused needs a forward entry, a LAN https path and a full 24 h', () => {
  const path = { kind: 'local_network', url: LAN_URL, checkedAt: T0, lanSince: T0 };
  const routes = routesWith('box-1', LAN_URL);

  assert.equal(poolRoutes.FORWARD_UNUSED_AFTER_MS, 24 * HOUR);
  assert.equal(poolRoutes.forwardUnused('box-1', { lastProbePath: path, routes, now: T0 + 23 * HOUR + 59 * 60 * 1000 }), false);
  assert.equal(poolRoutes.forwardUnused('box-1', { lastProbePath: path, routes, now: T0 + 24 * HOUR }), true);
  assert.equal(poolRoutes.forwardUnused('box-1', { lastProbePath: path, routes, now: T0 + 30 * HOUR }), true);

  // No recorded forward for this member: nothing to retire, however long the LAN path has answered.
  assert.equal(poolRoutes.forwardUnused('box-1', { lastProbePath: path, routes: { v: 1, routes: {} }, now: T0 + 30 * HOUR }), false);
  assert.equal(poolRoutes.forwardUnused('other-box', { lastProbePath: path, routes, now: T0 + 30 * HOUR }), false);
  assert.equal(poolRoutes.forwardUnused('', { lastProbePath: path, routes, now: T0 + 30 * HOUR }), false);

  // The path itself must prove the LAN https transport — every other shape is not evidence.
  const long = T0 + 30 * HOUR;
  assert.equal(poolRoutes.forwardUnused('box-1', { lastProbePath: null, routes, now: long }), false);
  assert.equal(poolRoutes.forwardUnused('box-1', { lastProbePath: { kind: 'configured_forward', url: 'http://127.0.0.1:3556', lanSince: T0 }, routes, now: long }), false);
  assert.equal(poolRoutes.forwardUnused('box-1', { lastProbePath: { kind: 'local_network', url: `http://${LAN_HOST}:3466`, lanSince: T0 }, routes, now: long }), false);
  assert.equal(poolRoutes.forwardUnused('box-1', { lastProbePath: { kind: 'local_network', url: LAN_URL, lanSince: 0 }, routes, now: long }), false);
  assert.equal(poolRoutes.forwardUnused('box-1', { lastProbePath: { kind: 'local_network', url: LAN_URL }, routes, now: long }), false, 'no clock is no evidence');
  assert.equal(poolRoutes.forwardUnused('box-1', { lastProbePath: { kind: 'local_network', url: LAN_URL, lanSince: T0 }, routes, now: T0 - HOUR }), false, 'a backwards clock is never a full day');
  assert.equal(poolRoutes.forwardUnused('box-1', { lastProbePath: path, routes, now: undefined }), false, 'no injected clock ⇒ false, never a hidden Date.now()');
});

test('a non-LAN answer in between resets lanSince AND forwardUnused, and the routes file is never written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-forward-unused-'));
  try {
    await poolRoutes.writeRoutes(routesWith('box-1', LAN_URL), { dataDir: dir });
    const file = poolRoutes.routesFilePath({ dataDir: dir });
    const bytesBefore = fs.readFileSync(file, 'utf8');
    const routesBefore = poolRoutes.readRoutes({ dataDir: dir });

    accessStatus._resetAccessStatusStateForTests();
    await accessStatus.noteProbe('box-1', LAN_URL, { now: T0 });

    // 24 h of LAN answers: with the entry on disk and no `routes` injection, the FILE is what decides.
    const at24h = T0 + 24 * HOUR;
    assert.equal(poolRoutes.forwardUnused('box-1', { lastProbePath: probePathFor('box-1', at24h), now: at24h, dataDir: dir }), true);

    // One non-LAN answer inside the same window: the clock resets, so the forward is needed again.
    await accessStatus.noteProbe('box-1', PUBLIC_URL, { now: T0 + 25 * HOUR });
    const at25h = probePathFor('box-1', T0 + 25 * HOUR);
    assert.equal(at25h.lanSince, 0, 'the clock is reset');
    assert.equal(poolRoutes.forwardUnused('box-1', { lastProbePath: at25h, now: T0 + 25 * HOUR, dataDir: dir }), false);

    assert.equal(fs.readFileSync(file, 'utf8'), bytesBefore, 'nothing removes or rewrites a forward');
    assert.deepEqual(poolRoutes.readRoutes({ dataDir: dir }), routesBefore, 'and readRoutes reads the same file it did before');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 3. lanListenerUnreachable --------------------------------------------------------------------

test('lanListenerUnreachable: true only for a pinned, reachable row whose winner is not its LAN url', () => {
  assert.equal(poolRoutes.LAN_LISTENER_UNREACHABLE_CODE, 'lan_listener_unreachable');

  const pinned = { health: 'reachable', lanTls: { fingerprint: FINGERPRINT, urls: [LAN_URL] } };
  // The LAN url is dialled FIRST, so a reachable row that answered elsewhere is a row whose LAN url did not answer.
  assert.equal(poolRoutes.lanListenerUnreachable(pinned, { kind: 'local_network', url: OTHER_LAN_URL, lanSince: 0 }), true);
  assert.equal(poolRoutes.lanListenerUnreachable(pinned, { kind: 'configured_forward', url: 'http://127.0.0.1:3556' }), true);
  // An away machine reached through the relay or a reach link was never on this network: no hint.
  assert.equal(poolRoutes.lanListenerUnreachable(pinned, { kind: 'relay', url: PUBLIC_URL }), false);
  assert.equal(poolRoutes.lanListenerUnreachable(pinned, { kind: 'reach', url: 'http://127.0.0.1:41000' }), false);

  // The winner IS the advertised url (or its non-slash spelling): the LAN listener answered.
  assert.equal(poolRoutes.lanListenerUnreachable(pinned, { kind: 'local_network', url: LAN_URL, lanSince: T0 }), false);
  assert.equal(poolRoutes.lanListenerUnreachable(pinned, { kind: 'local_network', url: `${LAN_URL}/` }), false);

  // No advertisement: nothing was promised, so nothing is reported broken.
  assert.equal(poolRoutes.lanListenerUnreachable({ health: 'reachable', lanTls: null }, { kind: 'other', url: PUBLIC_URL }), false);
  assert.equal(poolRoutes.lanListenerUnreachable({ health: 'reachable' }, { kind: 'other', url: PUBLIC_URL }), false);
  assert.equal(poolRoutes.lanListenerUnreachable(null, { kind: 'other', url: PUBLIC_URL }), false);
  // A malformed pin, or an advertisement with no url, is refused by lib/db's own validator anyway.
  assert.equal(poolRoutes.lanListenerUnreachable({ health: 'reachable', lanTls: { fingerprint: 'NOT_HEX', urls: [LAN_URL] } }, { kind: 'other', url: PUBLIC_URL }), false);
  assert.equal(poolRoutes.lanListenerUnreachable({ health: 'reachable', lanTls: { fingerprint: FINGERPRINT, urls: [] } }, { kind: 'other', url: PUBLIC_URL }), false);

  // Not reachable: the hub has no probe that answered at all.
  assert.equal(poolRoutes.lanListenerUnreachable({ health: 'unreachable', lanTls: { fingerprint: FINGERPRINT, urls: [LAN_URL] } }, { kind: 'other', url: PUBLIC_URL }), false);
  // Reachable but never probed in this process (a restart): nothing was measured, so no nag.
  assert.equal(poolRoutes.lanListenerUnreachable(pinned, null), false);
  assert.equal(poolRoutes.lanListenerUnreachable(pinned, { kind: 'local_network', url: '' }), false);
});

// ── 4a. the machines row -------------------------------------------------------------------------

function fakeRes() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; return this; },
    end(payload) { this.body = payload ? JSON.parse(payload) : null; return this; },
  };
}

// `configure()` REPLACES the machines module's deps (it is not a merge), so every case passes the
// whole set — the same shape tests-integration/api-machines.test.js uses.
function configureMachines(dir, overrides) {
  machinesApi.configure({
    db: { listMachineRows: () => ([]) },
    registry: { listMachines: () => ({ machines: [], hubNetworkSuspect: false }) },
    sendJsonResponse: (res, status, payload) => { res.writeHead(status); res.end(JSON.stringify(payload)); },
    readJsonRequestBody: async () => ({}),
    ready: Promise.resolve(),
    dataDir: dir,
    hubHomeDir: dir,
    hubEnv: {},
    now: () => T0,
    ...overrides,
  });
}

test('the machines row exposes forwardUnused, lanListenerUnreachable and lastProbePath.lanSince', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-forward-row-'));
  const savedDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  try {
    await poolRoutes.writeRoutes(routesWith('box-1', LAN_URL), { dataDir: dir });
    const row = {
      instanceId: 'box-1',
      displayName: 'box-a',
      url: LAN_URL,
      urls: [LAN_URL],
      health: 'reachable',
      lanTls: { fingerprint: FINGERPRINT, urls: [LAN_URL] },
      lastProbePath: { kind: 'local_network', url: LAN_URL, checkedAt: T0, lanSince: T0 },
    };
    const other = {
      instanceId: 'box-2',
      displayName: 'plain',
      url: 'http://127.0.0.1:3556',
      urls: [],
      health: 'reachable',
      lastProbePath: { kind: 'configured_forward', url: 'http://127.0.0.1:3556', checkedAt: T0, lanSince: 0 },
    };
    configureMachines(dir, {
      registry: { listMachines: () => ({ machines: [row, other], hubNetworkSuspect: false }) },
      now: () => T0 + 30 * HOUR,
    });

    const res = fakeRes();
    await machinesApi.handleMachinesList({ method: 'GET', headers: {} }, res);
    assert.equal(res.status, 200);
    const [first, second] = res.body.machines;
    assert.equal(first.forwardUnused, true, 'the row has answered over its LAN https url for 30 h');
    assert.equal(first.lanListenerUnreachable, undefined, 'the LAN url is the one that answered');
    assert.equal(first.lastProbePath.lanSince, T0, 'the LAN clock rides the row');
    assert.equal(second.forwardUnused, undefined, 'a non-LAN answer is never unused');
    assert.equal(second.lanListenerUnreachable, undefined, 'box-2 never advertised a LAN listener');
    assert.equal(second.lastProbePath.lanSince, null, 'a LAN clock of 0 reads null on the wire, never 0-as-a-date');

    // The unreachable half: the same pinned row, reached on an address it did not advertise.
    configureMachines(dir, {
      registry: {
        listMachines: () => ({
          machines: [{ ...row, url: OTHER_LAN_URL, urls: [OTHER_LAN_URL], lastProbePath: { kind: 'local_network', url: OTHER_LAN_URL, checkedAt: T0, lanSince: 0 } }],
          hubNetworkSuspect: false,
        }),
      },
      now: () => T0,
    });
    const res2 = fakeRes();
    await machinesApi.handleMachinesList({ method: 'GET', headers: {} }, res2);
    const pinned = res2.body.machines[0];
    assert.equal(pinned.lanListenerUnreachable, true, 'the advertised LAN url did not answer');
    assert.equal(pinned.forwardUnused, undefined, 'the LAN clock was never started for this run');
    assert.equal(pinned.lastProbePath.lanSince, null);
  } finally {
    if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = savedDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 4b. the card ---------------------------------------------------------------------------------

test('the card renders the retire line only for forwardUnused, and it only names the command (removes nothing)', () => {
  const row = { instanceId: 'box-1', displayName: 'box-a', forwardUnused: true };
  const html = accessShared.machineCardForwardRetireLineHtml(row, null, {});
  assert.match(html, /ssh forward no longer needed · /);
  assert.match(html, /ssh forward no longer needed · Remove it with <code data-forward-remove-command="ctm-pool route rm box-1">ctm-pool route rm box-1<\/code>/);
  assert.match(html, /data-forward-unused="true"/);
  // The page REMOVES nothing: no transport, no link, no form can reach the server from this line.
  assert.doesNotMatch(html, /fetch\(|XMLHttpRequest|href=|onclick|action=/);

  assert.equal(accessShared.machineForwardRemoveCommand(row), 'ctm-pool route rm box-1');
  assert.equal(accessShared.machineCardForwardRetireLineHtml({ instanceId: 'box-1' }, null, {}), '');
  assert.equal(accessShared.machineCardForwardRetireLineHtml({ instanceId: 'box-1', forwardUnused: false }, null, {}), '');
  assert.equal(accessShared.machineCardForwardRetireLineHtml(null, null, {}), '');
});

test('the card names the machine whose direct network address did not answer, escaped', () => {
  const html = accessShared.machineCardLanUnreachableLineHtml({ displayName: '<box-a>', lanListenerUnreachable: true }, null, {});
  assert.match(html, /The direct network address of &lt;box-a&gt; did not answer — if it is on this network, allow incoming connections for node on it/);
  assert.match(html, /data-lan-listener-unreachable="true"/);
  assert.doesNotMatch(html, /fetch\(|XMLHttpRequest|href=/);
  assert.equal(accessShared.machineCardLanUnreachableLineHtml({ displayName: 'box-a' }, null, {}), '');
  assert.equal(accessShared.machineCardLanUnreachableLineHtml(null, null, {}), '');
});

test('the path sentence for an https local_network probe is exactly "On your network — direct, encrypted"', () => {
  assert.equal(
    accessShared.machineReachSentence({ lastProbePath: { kind: 'local_network', url: LAN_URL } }, null, {}),
    'On your network — direct, encrypted',
  );
  assert.equal(
    accessShared.machineReachSentence({ lastProbePath: { kind: 'local_network', url: `http://${LAN_HOST}:3466` } }, null, {}),
    'On your network',
  );
});

// ── 4c. the owner-channel call -------------------------------------------------------------------

test('the owner-channel call carries the registry row it was resolved against', async () => {
  const calls = [];
  const machine = { instanceId: 'box-1', url: LAN_URL, displayName: 'box-a' };
  hubRoleApi.configure({
    resolveOwnerMachineChannel: () => ({ kind: 'forward', port: 1, hostHeader: '127.0.0.1:1', host: '127.0.0.1', protocol: 'http:' }),
    safeSettingsUrl: () => '',
    ownerChannelRequest: async (channel, route, body, deps) => {
      calls.push({ route: route && route.name, body, deps });
      return { ok: true, status: 200, json: { ok: true, manifest: { instanceId: 'box-1' } } };
    },
  });
  try {
    const result = await hubRoleApi.forwardOwnerRoute('box-1', 'rolePreflight', { enabled: true }, { machine });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 2, 'the manifest probe and the forwarded request');
    for (const call of calls) {
      assert.ok(call.deps && typeof call.deps === 'object', 'the call got an options object');
      assert.equal(call.deps.row, machine, 'and it is the row the handler already resolved');
    }
  } finally {
    hubRoleApi._resetForTests();
  }
});
