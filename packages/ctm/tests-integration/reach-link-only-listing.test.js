'use strict';

// @test-inputs: ../lib/machine-registry-reach.js ../lib/machine-registry.js ../lib/reach-links.js ../lib/reach-offers.js ../lib/reach-grants.js ../lib/reach-dialer.js ../lib/api/reach.js ../lib/remote-machine-catalog.js ../lib/remote-machine-create.js ../lib/session-context-locator.js ../lib/fleet-session-lists.js ../lib/auth-rules.js ../lib/auth-context.js ../lib/api/machines.js ../../../tools/wait-for.js ../lib/api/machines/ ../lib/auth-rules/ ../lib/machine-registry/ ../lib/remote-machine-create/ ../lib/remote-machine-catalog/

// A machine the anchor knows
// ONLY through a reach link is "one more machine" — it must list, tag and stand up exactly like a
// registry member.
//
//   A  the ANCHOR (the reached machine): it mints the one-time code, carries the link and binds the
//      loopback egress port. It is the machine whose /api/machines, /api/sessions/standup and
//      /api/recent-sessions?scope=fleet the phone reads.
//   M  the MEMBER: the granting, dialling machine. It has NO registry row on A and A has none on M —
//      this is path C, the shape of a personal machine (its `machines` table is empty) and of every
//      machine the anchor only ever met through a link.
//
// The defect this file pins: lib/machine-registry-reach.js `appendLinkOnlyMachines` built the row
// with `health`/`pickerState` = 'ok', while the rest of CTM's vocabulary is 'reachable' —
// lib/machine-registry.js (_machineView: pickerState = health; visible iff health is
// 'reachable'/'unhealthy'), lib/session-context-locator.js `isDialable` (health === 'reachable', so
// the fleet fan-out skips the row) and lib/remote-machine-catalog.js `refreshAll`/`fetchCatalog`
// (which fetch a catalog only for health === 'reachable', so the standup never learns M's sessions).
// Every earlier reach test registered the member's row first, which is why none of them saw it.
//
// A's GET /api/machines lists M with transport 'reach' and health 'reachable'.
// A's GET /api/sessions/standup lists M's session exactly once, machine = M's instance id.
// A's GET /api/recent-sessions?scope=fleet includes it.
//
// Every wait is a `waitFor` (no sleep), and no port is ever 3456/3457
// (tests/helpers/server-fixture.js leases them).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
// Host load shedding off: these servers assert functional route contracts, and on a loaded test host
// (load > cores) shedding pauses the batch read-pool class, so the answer would be a deferral, not the contract.
const LOAD_SHED_OFF = { CTM_LOAD_SHED: '0' };
const { hostEnv, HUB_TAG, BOX_TAG } = require('../tests/helpers/remote-pair');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
// A's registry sweep tick. lib/hosted-sync-worker.js clamps to >= 1000 ms; the catalog refresh that
// carries M's session list rides this same tick, so this case waits on REAL sweeps, not on wall-clock.
const PROBE_INTERVAL_MS = 1000;
// The catalog wait is a PRECONDITION, bounded (A's sweep is 1 s and the catalog rides it,
// so 20 s is ~20 sweeps). The AC is the assertion after it, never the wait.
const CATALOG_WAIT_MS = 20_000;
const MEMBER_SESSION_ID = 'reach-link-only-member-session-0001';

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

function machineRows(res) {
  return (res.json && res.json.machines) || [];
}

async function manifestInstanceId(server) {
  const res = await request(`${server.url}/api/instance/manifest`);
  assert.equal(res.status, 200, `GET /api/instance/manifest: ${res.status} ${res.text.slice(0, 200)}`);
  const id = String((res.json && (res.json.instanceId || (res.json.manifest && res.json.manifest.instanceId))) || '');
  assert.ok(id, 'a booted instance names its minted id');
  return id;
}

/** A loopback session on `server`, over its own terminal WebSocket (the client handshake included). */
async function createLocalSession(server, { id, label, cmd = '/bin/cat' }) {
  const ws = await connectTerminalWebSocket(`ws://127.0.0.1:${server.port}/ws`);
  const created = waitFor(() => new Promise((resolve) => {
    const onMessage = (raw) => {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch { return; /* expected: non-JSON */ }
      if ((msg.type === 'created' || msg.type === 'error') && msg.id === id) {
        ws.off('message', onMessage);
        resolve(msg);
      }
    };
    ws.on('message', onMessage);
  }), { label: `session ${id} created on ${server.url}` });
  ws.send(JSON.stringify({ type: 'create', id, label, cmd, args: [], cwd: '/tmp', cols: 100, rows: 30 }));
  const frame = await created;
  return { ws, frame };
}

let tmpRoot = '';
let anchorDir = '';
let memberDir = '';
let anchor = null;
let member = null;
let anchorId = '';
let memberId = '';
let memberSessionWs = null;
let liveLink = null;

/** A's machine row for `instanceId`, as A's own list serves it, or null. */
async function anchorRow(instanceId) {
  const res = await request(`${anchor.url}/api/machines`);
  if (res.status !== 200) return null;
  return machineRows(res).find((row) => row.instanceId === instanceId) || null;
}

/** Every session id in a standup / fleet body, whichever key the route uses. */
function rowIds(body) {
  const rows = (body && (body.sessions || body.rows || body.recent)) || [];
  return Array.isArray(rows) ? rows : [];
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-link-only-'));
  anchorDir = path.join(tmpRoot, 'a');
  memberDir = path.join(tmpRoot, 'm');
  fs.mkdirSync(anchorDir, { recursive: true });
  fs.mkdirSync(memberDir, { recursive: true });

  // NO machine-pool.json in either dir and no /api/machines registration: path C is the ONE
  // relationship that may exist between these two processes.
  anchor = await startServer({
    dataDir: anchorDir,
    env: { ...hostEnv(BOX_TAG), ...LOAD_SHED_OFF, CTM_SYNC_POLL_INTERVAL_MS: String(PROBE_INTERVAL_MS) },
    readyTimeoutMs: HANG_GUARD_MS,
  });
  anchorId = await manifestInstanceId(anchor);
  member = await startServer({
    dataDir: memberDir,
    env: { ...hostEnv(HUB_TAG), ...LOAD_SHED_OFF, CTM_SYNC_POLL_INTERVAL_MS: String(PROBE_INTERVAL_MS) },
    readyTimeoutMs: HANG_GUARD_MS,
  });
  memberId = await manifestInstanceId(member);
  assert.notEqual(anchorId, memberId, 'the two processes really are two instances');

  // Fixture (not an assertion about the product): NEITHER machine has a row for the other. This is
  // the precondition that makes the reach row the anchor appends the only evidence it has.
  const anchorRoster = machineRows(await request(`${anchor.url}/api/machines`));
  assert.deepEqual(anchorRoster.length, 0, `A’s roster is empty (got ${JSON.stringify(anchorRoster)})`);
  const memberRoster = machineRows(await request(`${member.url}/api/machines`));
  assert.deepEqual(memberRoster.length, 0, `M’s roster is empty (got ${JSON.stringify(memberRoster)})`);

  // Path C. A mints the one-time code over its own loopback port…
  const offered = await request(`${anchor.url}/api/reach/offers`, { method: 'POST', body: {} });
  assert.equal(offered.status, 200, `POST A /api/reach/offers: ${offered.status} ${offered.text.slice(0, 300)}`);
  assert.equal(offered.json.ok, true);

  // …M grants with {url, code} and dials A.
  const minted = await request(`${member.url}/api/reach/grants`, {
    method: 'POST',
    body: { url: anchor.url, code: offered.json.code, scope: 'read', expiry: 'never' },
  });
  assert.equal(minted.status, 200, `POST M /api/reach/grants: ${minted.status} ${minted.text.slice(0, 400)}`);
  assert.equal(minted.json.ok, true);
  const grantId = String(minted.json.grant.grantId);
  assert.equal(minted.json.grant.peerInstanceId, anchorId, 'M learned A’s identity from A’s own join response');

  // M's dialer reaches connected, and A carries the link (its egress port is the way back in).
  await waitFor(async () => {
    const listed = await request(`${member.url}/api/reach/grants`);
    const row = ((listed.json && listed.json.dialer) || []).find((entry) => entry.grantId === grantId);
    return row && row.state === 'connected' ? row : false;
  }, { label: 'M dialer state=connected (path C)', timeoutMs: HANG_GUARD_MS });

  liveLink = await waitFor(async () => {
    const listed = await request(`${anchor.url}/api/reach/links`);
    const links = (listed.json && listed.json.links) || [];
    return links.find((link) => link.live === true && link.grantorInstanceId === memberId) || false;
  }, { label: 'A link live (path C)', timeoutMs: HANG_GUARD_MS });
  assert.ok(Number(liveLink.egressPort) > 0, `A bound its egress port (got ${liveLink.egressPort})`);

  // A session that lives ON M — created over M's own loopback terminal.
  const created = await createLocalSession(member, { id: MEMBER_SESSION_ID, label: 'reach link-only member session' });
  assert.equal(created.frame.type, 'created', `M must own the session: ${JSON.stringify(created.frame).slice(0, 300)}`);
  memberSessionWs = created.ws;
});

after(async () => {
  try { if (memberSessionWs) memberSessionWs.close(); } catch { /* expected: best-effort teardown */ }
  for (const server of [anchor, member]) {
    try { if (server) await server.stop(); } catch { /* expected: already stopped */ }
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------

test('A lists M — known only through the link — as transport=reach, health=reachable', async () => {
  // The wait is the precondition (A's registry snapshot has a 2 s TTL); the assertions are the AC.
  const row = await waitFor(() => anchorRow(memberId), {
    label: 'A lists M as a machine', timeoutMs: CATALOG_WAIT_MS, intervalMs: 100,
  });
  assert.equal(row.transport, 'reach', `a link-only row is a reach row (got ${JSON.stringify(row).slice(0, 300)})`);
  assert.equal(row.health, 'reachable',
    `a live link is 'reachable' — the vocabulary lib/machine-registry.js and lib/session-context-locator.js read (got ${row.health})`);
  assert.equal(row.pickerState, 'reachable', `pickerState mirrors health (got ${row.pickerState})`);
  assert.equal(row.visible, true, 'a reachable row is visible');
  assert.deepEqual(row.urls, [liveLink.egressUrl], 'the row dials the link’s loopback egress url');
});

test('A’s standup lists M’s session exactly once, with machine = M’s instance id', async () => {
  const standup = () => request(`${anchor.url}/api/sessions/standup`);
  // The WAIT is the precondition (A's catalog refresh rides its probe sweep), never the assertion.
  await waitFor(async () => {
    const res = await standup();
    if (res.status !== 200) return false;
    return rowIds(res.json).some((entry) => String(entry.id || entry.sessionId || '') === MEMBER_SESSION_ID);
  }, { label: 'A’s standup catalog carries M’s session (precondition)', timeoutMs: CATALOG_WAIT_MS, intervalMs: 200 });

  const res = await standup();
  assert.equal(res.status, 200, `GET A /api/sessions/standup: ${res.status} ${res.text.slice(0, 300)}`);
  const mine = rowIds(res.json).filter((entry) => String(entry.id || entry.sessionId || '') === MEMBER_SESSION_ID);
  assert.equal(mine.length, 1, `M’s session appears exactly once on A (got ${mine.length})`);
  assert.equal(String(mine[0].machine), memberId, 'the row is tagged with M’s instance id');
});

test('A’s /api/recent-sessions?scope=fleet includes M’s session', async () => {
  // 202 `pending` (catalog not built yet) and 503 deferrals are the list's documented "retry" answers on a
  // busy host, never the contract under test -- wait them out (the WAIT is not the assertion).
  const res = await waitFor(async () => {
    const answer = await request(`${anchor.url}/api/recent-sessions?scope=fleet`);
    return answer.status === 503 || answer.status === 202 ? false : answer;
  }, { label: 'A’s fleet Recent answer settles past a pending/deferred catalog', timeoutMs: CATALOG_WAIT_MS, intervalMs: 200 });
  assert.equal(res.status, 200, `GET A /api/recent-sessions?scope=fleet: ${res.status} ${res.text.slice(0, 300)}`);
  const mine = rowIds(res.json).filter((entry) => String(entry.id || entry.sessionId || '') === MEMBER_SESSION_ID);
  assert.equal(mine.length, 1, `M’s session appears exactly once in the fleet list (got ${mine.length})`);
  assert.equal(String(mine[0].machine), memberId, 'the fleet row is stamped with M’s instance id');
  const machines = (res.json && res.json.machines) || [];
  const entry = machines.find((machine) => machine.machine_id === memberId);
  assert.ok(entry, `the fleet envelope names M (got ${JSON.stringify(machines).slice(0, 300)})`);
  assert.equal(entry.status, 'ok', `M answered its own list (got ${entry.status})`);
});

test('A’s listing holds M and NO placeholder identity, and A’s standup carries the box list', async () => {
  // A is the real hub
  // here, so this is the end-to-end half of the two rules lib/machine-registry-reach.js owns: a
  // link-only row is listed under its GRANTOR's real identity (M), and a link filed under a
  // `ctm-unknown-host-<port>` placeholder never becomes a row.
  const res = await request(`${anchor.url}/api/machines`);
  assert.equal(res.status, 200, `GET A /api/machines: ${res.status} ${res.text.slice(0, 300)}`);
  const rows = machineRows(res);
  assert.deepEqual(rows.map((row) => row.instanceId), [memberId],
    'the roster is empty (the fixture) and M is the ONE link-only row — no duplicate, no ghost');
  for (const row of rows) {
    assert.doesNotMatch(String(row.instanceId), /^ctm-unknown-host-\d+$/,
      'a placeholder grantor names no machine and must never be listed');
  }

  // End to end: the phone's box list rides the snapshot (server/parts/19-mark-server.js), so a
  // box known ONLY through a link still reaches it with a name and a verdict.
  const machines = await waitFor(async () => {
    const standup = await request(`${anchor.url}/api/sessions/standup`);
    if (standup.status !== 200 || !Array.isArray(standup.json && standup.json.machines)) return false;
    return standup.json.machines.some((machine) => machine.instanceId === memberId) ? standup.json.machines : false;
  }, { label: 'A’s standup snapshot carries the enabled box list', timeoutMs: CATALOG_WAIT_MS, intervalMs: 200 });
  const box = machines.find((machine) => machine.instanceId === memberId);
  assert.equal(typeof box.displayName, 'string', `a box name travels with the list (got ${JSON.stringify(box)})`);
  assert.equal(box.health, 'reachable', 'and the registry verdict the chip title reads');
  assert.equal(machines.some((machine) => /^ctm-unknown-host-\d+$/.test(machine.instanceId)), false,
    'the snapshot lists no placeholder identity either');
});
