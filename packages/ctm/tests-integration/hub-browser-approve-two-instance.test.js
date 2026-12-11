'use strict';

// @test-inputs: ../lib/remote-session-forward.js ../lib/program/owner-auth.js ../lib/desktop-owner-priming.js ../lib/api/programs/parts/02-handle-post.js ../lib/desktop-pairing.js

// the TWO-HUB proof.
//
// The promise: the OWNER's own browser, open on SOME hub that is not the machine holding the
// grant, can still read the pending approval card and click Approve — with no pairing ceremony, no
// Microsoft login and no agent credential. This file proves it against TWO REAL CTM PROCESSES.
//
// Topology (the harness of tests-integration/owner-asks-three-instance.test.js and
// tests-integration/hub-bridge-two-instance.test.js):
//
//   hub B  pool COORDINATOR (its own population assignment names B as its coordinator) AND the machine
//          that OWNS the EM session with the lone PENDING `git_push` grant. Its data dir holds the
//          program, its lane TL, the EM membership row and the pending `program_grants` row.
//   hub A  a MEMBER hub, NOT the coordinator. A pins B through the REAL `POST /api/machines` manifest
//          probe and then forwards a REAL create — so A records EM as a MIRROR of B (`getMirrorSessionMachine`
//          -> `source: 'create'`, lib/remote-machine-create.js `recordMirrorSession`). EM is therefore
//          LOCAL on B and a mirror on A.
//
//   The browser is on A. Because EM resolves as a MIRROR on A, A's
//   `GET /api/programs/grants/pending?session=<EM>` reaches the forwarder (lib/remote-session-forward.js
//   `maybeForwardSessionRequest`), which sees the route in OWNER_ASSERTED_ROUTES and either
//   speaks for the owner (minting `x-ctm-owner-assert`) or refuses the request ITSELF with 403
//   `owner_session_required` / `answeredBy: 'hub'`. B then answers the forwarded call and, under branch
//   (c) of lib/program/owner-auth.js `ownerAuthOf`, records the attestation as `hub:<A id>`.
//
// WHERE THE REFUSAL IS WRITTEN MATTERS, and the two negative shapes below pin both halves (lib/remote-session-forward.js:622-633): with NO cookie at all, A refuses LOCALLY and says so
// (`answeredBy: 'hub'`) without dialling. With a cookie that admits nobody (forged, or a real row
// paired via another machine) the cookie's mere PRESENCE means A forwards — signed, carrying the
// covered device header — and B decides (branches (d)/(e) both fail there), so the 403 is B's own and
// carries no `answeredBy`. A test that expects `answeredBy: 'hub'` on a cookie-bearing request is
// asserting the wrong hop.
//
// WHY THE COOKIE IS MINTED RATHER THAN CLAIMED. There is no real desktop browser in this integration
// tier: the proof (lib/desktop-browser-claim.js) resolves the loopback peer's process ancestry and
// is exercised with REAL browser processes by tests-integration/local-browser-proof-agent.test.js (an
// agent-spawned curl is refused) and tests-integration/desktop-browser-claim-curl.test.js (the real
// curl refusal plus the in-process claim -> cookie -> owner-gate round trip). What is NOT covered there
// is the cross-PROCESS half — A's own store row, the `ctm_owner_device` cookie, and A's hub-local
// primer/mint feeding B's branch (c) over a signed peer dial — which is exactly what this file proves.
// So the row is minted here with the SAME store helper the claim calls
// (`lib/mobile-auth-store.js#createDesktopDeviceToken`) and `paired_via_instance_id` is A's REAL minted
// instance id (read from A's `/api/instance/manifest`), which is the single fact branch (e) checks.
//
// The file runs the negative FIRST (no cookie -> the HUB refuses, and B never sees the request).
//
// No fetch is stubbed and no handler is called directly: every request travels the real HTTP gate, the
// real auth wall, the real router, the real mirror resolver, the real peer dial and the real grant
// handlers on both hosts.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { hangGuardMsFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const {
  hostEnv,
  api,
  readInstanceId,
  createOnBox,
  liveCreateFrame,
  configureRemotePair,
} = require('../tests/helpers/remote-pair');
// The shared peer-proof fixtures: the manifest member key, the roster push that delivers it, and the
// owner's coordinator pin (one copy, tests/helpers/peer-proof-fixture.js).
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

// The two hosts, the shared peer map and the pool they are both members of. Ids are FIXED by
// CTM_INSTANCE_TAG (never minted at boot — see tests-integration/member-relay-advertise.test.js), which
// is what lets the pool file be written before either process starts.
const HUB_A_TAG = 'ctm-hub-a';
const HUB_B_TAG = 'ctm-hub-b';
const ALL_TAGS = [HUB_A_TAG, HUB_B_TAG];
const TWO_PEER_TOKENS = ALL_TAGS.map((tag) => `${tag}=${tag}-peer-token`).join(',');
// The pool id is 12 chars of the RFC 4648 lowercase base32 alphabet (lib/machine-pool.js POOL_ID_RE).
const POOL_TOKEN = 'ctmpool1_wptwohubaaaa.wp5-two-hub-proof-secret';

// The runtime bearer the consume route's door checks (`requireRuntimeBearer` ->
// `resolveRuntimeGoalToken(process.env)` -> CTM_TOKEN). Set on BOTH hosts so the same token the tests
// present is the one the fixture booted with.
const RUNTIME_TOKEN = 'wp5-two-hub-runtime-token';

// The EM session (owned by B) and its one lane TL (the grantee). Arbitrary ids; the WS create carries
// the EM one verbatim, and the program rows are seeded under the TL one.
const EM = 'wp5-two-hub-em-0000-0000-00000001';
const TL = 'wp5-two-hub-tl-0000-0000-00000002';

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
 * and the DEFAULT DB layout — deliberately NOT `CTM_DB_DOMAIN_SPLIT=0`.
 *
 * Forcing the split off is what this test first tried, and it BREAKS the topology this file needs:
 * with `=0` a loopback `POST /api/machines` answers `{ok:true, machine:null}` — the machines-registry
 * read on the request path is refused (`[db-request-guard] ... op=all ... mode=throw`,
 * lib/machine-registry/parts/01-probe-agent.js) — so pairing pins no identity and every later
 * assertion is unreachable. Measured, not guessed: a 4-way isolation probe (pool file present/absent ×
 * split `'0'`/unset) returned a machine object for both split-unset combos and `null` for both `'0'`
 * combos. The default layout is therefore left alone, and the two direct-DB helpers below resolve the
 * file each table is really in.
 */
function twoHubEnv(tag) {
  return (port, url) => ({
    ...hostEnv(tag),
    CTM_SYNC_PEER_TOKENS: TWO_PEER_TOKENS,
    CTM_CANONICAL_PUBLIC_ORIGIN: url,
    CTM_TOKEN: RUNTIME_TOKEN,
  });
}

let tmpRoot = '';
let hubADir = '';
let hubBDir = '';
let hubA = null;
let hubB = null;
let hubAInstanceId = '';
let hubBInstanceId = '';
// A's desktop-browser cookie value, minted in `before` (see the file header). The raw token is the
// credential branch (e) reads; nothing else about the row is asserted here beyond `paired_via`.
let aDeviceToken = '';
let aDeviceRowId = '';
// B's program id (seeded in `before`); the pending grant is filed per case so a refusal can never
// disturb the positive case's row.
let programId = '';

/**
 * The physical file a table really lives in — probed, never assumed (the default layout splits
 * domains into sibling files). Two are probed and the one that actually holds the table wins:
 *
 *  - `task-manager.db` — the base file, which keeps everything base-resident. `ctm_device_tokens`
 *    is explicitly one of them (lib/db-domains.js `BASE_RESIDENT_TABLES`: the phone/desktop
 *    mobile-auth rows are LOCAL-ONLY and never extract), so the minted desktop row goes here.
 *  - `core.db` — the core domain, which holds the program store's tables (`program_lanes`,
 *    `program_grants`), created by the same `createProgramStore` the server writes through.
 *
 * Probing beats hardcoding: if either table is ever re-homed, this fails loudly here instead of
 * quietly seeding a file the server never reads.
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
  assert.fail(`${table} must live in one of ${candidates.join(', ')} under ${dir}`);
}

/**
 * Seed B's program / lane / members directly through the SAME store module the server writes with
 * (`createProgramStore(...).mutate`), pointed at B's own file — the brief's "through B's real store".
 * The store's own `ensureProgramStore` creates the schema, so this is a real row, not a hand-rolled one.
 */
function seedProgramOnB() {
  const db = new Database(hostDbFile(hubBDir, 'program_lanes'), { timeout: 5000 });
  try {
    const store = createProgramStore({ getCoreDb: () => db });
    const mutate = (op, args) => store.mutate(op, args);
    const id = mutate('programCreate', {
      slug: 'wp5-two-hub', title: 'two-hub proof', emCtmSessionId: EM, charterJson: '{"goal_md":"prove the owner browser on a member hub"}',
      createdAt: '2026-12-05T00:00:00.000Z',
    }).id;
    const ticketId = mutate('programLaneCreate', {
      programId: id, slug: 'wp5-lane', title: 'lane', laneClass: 'implementation', whySession: 'multi_wp',
      scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL,
      createdAt: '2026-12-05T00:00:00.000Z',
    }).ticket_id;
    mutate('programMemberUpsert', { ctmSessionId: TL, programId: id, role: 'tl', ticketId, joinedAt: '2026-12-05T00:00:00.000Z' });
    mutate('programMemberUpsert', { ctmSessionId: EM, programId: id, role: 'em', ticketId: null, joinedAt: '2026-12-05T00:00:00.000Z' });
    return id;
  } finally {
    db.close();
  }
}

/** File ONE pending `git_push` grant on B for the EM (its requester) and TL (its grantee). */
async function filePendingGrantOnB(seed, quote) {
  const db = new Database(hostDbFile(hubBDir, 'program_grants'), { timeout: 5000 });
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

/** B's own `program_grants` row, read straight off B's file (never off A). */
function readGrantRowOnB(id) {
  const db = new Database(hostDbFile(hubBDir, 'program_grants'), { readonly: true, fileMustExist: true, timeout: 5000 });
  try {
    return db.prepare('SELECT * FROM program_grants WHERE id = ?').get(id) || null;
  } finally {
    db.close();
  }
}

/** How many pending rows A's OWN file holds — the "A has no programs" control (always 0). */
function countGrantsOnA() {
  const file = path.join(hubADir, 'core.db');
  // A never ran a program, so its core.db (or the table in it) may not exist at all — that IS the 0.
  if (!fs.existsSync(file)) return 0;
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 5000 });
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'program_grants'").get();
    if (!row || !row.n) return 0; // A never ran a program, so the table may not exist at all
    return Number(db.prepare('SELECT COUNT(*) AS n FROM program_grants').get().n) || 0;
  } finally {
    db.close();
  }
}

/**
 * Mint A's OWN desktop-browser row with the store helper the real claim calls, `paired_via_instance_id`
 * = A's real minted instance id. Returns the raw token the browser would carry in `ctm_owner_device`.
 */
function mintDesktopRowOnA() {
  const db = new Database(hostDbFile(hubADir, 'ctm_device_tokens'), { timeout: 5000 });
  try {
    const { token, device } = authStore.createDesktopDeviceToken(db, {
      label: 'proof browser', scopes: ['read', 'respond'],
      pairedViaInstanceId: hubAInstanceId,
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
      nowMs: Date.now(),
    });
    assert.ok(token && device && device.id, 'the store minted a desktop row');
    return { token, rowId: device.id };
  } finally {
    db.close();
  }
}

/** The browser's own request: the HttpOnly cookie, nothing else. */
function browserCookie(token) {
  return { cookie: `ctm_token=forged; ctm_owner_device=${encodeURIComponent(token)}; other=1` };
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-browser-approve-'));
  hubADir = path.join(tmpRoot, 'hub-a');
  hubBDir = path.join(tmpRoot, 'hub-b');
  for (const dir of [hubADir, hubBDir]) {
    fs.mkdirSync(dir, { recursive: true });
    writePoolFile(dir);
  }

  hubA = await startServer({ dataDir: hubADir, env: twoHubEnv(HUB_A_TAG), readyTimeoutMs: HANG_GUARD_MS });
  hubB = await startServer({ dataDir: hubBDir, env: twoHubEnv(HUB_B_TAG), readyTimeoutMs: HANG_GUARD_MS });

  hubAInstanceId = await readInstanceId(hubA);
  hubBInstanceId = await readInstanceId(hubB);
  assert.notEqual(hubAInstanceId, hubBInstanceId, 'two genuinely distinct machines');

  // The REAL pins: each probe is the identity, so each registry row carries the other's own id.
  const aSeesB = await api(hubA, 'POST', '/api/machines', { url: hubB.url, displayName: 'coordinator hub' });
  assert.equal(aSeesB.status, 200, `A probes B: ${aSeesB.status} ${aSeesB.text.slice(0, 400)}`);
  assert.equal(aSeesB.body.machine.instanceId, hubBInstanceId);
  assert.equal(aSeesB.body.machine.health, 'reachable', 'A can dial B');
  const bSeesA = await api(hubB, 'POST', '/api/machines', { url: hubA.url, displayName: 'member hub' });
  assert.equal(bSeesA.status, 200, `B probes A: ${bSeesA.status} ${bSeesA.text.slice(0, 400)}`);
  assert.equal(bSeesA.body.machine.instanceId, hubAInstanceId);

  // A signs its peer dials with its own Ed25519 key and B proves that signature against the roster row
  // it holds for A — so A's member key must reach B (the production `POST /api/pool/roster` channel).
  await pushRosterWithKeys(hubB, hubBDir, hubBInstanceId, {
    [hubAInstanceId]: { memberKey: await manifestMemberKey(hubA), relayOrigins: [] },
  });

  // B is the pool coordinator: it is its OWN coordinator, and A's assignment names B.
  await pinCoordinator(hubB, hubBInstanceId, hubBInstanceId, 'hub B is the pool coordinator');
  await pinCoordinator(hubA, hubAInstanceId, hubBInstanceId, 'hub B coordinates the pool');

  // The mirror: A forwards a REAL create of EM to B. EM now lives on B, and A holds the registration
  // `getMirrorSessionMachine` reads (`source: 'create'`) — the whole reason A's owner route forwards.
  configureRemotePair({ hangGuardMs: HANG_GUARD_MS, wsUrl: wsUrlFor(hubA), boxInstanceId: hubBInstanceId });
  const ws = await connectTerminalWebSocket(wsUrlFor(hubA));
  try {
    const created = await createOnBox(null, liveCreateFrame({ id: EM, label: 'EM on B' }), 'A forwards the EM create to B', ws);
    assert.equal(created.frame.type, 'created', `B created the EM session: ${JSON.stringify(created.frame)}`);
    assert.equal(created.frame.machine, hubBInstanceId, 'the relayed frame names B');
  } finally {
    ws.close();
  }

  // B's program + lane + members, then A's own desktop-browser row (see the file header for why the
  // cookie is minted rather than claimed).
  programId = seedProgramOnB();
  const minted = mintDesktopRowOnA();
  aDeviceToken = minted.token;
  aDeviceRowId = minted.rowId;

  // precondition, asserted rather than assumed: the credential really is A's own.
  assert.equal(countGrantsOnA(), 0, 'A itself holds no program rows — every grant answer must come from B');
});

after(async () => {
  for (const srv of [hubA, hubB]) {
    if (!srv) continue;
    try { await srv.stop(); } catch { /* expected: an already-stopped host */ }
  }
  hubA = null;
  hubB = null;
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// =================================================================================================
// the negative FIRST: with NO cookie the HUB refuses and B never answers
// =================================================================================================

test('with NO cookie A refuses the three owner calls itself (403 owner_session_required, answeredBy hub) and B\'s grant stays pending', async () => {
  const grantId = await filePendingGrantOnB(2, 'push example-repo c3');

  // The pending read: the hub-local refusal, naming the box as the machine it would have dialled.
  const pending = await api(hubA, 'GET', `/api/programs/grants/pending?session=${EM}`);
  assert.equal(pending.status, 403, `GET pending: ${pending.status} ${pending.text.slice(0, 400)}`);
  assert.equal(pending.body.ok, false);
  assert.equal(pending.body.code, 'owner_session_required');
  assert.equal(pending.body.answeredBy, 'hub', 'the refusal is written by A, not relayed from B');
  assert.equal(pending.body.machine, hubBInstanceId, 'the refusal still names the machine that owns the EM');

  // The card and the decision are the same three-row owner set; both refuse identically.
  const card = await api(hubA, 'GET', `/api/programs/grants/${grantId}/card?session=${EM}`);
  assert.equal(card.status, 403, `GET card: ${card.status} ${card.text.slice(0, 400)}`);
  assert.equal(card.body.code, 'owner_session_required');
  assert.equal(card.body.answeredBy, 'hub');

  const approve = await api(hubA, 'POST', `/api/programs/grants/${grantId}/approve?session=${EM}`);
  assert.equal(approve.status, 403, `POST approve: ${approve.status} ${approve.text.slice(0, 400)}`);
  assert.equal(approve.body.code, 'owner_session_required');
  assert.equal(approve.body.answeredBy, 'hub');

  // The security claim: B's row never moved — the refusal was decided at the first hop, before any dial.
  assert.equal(readGrantRowOnB(grantId).state, 'pending', 'the grant is untouched on B');
});

// =================================================================================================
// the positive: with ONLY the desktop cookie the owner's click crosses the hub boundary
// =================================================================================================

test('with ONLY the desktop cookie, A forwards pending/card/approve to B; B attests hub:<A>, owner, approver_hub=<A>, and the grant consumes once', async () => {
  const grantId = await filePendingGrantOnB(3, 'push example-repo c2');
  const cookie = browserCookie(aDeviceToken);

  // (1) GET pending -> 200 and it lists B's grant. The row exists ONLY on B, so a 200 with this id is
  //     proof the answer crossed the hub boundary.
  const pending = await apiWithHeaders(hubA, 'GET', `/api/programs/grants/pending?session=${EM}`, undefined, cookie);
  assert.equal(pending.status, 200, `GET pending: ${pending.status} ${pending.text.slice(0, 400)}`);
  assert.equal(pending.body.ok, true);
  const listed = (pending.body.grants || []).map((grant) => grant.id);
  assert.ok(listed.includes(grantId), `B's grant is listed: ${JSON.stringify(pending.body.grants)}`);

  // (2) GET card -> the single-use nonce, minted by B.
  const card = await apiWithHeaders(hubA, 'GET', `/api/programs/grants/${grantId}/card?session=${EM}`, undefined, cookie);
  assert.equal(card.status, 200, `GET card: ${card.status} ${card.text.slice(0, 400)}`);
  const nonce = card.body.nonce;
  assert.ok(typeof nonce === 'string' && nonce.length >= 16, `B minted a nonce: ${JSON.stringify(card.body)}`);

  // (3) POST approve -> the row goes active, decided on B.
  const approve = await apiWithHeaders(hubA, 'POST', `/api/programs/grants/${grantId}/approve?session=${EM}`, { nonce }, cookie);
  assert.equal(approve.status, 200, `POST approve: ${approve.status} ${approve.text.slice(0, 400)}`);
  assert.deepEqual(approve.body, { ok: true, id: grantId, state: 'active' });

  // (4) B's OWN row carries the attribution: A's cookie was turned into A's assertion, and B
  //     recorded the PROVEN signer as the approver hub.
  const row = readGrantRowOnB(grantId);
  assert.ok(row, 'the grant row is on B');
  assert.equal(row.state, 'active');
  const attestation = JSON.parse(row.attestation_json);
  assert.equal(attestation.client, `hub:${hubAInstanceId}`, 'the decision names the hub that vouched');
  assert.equal(attestation.owner_principal, 'owner');
  assert.equal(attestation.approver_hub, hubAInstanceId, 'the approver hub is A, not B');
  assert.equal(countGrantsOnA(), 0, 'A still holds no grant row — the state change happened on B');

  // (5) The grant is CONSUMABLE on B by its grantee (the lane TL), exactly once.
  const first = await apiWithHeaders(hubB, 'POST', `/api/programs/grants/${grantId}/consume`, {}, {
    Authorization: `Bearer ${RUNTIME_TOKEN}`, 'X-CTM-Session-Id': TL,
  });
  assert.equal(first.status, 200, `first consume: ${first.status} ${first.text.slice(0, 400)}`);
  assert.equal(first.body.ok, true);
  const second = await apiWithHeaders(hubB, 'POST', `/api/programs/grants/${grantId}/consume`, {}, {
    Authorization: `Bearer ${RUNTIME_TOKEN}`, 'X-CTM-Session-Id': TL,
  });
  assert.equal(second.status, 409, `second consume: ${second.status} ${second.text.slice(0, 400)}`);
  assert.equal(second.body.ok, false);
  assert.equal(readGrantRowOnB(grantId).state, 'consumed');
});

// =================================================================================================
// Probes — shapes the brief does not list, each a boundary the credential must not cross
// =================================================================================================

test('probe: a FORGED cookie value admits nothing — A forwards it (any cookie is), B refuses it, and B\'s grant is untouched', async () => {
  const grantId = await filePendingGrantOnB(4, 'push example-repo forged');
  const forged = browserCookie('ctm_owner_device_forged_value_that_matches_no_row');
  const pending = await apiWithHeaders(hubA, 'GET', `/api/programs/grants/pending?session=${EM}`, undefined, forged);
  assert.equal(pending.status, 403, `forged cookie: ${pending.status} ${pending.text.slice(0, 400)}`);
  assert.equal(pending.body.code, 'owner_session_required');
  // (lib/remote-session-forward.js:622-633): a request that CARRIES a cookie is FORWARDED —
  // signed, with the covered device header — and the BOX decides (branches (d)/(e)). The hub-local
  // `answeredBy:'hub'` refusal fires ONLY when there is no cookie at all (the case above, which
  // asserts it). So this refusal is B's own, and it names no hub.
  assert.equal(pending.body.answeredBy, undefined, 'a present cookie is forwarded — the BOX refuses here, not the hub');
  assert.equal(readGrantRowOnB(grantId).state, 'pending');
});

test('probe: a REAL row paired via a DIFFERENT machine is refused (branch (e) checks paired_via, not the row\'s existence)', async () => {
  // A second row, minted the same way but paired via a stranger's instance id: the store finds it, the
  // gate does not admit it for A.
  const db = new Database(hostDbFile(hubADir, 'ctm_device_tokens'), { timeout: 5000 });
  let strangerToken = '';
  try {
    const minted = authStore.createDesktopDeviceToken(db, {
      label: 'wrong-machine row', scopes: ['read', 'respond'],
      pairedViaInstanceId: 'ctm-instance-not-this-hub',
      userAgent: 'Mozilla/5.0', nowMs: Date.now(),
    });
    strangerToken = minted.token;
  } finally {
    db.close();
  }
  const grantId = await filePendingGrantOnB(5, 'push example-repo wrong-machine');
  const pending = await apiWithHeaders(hubA, 'GET', `/api/programs/grants/pending?session=${EM}`, undefined, browserCookie(strangerToken));
  assert.equal(pending.status, 403, `wrong-machine cookie: ${pending.status} ${pending.text.slice(0, 400)}`);
  assert.equal(pending.body.code, 'owner_session_required');
  assert.equal(pending.body.answeredBy, undefined, 'the box refuses it — a cookie present means no hub-local refusal');
  assert.equal(readGrantRowOnB(grantId).state, 'pending');
});

test('probe: the card nonce is SINGLE USE — a replay of the same approve body is refused and moves no row', async () => {
  const grantId = await filePendingGrantOnB(6, 'push example-repo replay');
  const cookie = browserCookie(aDeviceToken);
  const card = await apiWithHeaders(hubA, 'GET', `/api/programs/grants/${grantId}/card?session=${EM}`, undefined, cookie);
  assert.equal(card.status, 200, card.text.slice(0, 300));
  const body = { nonce: card.body.nonce };

  const first = await apiWithHeaders(hubA, 'POST', `/api/programs/grants/${grantId}/approve?session=${EM}`, body, cookie);
  assert.equal(first.status, 200, `first approve: ${first.status} ${first.text.slice(0, 300)}`);
  assert.equal(first.body.state, 'active');

  // B claims the nonce BEFORE the state change, so the replay reaches B and is refused THERE (403
  // owner_auth_required) — the row is already active and is not re-opened.
  const replay = await apiWithHeaders(hubA, 'POST', `/api/programs/grants/${grantId}/approve?session=${EM}`, body, cookie);
  assert.equal(replay.status, 403, `replayed approve: ${replay.status} ${replay.text.slice(0, 300)}`);
  assert.equal(replay.body.code, 'owner_auth_required');
  assert.equal(readGrantRowOnB(grantId).state, 'active');
});

test('probe: consume by a session that is NOT the grantee is refused (the approval mints no authority for anyone else)', async () => {
  const grantId = await filePendingGrantOnB(7, 'push example-repo not-grantee');
  const cookie = browserCookie(aDeviceToken);
  const card = await apiWithHeaders(hubA, 'GET', `/api/programs/grants/${grantId}/card?session=${EM}`, undefined, cookie);
  assert.equal(card.status, 200, card.text.slice(0, 300));
  const approve = await apiWithHeaders(hubA, 'POST', `/api/programs/grants/${grantId}/approve?session=${EM}`, { nonce: card.body.nonce }, cookie);
  assert.equal(approve.status, 200, approve.text.slice(0, 300));
  assert.equal(readGrantRowOnB(grantId).state, 'active');

  const stranger = await apiWithHeaders(hubB, 'POST', `/api/programs/grants/${grantId}/consume`, {}, {
    Authorization: `Bearer ${RUNTIME_TOKEN}`, 'X-CTM-Session-Id': 'wp5-two-hub-stranger-0000-000003',
  });
  assert.equal(stranger.status, 409, `stranger consume: ${stranger.status} ${stranger.text.slice(0, 300)}`);
  assert.equal(stranger.body.ok, false);
  assert.equal(stranger.body.code, 'not_grantee');
  assert.equal(readGrantRowOnB(grantId).state, 'active', 'a refused consume spends nothing');

  // ...and the real grantee still can.
  const grantee = await apiWithHeaders(hubB, 'POST', `/api/programs/grants/${grantId}/consume`, {}, {
    Authorization: `Bearer ${RUNTIME_TOKEN}`, 'X-CTM-Session-Id': TL,
  });
  assert.equal(grantee.status, 200, `grantee consume: ${grantee.status} ${grantee.text.slice(0, 300)}`);
  assert.equal(grantee.body.ok, true);
});

test('probe: with no Authorization header the consume door refuses 401 (the runtime bearer is still the only door)', async () => {
  const grantId = await filePendingGrantOnB(8, 'push example-repo no-bearer');
  const res = await apiWithHeaders(hubB, 'POST', `/api/programs/grants/${grantId}/consume`, {}, { 'X-CTM-Session-Id': TL });
  assert.equal(res.status, 401, `no bearer: ${res.status} ${res.text.slice(0, 300)}`);
  assert.equal(res.body.error, 'caller_unauthenticated');
  assert.equal(readGrantRowOnB(grantId).state, 'pending');
});

// Keep the minted row id visible to a future probe without a lint-unused binding.
test('probe: the minted desktop row names THIS hub as its pairing machine', () => {
  assert.ok(aDeviceRowId, 'the row id is recorded');
  const db = new Database(hostDbFile(hubADir, 'ctm_device_tokens'), { readonly: true, fileMustExist: true, timeout: 5000 });
  try {
    const row = db.prepare('SELECT * FROM ctm_device_tokens WHERE id = ?').get(aDeviceRowId);
    assert.equal(row.kind, 'desktop-browser');
    assert.equal(row.paired_via_instance_id, hubAInstanceId);
    assert.ok(Number(row.expires_at) > Date.now(), 'the row is inside its lifetime');
  } finally {
    db.close();
  }
});
