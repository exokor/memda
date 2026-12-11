'use strict';

// @test-inputs: ../lib/pool-uplink.js ../lib/pool-uplink-boot.js ../lib/reach-dialer.js ../lib/reach-links.js ../lib/machine-access-status.js ../lib/machine-registry.js ../lib/population-configuration.js ../lib/hub-bridge-box.js

// Remote-access uplink ON TWO REAL CTM PROCESSES. The unit tests
// (tests/machines-reach.test.js) drive the stop rule with fake time and no
// socket; this file boots the real thing and asks what a live pair actually does.
//
//   S  the COORDINATOR (ctm-hub). It holds the shared pool, and it holds a machines row for C whose
//      url is a CLOSED leased port — a boot seed (CTM_SYNC_PEERS → a DISABLED row, never probed), so
//      S can never reach C directly.
//   C  the MEMBER (ctm-box). It holds the SAME pool, a machines row carrying S's real url (created
//      through POST /api/machines — one manifest probe IS the identity pin), and an APPLIED
//      population assignment (PUT /api/population-assignment, the real owner route: loopback is an
//      owner principal) naming S as its only coordinator. C's pool-uplink tick therefore has a
//      coordinator to dial, and it is NOT on a LAN-classified path to it (see the classification
//      test below).
//
// What the test measures, in order:
//   1. C's dial path to S is a loopback CONFIGURED FORWARD, never a `local_network` path
//      (`classifyProbePath`, lib/machine-access-status.js) — so the member's LAN check
//      (`lib/pool-uplink-boot.js` lanReader: health === 'reachable' AND `lastProbePath.kind ===
//      'local_network'`) is FALSE and the no-LAN start rule dials. The classifier is called on the
//      exact url the row carries: see the note on `lastProbePath` in the case itself.
//   2. The dial really reaches S: S's link store grows a `kind: 'pool'` link whose grantor is C —
//      the uplink's announce (POST /api/reach/links) landed — and the attach that follows is ACCEPTED
//      (the link goes live, an egress port is bound, the store records the attach).
//   3. S serves C over that live uplink — its machines row for C is dialled at the
//      link's egress url and carries the link's credential class (lib/machine-registry-reach.js
//      `viewFields`, which overlays a row with its live link).
//   4. NOT the home-path case. An earlier revision of this file also ran that here, as a
//      release-graded `todo` case that asserted nothing. It was removed because it
//      can never run: a fixture cannot reach a coordinator over a LAN url at all. The slow tier forces
//      CTM_NETWORK_MODE=local-only (tests/env-guard.js; tools/lib-test-env.js), so `classifyProbePath`
//      (lib/machine-access-status.js:482 — loopback is `configured_forward`, before the private check)
//      never sees a private host; and the rule's `lastProbePath` input is written only by the
//      population-scoped sweep (lib/machine-registry/parts/01-probe-agent.js `sweepBox` →
//      lib/machine-access-status.js `noteProbe`), whose scope is EMPTY on a fixture
//      (lib/population-ambient.js `allowAmbient` is false for INSTANCE_TAG `ctm-box`). The stop
//      rule is proved at unit level by the SHIPPED modules: tests/machines-reach.test.js
//      the home-path case (a live uplink stops on the 2nd LAN tick, over lib/pool-uplink.js) and
//      the reader-path case (lib/pool-uplink-boot.js's own lanReader predicate). The wire half of
//      this file (items 1–3) remains real and measured.
//
// Observed at runtime: (2) happens (~75 s after C booted) and the attach it precedes is ACCEPTED (S's
// link store: `live: true`, `egressPort` set, `lastAttachedAt` set). The first run of this file
// measured a bare 401 instead, because the attach rode the pool
// credential with no `x-ctm-sync-peer` header and lib/reach-links.js `_verifyPoolAttach` therefore
// resolved no row. That is fixed in the dialer that opens the attach (lib/reach-dialer.js takes
// `record.attachHeaders`) and in lib/pool-uplink.js, which now sends the peer its announce already
// sent — and notices the loop when an attach is still refused instead of keeping `dialing` true
// forever.
//
// No sleep anywhere (every wait is a `waitFor`), no port is ever 3456/3457 (the fixture leases), and
// every process, socket and temp dir is torn down in after().

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer, pickPortNumber } = require('../tests/helpers/server-fixture');
const { hostEnv, HUB_TAG, BOX_TAG } = require('../tests/helpers/remote-pair');
const { TOKEN_PREFIX, poolIdOf } = require('../lib/machine-pool');
const { classifyProbePath } = require('../lib/machine-access-status');
const { TICK_MS } = require('../lib/pool-uplink');
const { MESH_INTERVAL_MS } = require('../lib/hub-bridge-mesh');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
// lib/pool-uplink-boot.js's boot grace: 2 × lib/hub-bridge-mesh.js MESH_INTERVAL_MS, during which
// the probe reader answers UNKNOWN (never "unreachable").
const BOOT_GRACE_MS = 2 * MESH_INTERVAL_MS;
// One real pool secret, shared by both data dirs (lib/machine-pool.js `TOKEN_PREFIX`).
const POOL_TOKEN = `${TOKEN_PREFIX}uplinkxe2e.cG9vbC11cGxpbmstZTJlLXNlY3JldC0wMDE`;
// The pool this test holds, as the assignment must name it to be "the APPLIED assignment of this box".
const POOL_ID = poolIdOf(POOL_TOKEN);

/** One HTTP request, one fresh connection (never a pooled socket under a test's feet). */
function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(url, {
      method,
      agent: false,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; } // expected: an empty/non-JSON body
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

/** The paired state written BEFORE boot: the shape lib/machine-pool.js persists (0600). */
function writePoolFile(dataDir, members) {
  fs.writeFileSync(path.join(dataDir, 'machine-pool.json'), JSON.stringify({
    version: 1,
    token: POOL_TOKEN,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
    members,
  }, null, 2), { mode: 0o600 });
}

/** The link store's durable half, read straight off S's data dir (the store's own truth). */
function readLinksFile(dataDir) {
  const file = path.join(dataDir, 'reach', 'links.json');
  if (!fs.existsSync(file)) return { v: 1, links: [] };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function manifestInstanceId(server) {
  const res = await request(`${server.url}/api/instance/manifest`);
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 200)}`);
  const id = String((res.json && (res.json.instanceId || (res.json.manifest && res.json.manifest.instanceId))) || '');
  assert.ok(id, 'a booted instance names its minted id');
  return id;
}

/** One machine row, as `GET /api/machines` serves it (the registry view the readers use). */
async function machineRow(server, instanceId) {
  const res = await request(`${server.url}/api/machines`);
  if (res.status !== 200) return null;
  return ((res.json && res.json.machines) || []).find((row) => row && row.instanceId === instanceId) || null;
}

/** The live link rows S serves (`GET /api/reach/links` — public rows, no credential). */
async function linkRows(server) {
  const res = await request(`${server.url}/api/reach/links`);
  if (res.status !== 200) return [];
  return (res.json && res.json.links) || [];
}

let tmpRoot = '';
let memberDir = '';
let coordDir = '';
let member = null;
let coord = null;
let memberId = '';
let coordId = '';
// The dead address S holds for C: a leased port nothing ever binds (never a random port).
let deadPort = 0;
// Timings the report quotes (C's boot is the origin they are measured from).
let memberBootedAt = 0;
let assignmentAppliedAt = 0;
let dialSeenAt = 0;

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pool-uplink-'));
  memberDir = path.join(tmpRoot, 'c');
  coordDir = path.join(tmpRoot, 's');
  fs.mkdirSync(memberDir, { recursive: true });
  fs.mkdirSync(coordDir, { recursive: true });
  deadPort = await pickPortNumber();

  // C first: its minted id is what S's boot seed names, and S's row for C must exist BEFORE C's
  // uplink starts looking for a coordinator.
  writePoolFile(memberDir, []);
  member = await startServer({
    dataDir: memberDir,
    // A 1 s machine sweep on C. On a fixture that sweep is population-scoped-empty and writes NO
    // `lastProbePath` at all (measured — see the fixture case below); C's row is `reachable` from its
    // identity pin alone. The 1 s interval only keeps C's own probe loop exercised.
    env: { ...hostEnv(BOX_TAG), CTM_SYNC_POLL_INTERVAL_MS: '1000' },
    readyTimeoutMs: HANG_GUARD_MS,
  });
  memberBootedAt = Date.now();
  memberId = await manifestInstanceId(member);

  // S: the coordinator. CTM_SYNC_PEERS is the boot seed for a DISABLED machines row
  // (lib/machine-registry.js seedMachinesFromSyncPeers) — S holds a row for C and can never dial it.
  writePoolFile(coordDir, []);
  coord = await startServer({
    dataDir: coordDir,
    env: {
      ...hostEnv(HUB_TAG),
      CTM_SYNC_POLL_INTERVAL_MS: '1000',
      CTM_SYNC_PEERS: JSON.stringify([{ instanceId: memberId, url: `http://127.0.0.1:${deadPort}` }]),
    },
    readyTimeoutMs: HANG_GUARD_MS,
  });
  coordId = await manifestInstanceId(coord);
  assert.notEqual(memberId, coordId, 'the two processes really are two instances');

  // The seed is a fire-and-forget owner mutation on the boot path: this is a wait, not an assertion.
  const seeded = await waitFor(() => machineRow(coord, memberId), {
    label: 'S registered its seeded machines row for C (a closed leased port, never dialled)',
  });
  assert.equal(seeded.url, `http://127.0.0.1:${deadPort}`,
    `S's row for C is the closed-port forward (got ${JSON.stringify(seeded.url)})`);

  // C's row for S carries S's REAL url: one manifest probe is the identity pin, so C can reach
  // S and C knows exactly which instance answers there.
  const registered = await request(`${member.url}/api/machines`, {
    method: 'POST',
    body: { url: coord.url, displayName: 'Pool coordinator' },
  });
  assert.equal(registered.status, 200, `POST C /api/machines {url: S}: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.json.machine.instanceId, coordId, 'the pin carries S’s own minted id');

  // The APPLIED assignment: S is C's only coordinator, for C's own pool. Loopback is an owner
  // principal (lib/api/hub-role.js ownerPrincipal), so this is the real owner route, not a seed.
  const assigned = await request(`${member.url}/api/population-assignment`, {
    method: 'PUT',
    body: {
      expectedRevision: 0,
      assignment: { poolId: POOL_ID, authorityId: 'uplink-e2e', revision: 1, coordinatorIds: [coordId] },
    },
  });
  assert.equal(assigned.status, 200, `PUT C /api/population-assignment: ${assigned.status} ${assigned.text.slice(0, 400)}`);
  assert.equal(assigned.json.configured, true, 'C now holds an applied assignment');
  assert.deepEqual(assigned.json.assignment.coordinatorIds, [coordId], 'and its coordinator is S — this is the uplink’s whole input');
  assignmentAppliedAt = Date.now();
});

after(async () => {
  for (const server of [member, coord]) {
    try { if (server) await server.stop(); } catch { /* expected: already stopped */ }
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// The member dials out, and the coordinator can reach it over the link
// ---------------------------------------------------------------------------------------------

test('the fixture: C’s dial path to S is a CONFIGURED FORWARD, never a local-network path', async () => {
  // The member's LAN check is `health === 'reachable' && lastProbePath.kind === 'local_network'`
  // (lib/pool-uplink-boot.js lanReader), so this classification is what decides the tick.
  //
  // The ROW's own `lastProbePath` is deliberately not awaited here: it has exactly one writer — the
  // periodic probe sweep (lib/machine-registry/parts/01-probe-agent.js `sweepBox` →
  // lib/machine-access-status.js `noteProbe`) — and on a fixture process that sweep is POPULATION
  // scoped and ambient-silent: lib/population-ambient.js `allowAmbient` is false for
  // INSTANCE_TAG `ctm-box`, so the runtime never configures an ambient context, `admittedPeerIds()`
  // is `[]`, and `resolveAmbientTargetIds` hands the sweep an EMPTY scope — it probes nobody, ever.
  // (Measured: two runs, 8 minutes of C-side polling, `lastProbePath: null` throughout; C's row was
  // written by its identity pin alone.) The classification is therefore asserted from the SAME
  // production classifier the sweep calls, on the exact url the row carries.
  const row = await waitFor(async () => {
    const current = await machineRow(member, coordId);
    return current && current.health === 'reachable' ? current : false;
  }, { label: 'C holds S reachable (the identity pin the row was registered with)' });

  assert.equal(row.health, 'reachable', 'C reaches S over the url its row carries');
  assert.equal(row.url, coord.url, 'and the row still names S’s real url');
  assert.equal(classifyProbePath(row.url).kind, 'configured_forward',
    `a 127.0.0.1 url is a CONFIGURED FORWARD, not a LAN url (got ${JSON.stringify(classifyProbePath(row.url))})`);
  assert.notEqual(classifyProbePath(row.url).kind, 'local_network',
    'the home fixture’s input: the member does NOT reach its coordinator over a local_network path here');
  assert.equal(classifyProbePath('http://[fd00::5]:1234').kind, 'local_network',
    'a private address is what local_network means — the rule’s own input (proved in tests/machines-reach.test.js)');
});

test('the mechanism: the uplink dials S, S stores a `pool` link for C, and the attach is accepted', async () => {
  // The dial is the observable half: the uplink's announce (POST /api/reach/links with
  // the pool credential) lands on S, which is what makes the row `kind: 'pool'`.
  const link = await waitFor(async () => {
    const rows = await linkRows(coord);
    return rows.find((row) => row.grantorInstanceId === memberId) || false;
  }, { label: 'S holds a link row for C (the uplink dialled out)' });
  dialSeenAt = Date.now();
  assert.equal(link.kind, 'pool', 'a pool-uplink link is stored as kind `pool` (lib/reach-links.js linkKind)');

  // The durable half is written asynchronously by the store (lib/reach-links.js _enqueueWrite), so
  // this waits for the file too rather than reading it once behind the write.
  const stored = await waitFor(() => {
    const row = readLinksFile(coordDir).links.find((entry) => entry.grantorInstanceId === memberId);
    return row || false;
  }, { label: 'S persisted the pool link (reach/links.json)' });
  const dialMs = dialSeenAt - memberBootedAt;
  const fromAssignmentMs = dialSeenAt - assignmentAppliedAt;
  const ruleMs = BOOT_GRACE_MS + 2 * TICK_MS;
  // The rule's own arithmetic is the deadline this test will not exceed: the dial decision cannot
  // legitimately happen before the boot grace, and must not lag far past it.
  assert.ok(dialMs < ruleMs + 2 * TICK_MS,
    `the dial arrived ${dialMs} ms after C booted and ${fromAssignmentMs} ms after the assignment was applied `
    + `(grace ${BOOT_GRACE_MS} + 2 ticks ${ruleMs} ms is the rule’s own budget)`);
  assert.equal(stored.grantToken, POOL_TOKEN, 'the link carries the pool credential the uplink attaches with');

  // …and the attach itself is ACCEPTED: the peer id the announce carried rides the WebSocket too
  // (lib/reach-dialer.js `record.attachHeaders`), so lib/reach-links.js `_verifyPoolAttach` resolves
  // the row C just announced instead of refusing the upgrade 401.
  const live = await waitFor(async () => {
    const row = (await linkRows(coord)).find((entry) => entry.grantorInstanceId === memberId);
    return row && row.live === true ? row : false;
  }, { label: 'S accepted the attach — the pool link is live' });
  assert.notEqual(live.egressPort, null, 'a live pool link has bound an egress port for the member');
  // The durable half is the SAME asynchronously-written file the wait above reads (lib/reach-links.js
  // `_enqueueWrite`): `row.live === true` can be served from the in-memory store before the write that
  // stamps `lastAttachedAt` has landed, so reading the file once behind that wait is a race (an observed
  // flake: `lastAttachedAt` was still null on the single read). Wait for the file too.
  const attached = await waitFor(() => {
    const row = readLinksFile(coordDir).links.find((entry) => entry.grantorInstanceId === memberId);
    return row && row.lastAttachedAt != null ? row : false;
  }, { label: 'the store recorded the attach (the durable half)' });
  assert.notEqual(attached.lastAttachedAt, null, 'and the store recorded the attach (the durable half)');
});

test('S serves C over the uplink — a LIVE pool link, and its row dialled at that link', async () => {
  // The acceptance criterion: the coordinator serves the away member over the uplink the member
  // dialled out. Two surfaces carry it on S, and both are asserted:
  //   * the link store — a LIVE `kind: 'pool'` link for C, with a bound egress port (the attach the
  //     mechanism case above observed being accepted);
  //   * the member's registry row — lib/machine-registry-reach.js `viewFields` overlays a row with its
  //     live link, so the row is dialled at that link's EGRESS url and its credential class is the
  //     link's (`peerCredential: 'reach'`), never the member's own unreachable address.
  //
  // The row's `transport` is NOT asserted: `GET /api/machines` emits that key only for a `'reach'`
  // row (lib/api/machines/parts/01-self-hub.js — `...(machine.transport === 'reach' ? { transport:
  // 'reach' } : {})`), so this API can never spell the `'uplink'` overlay even though the registry
  // view builds it. The overlay's observable effect on the wire is the address, and that is what this
  // case reads. (Reported to the lead: the API projection is the one place `transport: 'uplink'`
  // cannot be seen.)
  const live = await waitFor(async () => {
    const rows = await linkRows(coord);
    return rows.find((row) => row.grantorInstanceId === memberId && row.live === true) || false;
  }, { label: 'S holds a LIVE pool link for C (the uplink is up)' });
  assert.equal(live.kind, 'pool', 'a pool uplink is stored as kind `pool` (lib/reach-links.js linkKind)');
  assert.equal(typeof live.egressUrl, 'string', `a live link serves the member over an egress url (got ${JSON.stringify(live.egressUrl)})`);
  assert.notEqual(live.egressPort, null, 'and it bound an egress port');

  const row = await waitFor(async () => {
    const current = await machineRow(coord, memberId);
    return current && current.url === live.egressUrl ? current : false;
  }, { label: 'S dials C at the live link’s egress url (the uplink overlays its row)' });
  assert.deepEqual(row.urls, [live.egressUrl], 'the row’s whole dial list is the link’s egress url');
  assert.equal(row.peerCredential, 'reach', 'and S dials it with the LINK’s credential, not a pool/env bearer');
  assert.notEqual(row.url, `http://127.0.0.1:${deadPort}`,
    'the row is no longer dialled at the closed-port forward the boot seed pinned');
});
