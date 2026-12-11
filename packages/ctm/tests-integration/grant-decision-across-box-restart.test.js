'use strict';

// @test-inputs: ../lib/remote-session-forward.js ../lib/program/owner-auth.js ../lib/desktop-owner-priming.js
//   ../lib/api/programs/parts/02-handle-post.js ../lib/desktop-pairing.js ../lib/mobile-auth-store.js
//   ../lib/program/grants.js ../lib/storage/program-store.js

// The TWO-PROCESS proof:
// the owner's Approve click made on the HUB while the BOX that owns the grant is being
// restarted is kept on the hub and delivered exactly ONCE when the box comes back.
//
// Topology (the harness of tests-integration/hub-browser-approve-two-instance.test.js):
//
//   hub  the browser's page. It owns the desktop-owner credential (`ctm_device_tokens` row paired via
//        the hub's own instance id) and serves the NEW grant-decision queue routes LOCALLY
//        (deliberately NOT in FORWARDED_SESSION_ROUTES). It mirrors the box's EM session because it
//        relayed the EM create (`lib/remote-machine-create.js` `recordMirrorSession`), so
//        `resolveSessionOwner` answers "the box" for `session=<EM>`.
//   box  the pool COORDINATOR and the machine that OWNS the EM session with the pending `git_push`
//        grant. Its data dir holds the program, its lane TL, the EM membership row and the
//        `program_grants` row.
//
// The failure this gates on: Approve on a `git_push` card while the owning machine was
// restarting. The card path is READ-THEN-DECIDE — a GET for the single-use nonce, then the POST — and
// the hub refuses the GET with 503 `machine_restarting` (lib/remote-session-forward.js:571), so the
// POST is never sent and nothing remembers the click. This file turns that into a gate:
//
//   before the queue route existed, so step 4 never decides anything and the box
//          grant is still `pending`.
//   after the queued approve is delivered exactly once (the box grant is `active`
//          with an `owner_click` attestation; the hub's `queued` read settles `delivered`). Variants:
//          (b) queue then cancel → the grant stays `pending` and the hub settles `cancelled`;
//          (c) queue with a WRONG fingerprint → the hub settles `refused`/`card_changed` and the
//          grant stays `pending` (the box's own card gate is never bypassed).
//
// No fetch is stubbed and no handler is called directly: every request travels the real HTTP gate, the
// real auth wall, the real router, the real mirror resolver, the real peer dial, the real queue route
// on the hub and the real grant handlers on the box. The box restart reuses the hub-restart test's
// primitive with the roles swapped: stop the BOX (SIGTERM) and boot the SAME data dir on the SAME port.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const {
  hostEnv,
  api,
  readInstanceId,
  createOnBox,
  liveCreateFrame,
  configureRemotePair,
} = require('../tests/helpers/remote-pair');
const {
  apiWithHeaders,
  manifestMemberKey,
  pushRosterWithKeys,
  pinCoordinator,
} = require('../tests/helpers/peer-proof-fixture');
const { connectTerminalWebSocket } = require('../tests/ws-terminal-handshake');
const authStore = require('../lib/mobile-auth-store');
const { createProgramStore } = require('../lib/storage/program-store');
const grantsModule = require('../lib/program/grants');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
// The brief's bound: the hub's delivery trigger (health transition / link ready / a 5 s..60 s timer)
// must land the queued decision inside 60 s of the box's boot.
const DELIVERY_DEADLINE_MS = Math.min(HANG_GUARD_MS, 60_000);
// The transport codes the hub's card read answers while the box is down — the ONLY states that queue
// (lib/remote-session-forward.js `_refuse`). `machine_slow` is deliberately absent: a slow
// dial is not an outage.
const TRANSPORT_CODES = new Set(['machine_restarting', 'machine_unreachable', 'machine_link_down']);
// How often the hub's `queued`/settle read is polled while the box comes back.
const POLL_INTERVAL_MS = 250;

// Fixed ids (CTM_INSTANCE_TAG), so the pool file can be written before either process starts — the
// same shape tests-integration/hub-browser-approve-two-instance.test.js uses.
const HUB_TAG = 'ctm-hub';
const BOX_TAG = 'ctm-box';
const ALL_TAGS = [HUB_TAG, BOX_TAG];
const TWO_PEER_TOKENS = ALL_TAGS.map((tag) => `${tag}=${tag}-peer-token`).join(',');
// The pool id is 12 chars of the RFC 4648 lowercase base32 alphabet (lib/machine-pool.js POOL_ID_RE).
const POOL_TOKEN = 'ctmpool1_wp4restartaa.wp4-card-decision-restart-secret';

// The runtime bearer the box's consume route checks (`requireRuntimeBearer` -> CTM_TOKEN).
const RUNTIME_TOKEN = 'wp4-card-decision-restart-runtime-token';

// The EM session (owned by the box) and its one lane TL (the grantee).
const EM = 'wp4-restart-em-0000-0000-00000001';
const TL = 'wp4-restart-tl-0000-0000-00000002';

const GIT_TARGET = Object.freeze({ remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: 'a'.repeat(40) });

/** A distinct `git_push` target per call, so `findPendingEquivalent` never folds two probes into one row. */
function gitTarget(seed) {
  return { ...GIT_TARGET, sha: String(seed).repeat(40).slice(0, 40) };
}

function wsUrlFor(server) {
  return `ws://127.0.0.1:${server.port}`;
}

function writePoolFile(dir) {
  const poolFile = JSON.stringify({
    version: 1,
    token: POOL_TOKEN,
    previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
    members: ALL_TAGS,
  }, null, 2);
  fs.writeFileSync(path.join(dir, 'machine-pool.json'), poolFile, { mode: 0o600 });
}

/**
 * Every host's env: the two-entry peer map, its own canonical origin (so a probe stores a dial URL),
 * the runtime bearer, and the DEFAULT DB layout — deliberately NOT `CTM_DB_DOMAIN_SPLIT=0` (with the
 * split forced off a loopback `POST /api/machines` pins no identity; measured in the two-hub file).
 */
function twoHostEnv(tag) {
  return (port, url) => ({
    ...hostEnv(tag),
    CTM_SYNC_PEER_TOKENS: TWO_PEER_TOKENS,
    CTM_CANONICAL_PUBLIC_ORIGIN: url,
    CTM_TOKEN: RUNTIME_TOKEN,
  });
}

let tmpRoot = '';
let hubDir = '';
let boxDir = '';
let hub = null;
let box = null;
let boxPort = 0;
let boxStopped = false;
let hubInstanceId = '';
let boxInstanceId = '';
// The hub's desktop-browser cookie value, minted in `before` (branch (e) of `ownerAuthOf`).
let hubDeviceToken = '';
// The hub's program id (seeded in `before`); a fresh pending grant is filed per case.
let programId = '';

/**
 * The physical file a table really lives in — MEASURED, never assumed (the default layout splits
 * domains into sibling files).
 */
function hostDbFile(dir, table) {
  const candidates = ['task-manager.db', 'core.db'];
  for (const name of candidates) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    let db = null;
    try {
      db = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
      const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      if (row) return file;
    } catch {
      // expected: this domain file does not hold the table (or is mid-checkpoint) — try the next
    } finally {
      try { if (db) db.close(); } catch { /* expected: already closed */ }
    }
  }
  return assert.fail(`${table} must live in one of ${candidates.join(', ')} under ${dir}`);
}

/** Seed the box's program / lane / members through the store module the server writes with. */
function seedProgramOnBox() {
  const db = new Database(hostDbFile(boxDir, 'program_lanes'), { timeout: 5000 });
  try {
    const store = createProgramStore({ getCoreDb: () => db });
    const mutate = (op, args) => store.mutate(op, args);
    const id = mutate('programCreate', {
      slug: 'wp4-restart', title: 'card decision across restart', emCtmSessionId: EM,
      charterJson: '{"goal_md":"prove a card decision survives a box restart"}',
      createdAt: '2026-12-06T00:00:00.000Z',
    }).id;
    const ticketId = mutate('programLaneCreate', {
      programId: id, slug: 'wp4-lane', title: 'lane', laneClass: 'implementation', whySession: 'multi_wp',
      scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL,
      createdAt: '2026-12-06T00:00:00.000Z',
    }).ticket_id;
    mutate('programMemberUpsert', { ctmSessionId: TL, programId: id, role: 'tl', ticketId, joinedAt: '2026-12-06T00:00:00.000Z' });
    mutate('programMemberUpsert', { ctmSessionId: EM, programId: id, role: 'em', ticketId: null, joinedAt: '2026-12-06T00:00:00.000Z' });
    return id;
  } finally {
    db.close();
  }
}

/** File ONE pending `git_push` grant on the box for the EM (its requester) and TL (its grantee). */
async function filePendingGrantOnBox(seed, quote) {
  const db = new Database(hostDbFile(boxDir, 'program_grants'), { timeout: 5000 });
  try {
    const store = createProgramStore({ getCoreDb: () => db });
    const mutate = (op, args) => store.mutate(op, args);
    const grants = grantsModule.createGrants({ store: mutate, db, now: () => Date.now() });
    const grant = await grants.requestGrant({
      programId, emSessionId: EM, granteeSessionId: TL,
      action: 'git_push', target: gitTarget(seed), quote, ttlMs: 600_000,
    });
    assert.equal(grant.state, 'pending', `the grant is filed pending: ${JSON.stringify(grant)}`);
    return grant.id;
  } finally {
    db.close();
  }
}

/** The box's own `program_grants` row, read straight off the box's file (never off the hub). */
function readGrantRowOnBox(id) {
  const db = new Database(hostDbFile(boxDir, 'program_grants'), { readonly: true, fileMustExist: true, timeout: 5000 });
  try {
    return db.prepare('SELECT * FROM program_grants WHERE id = ?').get(id) || null;
  } finally {
    db.close();
  }
}

/**
 * Mint the hub's OWN desktop-browser row with the store helper the real claim calls,
 * `paired_via_instance_id` = the hub's real minted instance id. Returns the raw cookie value.
 */
function mintDesktopRowOnHub() {
  const db = new Database(hostDbFile(hubDir, 'ctm_device_tokens'), { timeout: 5000 });
  try {
    const { token, device } = authStore.createDesktopDeviceToken(db, {
      label: 'restart proof browser', scopes: ['read', 'respond'],
      pairedViaInstanceId: hubInstanceId,
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
      nowMs: Date.now(),
    });
    assert.ok(token && device && device.id, 'the store minted a desktop row');
    return token;
  } finally {
    db.close();
  }
}

/** The browser's own request: the HttpOnly cookie, nothing else. */
function browserCookie(token) {
  return { cookie: `ctm_token=forged; ctm_owner_device=${encodeURIComponent(token)}; other=1` };
}

/** The hub's own stdout/stderr tail — an uncaught throw in the queue route prints its stack there. */
function hubLogTail(n = 3000) {
  try { return hub && hub.getLog ? hub.getLog().slice(-n) : '(no hub log)'; } catch { return '(hub log unavailable)'; }
}

/** A queue POST's failure message, with the hub log only when the route itself broke (5xx). */
function queueFailure(res, label) {
  return `${label}: ${res.status} ${res.text.slice(0, 400)}${res.status >= 500 ? `\nhub log tail:\n${hubLogTail()}` : ''}`;
}

async function stopBox() {
  await box.stop();
  boxStopped = true;
}

async function bootBox(port) {
  box = await startServer({
    dataDir: boxDir, env: twoHostEnv(BOX_TAG), ...(port ? { port } : {}), readyTimeoutMs: HANG_GUARD_MS,
  });
  boxStopped = false;
  return box;
}

/**
 * Wait until the hub is willing to forward a grant read to the box again. A restored box re-opens the
 * hub's machine link on its own (the hub re-dials with back-off — `machine_link_down` carries
 * `path:'health_probe'`), so this is a bounded wait on the REAL forward, never a fixture nudge.
 * @returns {Promise<number>} how long the hub took to reach the box again, ms
 */
async function awaitHubReach() {
  const started = Date.now();
  await waitFor(async () => {
    const res = await apiWithHeaders(hub, 'GET', `/api/programs/grants/pending?session=${EM}`, undefined, browserCookie(hubDeviceToken));
    return res.status !== 503;
  }, { timeoutMs: DELIVERY_DEADLINE_MS, intervalMs: POLL_INTERVAL_MS, label: 'the hub reaches the box again after its boot' });
  return Date.now() - started;
}

/** The restart primitive: stop the box, boot the SAME data dir on the SAME port, rebind the fixture. */
async function restartBox() {
  const port = box.port;
  await stopBox();
  const restarted = await bootBox(port);
  configureRemotePair({ boxInstanceId });
  return { restarted, reachMs: await awaitHubReach() };
}

/** A test that failed before its restart must not leave the box down for the next one. */
async function ensureBoxUp() {
  if (!boxStopped) return 0;
  await bootBox(boxPort);
  return awaitHubReach();
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-card-decision-restart-'));
  hubDir = path.join(tmpRoot, 'hub');
  boxDir = path.join(tmpRoot, 'box');
  for (const dir of [hubDir, boxDir]) {
    fs.mkdirSync(dir, { recursive: true });
    writePoolFile(dir);
  }

  box = await startServer({ dataDir: boxDir, env: twoHostEnv(BOX_TAG), readyTimeoutMs: HANG_GUARD_MS });
  boxPort = box.port;
  hub = await startServer({ dataDir: hubDir, env: twoHostEnv(HUB_TAG), readyTimeoutMs: HANG_GUARD_MS });

  hubInstanceId = await readInstanceId(hub);
  boxInstanceId = await readInstanceId(box);
  assert.notEqual(hubInstanceId, boxInstanceId, 'two genuinely distinct machines');

  // The REAL pins: each probe is the identity, so each registry row carries the other's own id.
  const hubSeesBox = await api(hub, 'POST', '/api/machines', { url: box.url, displayName: 'restart box' });
  assert.equal(hubSeesBox.status, 200, `hub probes box: ${hubSeesBox.status} ${hubSeesBox.text.slice(0, 400)}`);
  assert.equal(hubSeesBox.body.machine.instanceId, boxInstanceId);
  assert.equal(hubSeesBox.body.machine.health, 'reachable', 'the hub can dial the box');
  const boxSeesHub = await api(box, 'POST', '/api/machines', { url: hub.url, displayName: 'restart hub' });
  assert.equal(boxSeesHub.status, 200, `box probes hub: ${boxSeesHub.status} ${boxSeesHub.text.slice(0, 400)}`);
  assert.equal(boxSeesHub.body.machine.instanceId, hubInstanceId);

  // The box verifies the hub's signed forward against the roster row it holds for the hub, so the
  // hub's Ed25519 member key must reach the box over the production roster channel.
  await pushRosterWithKeys(box, boxDir, boxInstanceId, {
    [hubInstanceId]: { memberKey: await manifestMemberKey(hub), relayOrigins: [] },
  });

  // The box is the pool coordinator: it is its OWN coordinator, and the hub's assignment names the box.
  await pinCoordinator(box, boxInstanceId, boxInstanceId, 'the box is the pool coordinator');
  await pinCoordinator(hub, hubInstanceId, boxInstanceId, 'the box coordinates the pool');

  // The mirror: the hub forwards a REAL create of EM to the box. EM now lives on the box, and the hub
  // holds the registration `getMirrorSessionMachine` reads — the whole reason the hub's owner route
  // forwards.
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: wsUrlFor(hub), boxInstanceId });
  const ws = await connectTerminalWebSocket(wsUrlFor(hub));
  try {
    const created = await createOnBox(null, liveCreateFrame({ id: EM, label: 'EM on the box' }), 'the hub forwards the EM create to the box', ws);
    assert.equal(created.frame.type, 'created', `the box created the EM session: ${JSON.stringify(created.frame)}`);
    assert.equal(created.frame.machine, boxInstanceId, 'the relayed frame names the box');
  } finally {
    ws.close();
  }

  // The box's program + lane + members, then the hub's own desktop-browser row.
  programId = seedProgramOnBox();
  hubDeviceToken = mintDesktopRowOnHub();
});

after(async () => {
  for (const srv of [hub, box]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: an already-stopped host */ }
  }
  hub = null;
  box = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// -------------------------------------------------------------------------------------------------
// Shared steps
// -------------------------------------------------------------------------------------------------

/** The card read for `gid` through the HUB, with the hub's owner cookie. */
function hubCard(gid) {
  return apiWithHeaders(hub, 'GET', `/api/programs/grants/${gid}/card?session=${EM}`, undefined, browserCookie(hubDeviceToken));
}

/** The hub's grant-decision queue write ('approve' by default, or `{cancel:true}`). */
function hubQueue(gid, body) {
  return apiWithHeaders(hub, 'POST', `/api/programs/grants/${gid}/queue?session=${EM}`, body, browserCookie(hubDeviceToken));
}

/** The hub's queued/settled read for EM. */
function hubQueued() {
  return apiWithHeaders(hub, 'GET', `/api/programs/grants/queued?session=${EM}`, undefined, browserCookie(hubDeviceToken));
}

/** The raw DB row the queue body's expiry fields come from (the box served them on the card). */
function grantClocksFromBox(gid) {
  const row = readGrantRowOnBox(gid);
  assert.ok(row, `the box holds the grant row ${gid}`);
  return { expires_at: String(row.expires_at || ''), pending_until: row.pending_until ? String(row.pending_until) : null };
}

/** Poll the hub's `queued` read until `gid` has a settled entry matching `predicate`. */
function waitForSettled(gid, predicate, label) {
  let last = null;
  return waitFor(async () => {
    const res = await hubQueued();
    if (res.status !== 200 || !res.body || !Array.isArray(res.body.settled)) { last = `status ${res.status}: ${res.text.slice(0, 300)}`; return false; }
    last = JSON.stringify(res.body);
    const entry = res.body.settled.find((s) => s && s.gid === gid);
    return entry && predicate(entry) ? entry : false;
  }, { timeoutMs: DELIVERY_DEADLINE_MS, intervalMs: POLL_INTERVAL_MS, label })
    .catch((error) => { throw new Error(`${error.message}; last queued read: ${last}`); });
}

/**
 * The SINGLE `owner_click` attestation the box recorded for `gid`, or null while it is not active.
 * `program_grants.attestation_json` is one object slot (lib/program/grants.js `attestOwnerClick`), so an
 * array here would itself be the "more than one click landed" bug this test exists to catch.
 */
function ownerClickAttestation(gid) {
  const row = readGrantRowOnBox(gid);
  if (!row || row.state !== 'active' || !row.attestation_json) return null;
  let attestation = null;
  try { attestation = JSON.parse(String(row.attestation_json)); } catch { return null; }
  if (!attestation || typeof attestation !== 'object' || Array.isArray(attestation)) return null;
  return attestation.kind === 'owner_click' ? attestation : null;
}

/** Step 2 of the brief: read the pending row THROUGH the hub (the fingerprint contract is asserted later). */
async function readPendingThroughHub(gid) {
  const pending = await apiWithHeaders(hub, 'GET', `/api/programs/grants/pending?session=${EM}`, undefined, browserCookie(hubDeviceToken));
  assert.equal(pending.status, 200, `GET pending through the hub: ${pending.status} ${pending.text.slice(0, 400)}`);
  assert.equal(pending.body.ok, true);
  const row = (pending.body.grants || []).find((grant) => grant.id === gid);
  assert.ok(row, `the hub lists the box's pending grant ${gid}: ${JSON.stringify(pending.body.grants)}`);
  return row;
}

/**
 * ("listPendingGrants rows and handleGetGrantCard's `grant` gain `fingerprint`"): the box's
 * own 32-hex fingerprint of the row. Asserted only once the transport-read failure is proven, so the
 * pre-evidence shows the whole pairing/mirror/503 chain rather than stopping at the first gap.
 */
function assertFingerprint(row) {
  assert.match(String(row && row.fingerprint || ''), /^[0-9a-f]{32}$/, `the pending row carries a 32-hex fingerprint: ${JSON.stringify(row)}`);
  return String(row.fingerprint);
}

/** Step 3 of the brief: stop the box and wait for the hub's card read to answer 503 + a transport code. */
async function stopBoxAndWaitForTransportRefusal(gid) {
  await stopBox();
  let last = null;
  const refusal = await waitFor(async () => {
    const res = await hubCard(gid);
    last = `${res.status} ${res.text.slice(0, 300)}`;
    if (res.status !== 503) return false;
    return TRANSPORT_CODES.has(String(res.body && res.body.code)) ? res : false;
  }, { timeoutMs: DELIVERY_DEADLINE_MS, intervalMs: POLL_INTERVAL_MS, label: `the hub's card read for ${gid} refuses 503 with a transport code while the box is down` })
    .catch((error) => { throw new Error(`${error.message}; last card read: ${last}`); });
  return refusal;
}

// -----------------------------------------------------------------------------------------------
// the happy path: queue while the box restarts, delivered exactly once on its return
// -----------------------------------------------------------------------------------------------

test('an Approve queued on the hub while the box restarts is delivered exactly once when the box is back', async (t) => {
  const gid = await filePendingGrantOnBox(2, 'push memda-oss wp4 restart');

  // 2. The pending row read THROUGH the hub.
  const pendingRow = await readPendingThroughHub(gid);

  // 3. Stop the box; the hub's card read must refuse with a transport code (never serves a stale card).
  const refusal = await stopBoxAndWaitForTransportRefusal(gid);
  t.diagnostic(`the hub's card read refused ${refusal.status} ${JSON.stringify(refusal.body && refusal.body.code)} while the box was down.`);

  // 4. Queue the approve on the hub — the row may not be decided while the box is away.
  const fingerprint = assertFingerprint(pendingRow);
  const clocks = grantClocksFromBox(gid);
  const queued = await hubQueue(gid, {
    verb: 'approve', fingerprint, expires_at: clocks.expires_at, pending_until: clocks.pending_until,
  });
  assert.equal(queued.status, 202, queueFailure(queued, 'POST queue (approve)'));
  assert.equal(queued.body.ok, true);
  assert.equal(queued.body.queued, true);
  assert.equal(queued.body.machine, boxInstanceId, 'the queued entry names the box that owns the grant');

  // While the box is away the grant cannot have moved.
  assert.equal(readGrantRowOnBox(gid).state, 'pending', 'the box grant is still pending while the box is down');

  // 5. Boot the box again on the same data dir and port; within the deadline the decision lands ONCE.
  const { reachMs } = await restartBox();
  t.diagnostic(`the hub reached the restarted box again after ${reachMs}ms.`);
  const settled = await waitForSettled(gid, (entry) => entry.outcome === 'delivered', `the hub settles ${gid} delivered after the box returns`);
  t.diagnostic(`the hub settled ${gid}: ${JSON.stringify(settled)}`);

  const attestation = await waitFor(() => ownerClickAttestation(gid), {
    timeoutMs: DELIVERY_DEADLINE_MS, intervalMs: POLL_INTERVAL_MS, label: `the box's ${gid} becomes active with an owner_click attestation`,
  }).catch((error) => {
    throw new Error(`${error.message}; box row: ${JSON.stringify(readGrantRowOnBox(gid))}\nbox log tail:\n${box.getLog ? box.getLog().slice(-2000) : ''}`);
  });
  assert.equal(attestation.owner_principal, 'owner', 'the click is attributed to the owner');
  t.diagnostic(`CONFIRMED: ${gid} is active on the box (owner_click, approver_hub=${JSON.stringify(attestation.approver_hub)}) and the hub settled it delivered.`);

  // One entry, settled once — the queue no longer lists it as pending.
  const after = await hubQueued();
  assert.equal(after.status, 200, `GET queued: ${after.status} ${after.text.slice(0, 300)}`);
  assert.equal((after.body.queued || []).filter((entry) => entry.gid === gid).length, 0, 'a delivered entry is no longer queued');
  assert.equal((after.body.settled || []).filter((entry) => entry.gid === gid).length, 1, 'exactly one settle record for the grant');
});

// -------------------------------------------------------------------------------------------------
// Variant (b) — Undo before hand-over: the entry is cancelled, the grant never moves
// -------------------------------------------------------------------------------------------------

test('variant (b): queue then cancel leaves the grant pending across the restart and settles cancelled', async (t) => {
  await ensureBoxUp();
  const gid = await filePendingGrantOnBox(3, 'push memda-oss wp4 cancel');
  const pendingRow = await readPendingThroughHub(gid);
  await stopBoxAndWaitForTransportRefusal(gid);

  const clocks = grantClocksFromBox(gid);
  const queued = await hubQueue(gid, {
    verb: 'approve', fingerprint: assertFingerprint(pendingRow), expires_at: clocks.expires_at, pending_until: clocks.pending_until,
  });
  assert.equal(queued.status, 202, queueFailure(queued, 'POST queue (approve)'));

  const cancelled = await hubQueue(gid, { cancel: true });
  assert.equal(cancelled.status, 200, queueFailure(cancelled, 'POST queue {cancel:true}'));
  assert.equal(cancelled.body.ok, true);
  assert.equal(cancelled.body.cancelled, true);

  await restartBox();
  const settled = await waitForSettled(gid, (entry) => entry.outcome === 'cancelled', `the hub settles ${gid} cancelled`);
  t.diagnostic(`(b): the hub settled ${gid}: ${JSON.stringify(settled)}`);

  // The cancelled entry has left the hub's queue — the causal barrier that no delivery can follow
  // (assert absence after a barrier, never after a delay).
  const after = await hubQueued();
  assert.equal(after.status, 200, `GET queued: ${after.status} ${after.text.slice(0, 300)}`);
  assert.equal((after.body.queued || []).filter((entry) => entry.gid === gid).length, 0, 'a cancelled entry is no longer queued');
  assert.equal((after.body.settled || []).filter((entry) => entry.gid === gid).length, 1, 'exactly one settle record for the grant');

  // The box grant is untouched, with no attestation.
  const row = readGrantRowOnBox(gid);
  assert.equal(row.state, 'pending', `a cancelled entry never decides the grant: ${JSON.stringify(row)}`);
  assert.ok(!row.attestation_json || row.attestation_json === 'null', 'a cancelled entry writes no attestation on the box');
});

// -----------------------------------------------------------------------------------------------
// Variant (c) — the card changed while the box was away: the box refuses, nothing moves
// -----------------------------------------------------------------------------------------------

test('variant (c): a queued approve with a WRONG fingerprint is refused card_changed and the grant stays pending', async (t) => {
  await ensureBoxUp();
  const gid = await filePendingGrantOnBox(4, 'push memda-oss wp4 stale');
  const pendingRow = await readPendingThroughHub(gid);
  await stopBoxAndWaitForTransportRefusal(gid);

  // The real fingerprint exists (so the refusal below is about the MISMATCH, not a missing field)…
  assertFingerprint(pendingRow);
  // …and the queued body deliberately carries a different one.
  const clocks = grantClocksFromBox(gid);
  const wrongFingerprint = 'f'.repeat(32);
  const queued = await hubQueue(gid, {
    verb: 'approve', fingerprint: wrongFingerprint, expires_at: clocks.expires_at, pending_until: clocks.pending_until,
  });
  assert.equal(queued.status, 202, queueFailure(queued, 'POST queue (approve, stale fingerprint)'));

  await restartBox();
  const settled = await waitForSettled(gid, (entry) => entry.outcome === 'refused', `the hub settles ${gid} refused`);
  assert.equal(settled.detail, 'card_changed', `the refusal names the mismatch: ${JSON.stringify(settled)}`);

  // The refused entry has left the hub's queue (the barrier), and the box grant never moved.
  const after = await hubQueued();
  assert.equal(after.status, 200, `GET queued: ${after.status} ${after.text.slice(0, 300)}`);
  assert.equal((after.body.queued || []).filter((entry) => entry.gid === gid).length, 0, 'a refused entry is no longer queued');
  assert.equal((after.body.settled || []).filter((entry) => entry.gid === gid).length, 1, 'exactly one settle record for the grant');

  const row = readGrantRowOnBox(gid);
  assert.equal(row.state, 'pending', `a fingerprint mismatch moves nothing: ${JSON.stringify(row)}`);
  assert.ok(!row.attestation_json || row.attestation_json === 'null', 'a refused entry writes no attestation on the box');
});
