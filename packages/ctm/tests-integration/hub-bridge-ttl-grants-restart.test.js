'use strict';

// the TTL-grant persistence proved against TWO REAL CTM instances and a REAL hub restart.
//
// The question this file turns into a gate: "if the HUB restarts, does a session I approved an hour of
// read access for have to be approved again?" The answer after is NO — the hub mirrors its TTL
// rows to `<dataDir>/hub-bridge-ttl-grants.json` with their absolute expiry and hydrates them once at
// boot, so the restored hub decides the box's next gated call from the RESTORED grant. Only a
// HOST reboot revokes one.
//
// Topology (the fixtures tests-integration/hub-bridge-two-instance.test.js and
// tests-integration/remote-machine-hub-restart.test.js use, via tests/helpers/remote-pair.js):
//   hub (H)  boots on its own data dir; the box is pinned through the REAL POST /api/machines.
//   box (B)  its own data dir and peer token; it NEVER dials the hub — the hub dials B's CONTROL link.
//
//   a TTL read grant is minted on the hub for a box caller session; the hub server is STOPPED and
//          restarted on the SAME data dir (and the same port); the box's gated `fs.read` then passes
//          with NO new grant, over the real HTTP gate, the real auth context, the real router, the real
//          WS dispatch and the real access decision on the restarted hub.
//
// Ports are scheduler-leased; 3456/3457 are never touched. The restart reuses the leased port.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const {
  HUB_TAG,
  BOX_TAG,
  configureRemotePair,
  hostEnv,
  api,
  readInstanceId,
  createOnBox,
  liveCreateFrame,
} = require('../tests/helpers/remote-pair');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
// bound: the restarted hub is booted with a 2 s machine sweep, so the CONTROL link it redials
// (and the mirror rows it rebuilds) should land well inside this. Never a sleep — a bounded poll of the
// box's own gated call.
const CATALOG_DEADLINE_MS = Math.min(HANG_GUARD_MS, 60_000);
const RESTARTED_SWEEP_ENV = { CTM_SYNC_POLL_INTERVAL_MS: '2000' };
// the hub's TTL-grant file, inside the hub's own data dir.
const TTL_FILE = 'hub-bridge-ttl-grants.json';
// The two codes the restarted hub answers while it is still redialing the box / rebuilding its mirror
// rows. Both are transient here, so the poll below keeps waiting rather than declaring a failure.
const TRANSIENT_CODES = new Set(['hub_unreachable', 'caller_session_not_on_machine']);

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let hubInstanceId = '';
let boxInstanceId = '';
let prevDataDir = null;

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ttl-grants-restart-'));
  prevDataDir = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = tmpRoot;
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(boxDir, { recursive: true });

  box = await startServer({
    dataDir: boxDir,
    env: (port, url) => ({ ...hostEnv(BOX_TAG), CTM_CANONICAL_PUBLIC_ORIGIN: url }),
    readyTimeoutMs: HANG_GUARD_MS,
  });
  hub = await startServer({
    dataDir: hubDir,
    env: (port, url) => ({ ...hostEnv(HUB_TAG), CTM_CANONICAL_PUBLIC_ORIGIN: url }),
    readyTimeoutMs: HANG_GUARD_MS,
  });

  hubInstanceId = await readInstanceId(hub);
  boxInstanceId = await readInstanceId(box);
  assert.notEqual(hubInstanceId, boxInstanceId, 'the two hosts are distinct machines');
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: `ws://127.0.0.1:${hub.port}`, boxInstanceId });

  // The REAL pin: the manifest probe IS the identity. The hub now has a CONTROL lane to dial.
  const registered = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'TTL Grant Box' });
  assert.equal(registered.status, 200, `POST /api/machines: ${registered.status} ${registered.text.slice(0, 400)}`);
  assert.equal(registered.body.machine.instanceId, boxInstanceId, 'the pin is the box manifest id');
  assert.equal(registered.body.machine.health, 'reachable');
});

after(async () => {
  // `hub` is whichever instance is live at the end (the restarted one); stop() is idempotent per
  // object, and the box is stopped last — it outlived the hub restart by design.
  for (const srv of [box, hub]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: already stopped */ }
  }
  hub = null;
  box = null;
  if (prevDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = prevDataDir;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** The restart primitive: stop the hub, boot the SAME data dir on the SAME port, rebind the fixture. */
async function restartHub() {
  const port = hub.port;
  await hub.stop();
  hub = await startServer({
    dataDir: hubDir,
    env: (portNumber, url) => ({ ...hostEnv(HUB_TAG), CTM_CANONICAL_PUBLIC_ORIGIN: url, ...RESTARTED_SWEEP_ENV }),
    port,
    readyTimeoutMs: HANG_GUARD_MS,
  });
  configureRemotePair({ wsUrl: `ws://127.0.0.1:${hub.port}` });
  return hub;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function hubAuditRows() {
  const file = path.join(hubDir, 'hub-bridge-audit.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** One gated read of THIS file, straight through the box's HTTP gate. */
function gatedRead(callerSessionId) {
  return api(box, 'POST', '/api/hub-bridge/call', { callerSessionId, op: 'fs.read', args: { path: __filename } });
}

test('a TTL read grant minted on the hub survives a REAL hub restart — the box\'s gated call passes with no new grant', async (t) => {
  // A caller session that lives ON THE BOX, created through the hub relay so the hub mirrors it
  // (ownership is per caller session — that is why the hub is the one that decides).
  const created = await createOnBox(t, liveCreateFrame({ id: 'wp1h-ttl-caller-0000-0000-0000001' }), 'the box caller');
  assert.equal(created.frame.type, 'created', `the box created the caller: ${JSON.stringify(created.frame)}`);
  const callerSessionId = created.frame.id;

  // The create frame is what makes the hub DIAL the box's CONTROL link (the demand mechanism), and the
  // dial is fire-and-forget: wait for the box to register it before the gated read below, or the read
  // answers `hub_unreachable` (no link yet) instead of the ask this test is about.
  await waitFor(async () => {
    const res = await api(box, 'GET', '/api/hub-bridge/status');
    return res.status === 200 && res.body.role === 'box'
      && Array.isArray(res.body.hubs) && res.body.hubs.some((h) => h.connected === true)
      ? res.body
      : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 30_000), intervalMs: 100, label: 'the box registers the hub CONTROL link' });

  // The box's OWN trust is 'ask': only a grant can allow the read below (no grant touches trust).
  const pinned = await api(hub, 'PUT', '/api/hub-bridge/trust', { machines: { [boxInstanceId]: 'ask' } });
  assert.equal(pinned.status, 200, `PUT /api/hub-bridge/trust: ${pinned.status} ${pinned.text.slice(0, 400)}`);
  assert.equal(pinned.body.machines[boxInstanceId], 'ask', 'the box is NOT trusted: only a grant can allow the read');

  // Ungranted, the read is an ask — the refusal the owner answers below.
  const refused = await gatedRead(callerSessionId);
  assert.equal(refused.status, 200, `a bridge refusal is data with HTTP 200: ${refused.status} ${refused.text.slice(0, 400)}`);
  assert.equal(refused.body.ok, false, `fs.read must be refused while ungranted: ${JSON.stringify(refused.body)}`);
  assert.equal(refused.body.error.code, 'hub_grant_required');
  assert.equal(refused.body.error.tier, 'read');

  // The reference round-trip FLOOR: a read-only request on the same hub, which writes no file. The
  // mint's extra cost over this floor is what the durable write adds.
  const readFloor = [];
  for (let i = 0; i < 5; i += 1) {
    const t0 = process.hrtime.bigint();
    const res = await api(hub, 'GET', '/api/hub-bridge/grants');
    readFloor.push(Number(process.hrtime.bigint() - t0) / 1e6);
    assert.equal(res.status, 200, `GET /api/hub-bridge/grants: ${res.status} ${res.text.slice(0, 300)}`);
  }

  // The mint, timed. the response acks AFTER the durable write, so this latency INCLUDES the file
  // persist (tmp + fsync + rename) — the "after" number this case pins. `readFloor` is the "before"
  // shape: the pre-mint resolved right after the synchronous in-memory write, i.e. at this floor.
  const mintLatency = [];
  let minted = null;
  for (let i = 0; i < 5; i += 1) {
    const t0 = process.hrtime.bigint();
    minted = await api(hub, 'POST', '/api/hub-bridge/grants', {
      machineId: boxInstanceId,
      callerSessionId,
      tier: 'read',
      ttlSec: 3600,
    });
    mintLatency.push(Number(process.hrtime.bigint() - t0) / 1e6);
    assert.equal(minted.status, 200, `POST /api/hub-bridge/grants: ${minted.status} ${minted.text.slice(0, 400)}`);
  }
  assert.equal(minted.body.ok, true, `the mint failed: ${minted.text.slice(0, 400)}`);
  assert.equal(minted.body.grant.always, false, 'this one is the 1-hour kind');
  assert.equal(minted.body.grant.ttlSec, 3600);
  assert.equal(minted.body.grant.persisted, true, 'the ack says the TTL file write succeeded');
  const expiresAt = minted.body.grant.expiresAt;
  assert.ok(Number.isFinite(expiresAt) && expiresAt > 0, 'the ack names the ABSOLUTE expiry');

  // the hub's own TTL file holds the row, mode 0600, with that absolute expiry.
  const ttlPath = path.join(hubDir, TTL_FILE);
  assert.equal(fs.existsSync(ttlPath), true, `the hub wrote ${ttlPath}`);
  assert.equal(fs.statSync(ttlPath).mode & 0o777, 0o600, 'the TTL file is owner-only');
  const onDisk = JSON.parse(fs.readFileSync(ttlPath, 'utf8'));
  assert.equal(onDisk.v, 1);
  const onDiskRow = onDisk.rows.find((row) => row.callerSessionId === callerSessionId && row.tier === 'read');
  assert.ok(onDiskRow, `the minted row is on disk: ${JSON.stringify(onDisk)}`);
  assert.equal(onDiskRow.expiresAt, expiresAt, 'the file carries the ABSOLUTE expiry, not a duration');

  // The ask the grant answered is gone on the hub.
  const before = await api(hub, 'GET', '/api/hub-bridge/grants');
  assert.deepEqual(before.body.pending, [], 'the grant cleared the box\'s open ask');

  // --- THE HUB RESTART (the box is never stopped) ------------------------------------------------
  t.diagnostic(`restarting the hub on ${hub.url} (dataDir ${hubDir}); the box keeps running`);
  await restartHub();

  // the restarted hub lists the RESTORED row with the SAME expiry — not a fresh mint.
  const listed = await api(hub, 'GET', '/api/hub-bridge/grants');
  assert.equal(listed.status, 200, `GET /api/hub-bridge/grants after restart: ${listed.status} ${listed.text.slice(0, 300)}`);
  const listedRow = listed.body.grants.find((row) => row.callerSessionId === callerSessionId && row.tier === 'read');
  assert.ok(listedRow, `the restarted hub still lists the TTL grant: ${JSON.stringify(listed.body.grants)}`);
  assert.equal(listedRow.expiresAt, expiresAt, 'the restored expiry is the PRE-restart one');

  // The gated call passes with NO new grant. Bounded poll: the hub must first redial the box's CONTROL
  // link and rebuild its mirror rows (the two TRANSIENT codes), and only then does the decision land.
  let lastBody = null;
  const pass = await waitFor(async () => {
    const res = await gatedRead(callerSessionId);
    if (res.status !== 200) return false;
    lastBody = res.body;
    if (res.body.ok === true) return res.body;
    const code = res.body.error && res.body.error.code;
    if (code && TRANSIENT_CODES.has(code)) return false; // the restarted hub is still coming up
    return false;
  }, {
    timeoutMs: CATALOG_DEADLINE_MS,
    intervalMs: 250,
    label: 'the box\'s gated read after the hub restart',
  }).catch((error) => {
    throw new Error(`${error.message}; last box body: ${JSON.stringify(lastBody)}\nhub log tail:\n${hub.getLog ? hub.getLog().slice(-2000) : ''}`);
  });
  assert.equal(pass.result.path, __filename, 'the RESTARTED hub ran the read through the restored grant');
  assert.ok(Array.isArray(pass.result.lines) && pass.result.lines.length > 0, 'and returned the file\'s first lines');

  // No NEW grant: the only row for this caller is the pre-restart one, unchanged.
  const after = await api(hub, 'GET', '/api/hub-bridge/grants');
  assert.deepEqual(
    after.body.grants.filter((row) => row.callerSessionId === callerSessionId).map((row) => row.expiresAt),
    [expiresAt],
    'the restart neither dropped nor re-minted the grant',
  );

  // the restarted hub's OWN audit records the hydrate.
  const restoreRows = hubAuditRows().filter((row) => row.kind === 'grants_restore');
  assert.ok(restoreRows.length >= 1, 'the restarted hub audited its hydrate into hub-bridge-audit.jsonl');
  assert.equal(restoreRows[restoreRows.length - 1].ok, true, `the restore succeeded: ${JSON.stringify(restoreRows)}`);
  assert.ok(restoreRows[restoreRows.length - 1].kept >= 1, 'it kept the minted row');

  t.diagnostic(
    `mint latency (ms) over ${mintLatency.length} samples, PERSISTED path (in-memory write + TTL file`
    + ` tmp/fsync/rename): min=${Math.min(...mintLatency).toFixed(2)} median=${median(mintLatency).toFixed(2)} max=${Math.max(...mintLatency).toFixed(2)};`
    + ` read-only GET floor (the pre-ack shape, no file write): min=${Math.min(...readFloor).toFixed(2)} median=${median(readFloor).toFixed(2)} max=${Math.max(...readFloor).toFixed(2)}`,
  );
});

// -------------------------------------------------------------------------------------------
// typed refusal and announcement, proved against TWO REAL CTM PROCESSES rather than a
// sliced harness. A = the hub, B = the box whose only link to A is the one A DIALED (the hub-bridge
// CONTROL link), so B has NO outbound link of its own to notice A's departure on.
//
//   A is restarted through ITS OWN route (`POST A/api/restart/ctm`, the same door
//          bin/restart-ctm.sh uses, requester header and all). Within 1 s B's `GET /api/machines`
//          reads A `restarting` / 'planned restart', and the call body from B to A — a
//          mirrored caller pinging the hub — answers the TYPED `peer_restarting` refusal.
//   A is relaunched on the SAME data dir and port (the test owns A's process; there is no
//          launchd in a fixture). After A's hello reaches B the row reads `reachable` and the SAME
//          call succeeds — the relaunched hub re-mirrors the caller and answers on the redialed link.
//   SIGKILL of the test's OWN A child gets NO announcement, so B never reads `restarting` and
//          the call answers the honest `hub_unreachable` — leave the crash path untouched.
//
// Ports are scheduler-leased (3456/3457 are never touched) and every process started here is stopped
// in after(); the SIGKILL is only ever sent to the child pid this test spawned.
// -------------------------------------------------------------------------------------------

// The requester header `requireRestartRequester` demands (lib/restart-ledger.js) — the attributed
// shape bin/restart-ctm.sh sends. Without it the door answers 409 `restart_requester_required`.
function restartRequesterHeaders() {
  return { 'X-CTM-Restart-Requester': `wp6-integration-test pid=${process.pid} tty=no-tty` };
}

/** B's OWN registry row for `instanceId`, or null while B does not list it. */
async function machineRow(instanceId) {
  const res = await api(box, 'GET', '/api/machines');
  if (res.status !== 200 || !res.body || !Array.isArray(res.body.machines)) return null;
  return res.body.machines.find((row) => row && row.instanceId === instanceId) || null;
}

/** The call body, verbatim: a session the hub mirrored from the box pings the hub.*/
function bridgePing(callerSessionId) {
  return api(box, 'POST', '/api/hub-bridge/call', { callerSessionId, op: 'ping' });
}

/** Wait until B's registry row for A reads `health`; the failing message carries the row and B's log. */
function awaitMachineHealth(instanceId, health, label, timeoutMs = Math.min(HANG_GUARD_MS, 30_000)) {
  let last = null;
  return waitFor(async () => {
    last = await machineRow(instanceId);
    return last && last.health === health ? last : false;
  }, { timeoutMs, intervalMs: 25, label }).catch((error) => {
    throw new Error(`${error.message}; last row for ${instanceId}: ${JSON.stringify(last)}`
      + `\nbox log tail:\n${box && box.getLog ? box.getLog().slice(-2000) : ''}`);
  });
}

/** Wait until B holds exactly one connected hub: A, registered from A's own hello on the dialed link. */
function awaitBoxLinkedToHub() {
  return waitFor(async () => {
    const res = await api(box, 'GET', '/api/hub-bridge/status');
    return res.status === 200 && res.body.role === 'box' && Array.isArray(res.body.hubs)
      && res.body.hubs.some((h) => h.hubInstanceId === hubInstanceId && h.connected === true)
      ? res.body
      : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 30_000), intervalMs: 100, label: 'the box registers the hub CONTROL link' });
}

/** A caller session ON THE BOX, created through the hub relay — the shape use.*/
async function createBoxCaller(t, id, what) {
  const created = await createOnBox(t, liveCreateFrame({ id }), what);
  assert.equal(created.frame.type, 'created', `the box created the caller: ${JSON.stringify(created.frame)}`);
  return created.frame.id;
}

test('a hub restarted through its OWN route reads `restarting` on the box, then `reachable` again after the relaunch', async (t) => {
  const callerSessionId = await createBoxCaller(t, 'wp6-ac6a-caller-0000-0000-000000001', 'the box caller');

  // B's link to A is the one A DIALED: the box must have registered A from A's hello before any of
  // this means anything (a box with no link would refuse for the wrong reason), and A must be the box's
  // ONLY hub — the box side (`lib/hub-bridge-box.js`) registers a hub solely from an INBOUND hello, so
  // "the box knows exactly one hub" is the dialed-link topology this case is about.
  const linked = await awaitBoxLinkedToHub();
  const connectedHubs = linked.hubs.filter((h) => h.connected === true);
  assert.ok(connectedHubs.length >= 1, `the box holds a connected hub: ${JSON.stringify(linked.hubs)}`);
  assert.deepEqual(
    [...new Set(connectedHubs.map((h) => h.hubInstanceId))], [hubInstanceId],
    `the box's ONLY hub link is A's dialed one: ${JSON.stringify(linked.hubs)}`,
  );

  // B must KNOW A as a machine row, or the hold has no row to write at all (lib/machine-planned-restart
  // a machine this process does not know is a no-op). The real pin: the manifest probe IS the id.
  const pinned = await api(box, 'POST', '/api/machines', { url: hub.url, displayName: 'Restart Hub' });
  assert.equal(pinned.status, 200, `POST box /api/machines: ${pinned.status} ${pinned.text.slice(0, 400)}`);
  assert.equal(pinned.body.machine.instanceId, hubInstanceId, 'the box pinned A by its manifest id');
  assert.equal(pinned.body.machine.health, 'reachable');

  // Baseline: while A is up the round trip succeeds (the exact body asserts on).
  const before = await bridgePing(callerSessionId);
  assert.equal(before.status, 200, `POST B /api/hub-bridge/call: ${before.status} ${before.text.slice(0, 400)}`);
  assert.equal(before.body.ok, true, `ping before the restart: ${JSON.stringify(before.body)}`);
  assert.equal(before.body.result.hubInstanceId, hubInstanceId, 'the hub answered with its own identity');

  // build step 1, read over the PROBE'S OWN route: `GET /api/instance/manifest` publishes
  // this process's incarnation (`ctm.incarnation`, additive next to `ctm.pid`). Without it a probe
  // success carries no identity at all and "a NEW process answered" is undecidable, which is the whole
  // premise of the rule the mid-restart assertion below leans on.
  const manifestBefore = await api(hub, 'GET', '/api/instance/manifest');
  assert.equal(manifestBefore.status, 200, `GET hub /api/instance/manifest: ${manifestBefore.status} ${manifestBefore.text.slice(0, 400)}`);
  const incarnationBefore = manifestBefore.body && manifestBefore.body.ctm && manifestBefore.body.ctm.incarnation;
  assert.match(
    String(incarnationBefore), /^[0-9a-f]{8}$/,
    `the hub's manifest carries its process incarnation: ${JSON.stringify(manifestBefore.body && manifestBefore.body.ctm)}`,
  );

  // - A restarts through ITS OWN route --------------------------------------------------
  // The door's own failure path first: WITHOUT the requester header it refuses 409 and nothing
  // restarts (lib/restart-ledger.js#requireRestartRequester runs before the guard) — which is what
  // proves the header sent below is the thing that opens the door, not a route that acts regardless.
  const unattributed = await api(hub, 'POST', '/api/restart/ctm?force=true');
  assert.equal(unattributed.status, 409, `an unattributed restart is refused: ${unattributed.status} ${unattributed.text.slice(0, 400)}`);
  assert.equal(unattributed.body.error, 'restart_requester_required', `${unattributed.text.slice(0, 400)}`);

  t.diagnostic(`POST ${hub.url}/api/restart/ctm?force=true (requester header sent)`);
  const requestedAt = Date.now();
  const restarted = await api(hub, 'POST', '/api/restart/ctm?force=true', undefined, restartRequesterHeaders());
  assert.equal(restarted.status, 200, `POST /api/restart/ctm: ${restarted.status} ${restarted.text.slice(0, 400)}`);
  assert.equal(restarted.body.ok, true, `the restart was accepted: ${restarted.text.slice(0, 400)}`);

  // B reads A `restarting` — the 1012/'CTM restart' close on the DIALED link. The causal
  // proof is the CONDITION WAIT above (`awaitMachineHealth` polls B's own row until it reads
  // `restarting`, bounded by the hang guard): asserting a wall-clock latency bound on top of it is a
  // timing budget the lint forbids, and it would flake a slow host for a fact already proven.
  // The elapsed time is kept for the diagnostic only (printed with the timings below).
  const row = await awaitMachineHealth(hubInstanceId, 'restarting', 'the box reads the hub `restarting`');
  const restartingMs = Date.now() - requestedAt;
  assert.equal(row.healthDetail, 'planned restart', `the hold names its reason: ${JSON.stringify(row)}`);

  // in that window the call is the TYPED refusal, not the honest "dead hub" one.
  const refused = await bridgePing(callerSessionId);
  assert.equal(refused.status, 200, `a bridge refusal is data with HTTP 200: ${refused.status} ${refused.text.slice(0, 400)}`);
  assert.equal(refused.body.ok, false, `the call must be refused while A restarts: ${JSON.stringify(refused.body)}`);
  assert.equal(refused.body.error.code, 'peer_restarting', `${JSON.stringify(refused.body)}`);
  assert.equal(refused.body.error.machine.instanceId, hubInstanceId, 'the refusal names the HELD hub');
  assert.equal(refused.body.error.outcome, 'not_sent', 'the command never reached the wire');
  assert.ok(Number(refused.body.error.retryAfterMs) > 0, `a retry hint rides along: ${JSON.stringify(refused.body.error)}`);

  // - relaunch A on the SAME data dir and port ------------------------------------------
  // The route schedules teardown and then exits; the test owns A's process, so waiting for that exit
  // and booting the same port IS the restart (no launchd anywhere in a fixture).
  await waitFor(() => hub.proc.exitCode !== null || hub.proc.signalCode !== null, {
    timeoutMs: Math.min(HANG_GUARD_MS, 30_000), intervalMs: 50, label: 'A exits for its own restart',
  });
  assert.equal(hub.proc.exitCode, 42, `A left through the restart door (exit 42): code=${hub.proc.exitCode} signal=${hub.proc.signalCode}`);

  // the drain-vs-exit race the attempt could not pin is now CLOSED. The door
  // schedules its teardown 300 ms out (server/parts/52-restart-guard.js), and B can OBSERVE A inside
  // that window two ways — its probe sweep reads the still-answering hub, and the hub's own re-hello
  // (a link reconnect, or hub-bridge-hello-refresh on the open socket) lands on the box. Both carry
  // the ANNOUNCING process's own incarnation, the SAME one the hold was entered against (A's hello on
  // the dialed link), so lib/machine-planned-restart.js keeps the hold instead of returning
  // 'reachable' — the sweep via `stepPlannedRestart`, the hello via `notePlannedRestartEnded`, so
  // both observable paths carry the identity test. Whether the probe or the
  // hello beats the exit or not, B's row for A must still read `restarting` at this instant; the walk
  // back to `reachable` after the relaunch below is asserted next.
  const midRestart = await machineRow(hubInstanceId);
  if (!midRestart || midRestart.health !== 'restarting') {
    // diagnosis: the row moved OFF `restarting` at the exit instant, so name the writer. The box's
    // own log carries every health transition it appended (`[machine-registry] health id=… from=… to=…
    // cause=…`) — the cause is the discriminator (planned-restart vs link-hello vs the sweep's own probe).
    const boxLog = box.getLog ? box.getLog() : '';
    t.diagnostic(`diagnosis: row=${JSON.stringify(midRestart)}\nbox log tail:\n${boxLog.slice(-3000)}`);
  }
  assert.equal(midRestart && midRestart.health, 'restarting',
    `B's row for A the instant A exited still reads \`restarting\`:${JSON.stringify(midRestart)}`);
  t.diagnostic(`B's row for A the instant A exited:${midRestart ? midRestart.health : '(no row)'}`);

  const port = hub.port;
  hub = await startServer({
    dataDir: hubDir,
    env: (portNumber, url) => ({ ...hostEnv(HUB_TAG), CTM_CANONICAL_PUBLIC_ORIGIN: url, ...RESTARTED_SWEEP_ENV }),
    port,
    readyTimeoutMs: HANG_GUARD_MS,
  });
  configureRemotePair({ wsUrl: `ws://127.0.0.1:${hub.port}` });
  const relaunchedAt = Date.now();

  // A's hello on the redialed link walks B's row back to `reachable`.
  await awaitMachineHealth(hubInstanceId, 'reachable', 'the box reads the relaunched hub `reachable`');
  const reachableMs = Date.now() - relaunchedAt;

  // build step 1, the other half: the SAME data dir and port now answer with a DIFFERENT
  // incarnation — the concrete fact that makes a post-relaunch probe success evidence of a NEW process
  // (lib/machine-planned-restart.js#stepPlannedRestart ends the hold on exactly that difference).
  const manifestAfter = await api(hub, 'GET', '/api/instance/manifest');
  assert.equal(manifestAfter.status, 200, `GET relaunched hub /api/instance/manifest: ${manifestAfter.status}`);
  const incarnationAfter = manifestAfter.body && manifestAfter.body.ctm && manifestAfter.body.ctm.incarnation;
  assert.match(String(incarnationAfter), /^[0-9a-f]{8}$/, `the relaunched hub's manifest carries an incarnation: ${JSON.stringify(manifestAfter.body && manifestAfter.body.ctm)}`);
  assert.notEqual(
    incarnationAfter, incarnationBefore,
    'the relaunched hub is a NEW process, so a probe success from it IS proof the box is back',
  );

  // ...and the SAME call now succeeds: the relaunched hub re-mirrored the caller and answers.
  let lastBody = null;
  const answered = await waitFor(async () => {
    const res = await bridgePing(callerSessionId);
    if (res.status !== 200) return false;
    lastBody = res.body;
    return res.body.ok === true ? res.body : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 60_000), intervalMs: 250, label: 'the box\'s ping after the hub relaunch' })
    .catch((error) => {
      throw new Error(`${error.message}; last box body: ${JSON.stringify(lastBody)}`
        + `\nbox log tail:\n${box.getLog ? box.getLog().slice(-2000) : ''}`);
    });
  assert.equal(answered.result.hubInstanceId, hubInstanceId, 'the RELAUNCHED hub answered the box\'s ping');

  t.diagnostic(
    `timings: request -> B reads 'restarting' = ${restartingMs}ms; relaunch -> B reads 'reachable' = ${reachableMs}ms`,
  );
});

test('a SIGKILLed hub gets NO announcement — the box never reads `restarting` and answers the honest hub_unreachable', async (t) => {
  // A caller the hub mirrors (the create relays through A), created FIRST — the box must record its
  // creator hub before A goes away, so the refusal below has a machine to name.
  const callerSessionId = await createBoxCaller(t, 'wp6-ac6c-caller-0000-0000-000000001', 'the box caller');

  // A's OWN child (the process this file spawned), killed outright: no frame, no 1012, no hold.
  assert.ok(hub && hub.proc && Number.isInteger(hub.proc.pid), 'A is the child this test spawned');
  hub.proc.kill('SIGKILL');
  await waitFor(() => hub.proc.exitCode !== null || hub.proc.signalCode !== null, {
    timeoutMs: Math.min(HANG_GUARD_MS, 30_000), intervalMs: 25, label: 'A is gone',
  });
  assert.equal(hub.proc.signalCode, 'SIGKILL', `A died by signal, not by an exit door: ${hub.proc.signalCode}`);

  // The honest refusal, bounded — and it must be `hub_unreachable`, never `peer_restarting`.
  let lastBody = null;
  const refused = await waitFor(async () => {
    const res = await bridgePing(callerSessionId);
    if (res.status !== 200) return false;
    lastBody = res.body;
    // A live link (A back up) or any non-refusal is not this assertion; keep polling on the transient
    // `caller_session_not_on_machine` the box answers while it re-reads its mirror rows.
    return res.body.ok === false ? res.body : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 30_000), intervalMs: 100, label: 'the box\'s ping after the SIGKILL' })
    .catch((error) => {
      throw new Error(`${error.message}; last box body: ${JSON.stringify(lastBody)}`
        + `\nbox log tail:\n${box.getLog ? box.getLog().slice(-2000) : ''}`);
    });
  assert.equal(refused.error.code, 'hub_unreachable', `the honest refusal, never typed: ${JSON.stringify(refused)}`);
  assert.notEqual(refused.error.code, 'peer_restarting', 'a crash is NOT a planned restart');

  // B never reads `restarting`: the hold is entered ONLY from the frame / the 1012 close, and a
  // SIGKILL produces neither. Sampled over a bounded window, not asserted once.
  const samples = [];
  await waitFor(async () => {
    const row = await machineRow(hubInstanceId);
    samples.push(row ? row.health : '(no row)');
    assert.notEqual(row && row.health, 'restarting', `B read \`restarting\` after a SIGKILL: ${JSON.stringify(row)}`);
    return samples.length >= 6 ? samples : false;
  }, { timeoutMs: Math.min(HANG_GUARD_MS, 10_000), intervalMs: 100, label: 'six samples with no `restarting`' });
  t.diagnostic(`B's health samples for A after the SIGKILL:${samples.join(', ')}`);
});
