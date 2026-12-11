'use strict';

// @test-inputs: ../lib/desktop-browser-claim.js ../lib/api/static.js ../lib/desktop-pairing-api.js ../lib/auth-rules/init/03.js ../lib/program/owner-auth.js ../lib/desktop-owner-priming.js

//
// TWO HALVES, one question: can an AGENT get owner authority, and can the OWNER's own browser get it
// without a ceremony?
//
//   HALF 1 (real server, real curl, real kernel): boot the REAL server (tests/helpers/server-fixture.js)
//  and hit it with real curl children of THIS agent session. That is the security claim — neither the
//   document GET nor the claim route hands an agent a `ctm_owner_device` cookie, and the owner-gated
//   pending read still answers 403 `owner_session_required`. The claim route answers 403
//  `local_browser_unproven` with a reason, which is the proof (not the table) refusing.
//
//  HALF 2: a row minted by the REAL `claimLocalBrowser` (proof seams injected, so
//   the kernel is not consulted) is then carried as the `ctm_owner_device` cookie through the REAL
//   resolver (`lib/desktop-owner-priming.js#primeOwnerDeviceRow`), the REAL owner gate
//   (`lib/program/owner-auth.js#ownerAuthOf`) and the REAL pending/approve handlers — proving the
//   credential the auto-claim writes is exactly the one branch (e) admits, and that the decision is
//   recorded as `desktop:<row>` with THIS machine as the approver hub.
//
// The attribution half is proven with real processes on Linux only here (this host is Linux); on
// another platform that half is skipped with its reason, exactly like local-browser-proof-agent.test.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');
const Database = require('better-sqlite3');

const { startServer } = require('../tests/helpers/server-fixture');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const claim = require('../lib/desktop-browser-claim');
const authStore = require('../lib/mobile-auth-store');
const desktopPairing = require('../lib/desktop-pairing');
const priming = require('../lib/desktop-owner-priming');
const ownerAuth = require('../lib/program/owner-auth');
const { createProgramStore } = require('../lib/storage/program-store');
const grantsModule = require('../lib/program/grants');
const programsApi = require('../lib/api/programs');

const LINUX = process.platform === 'linux';
const LINUX_ONLY = LINUX ? false : `browser attribution is proven with real processes on Linux only here (this host is ${process.platform})`;

// The refusal vocabulary the claim route may name; the exact one depends on how the host hides
// the curl's ancestry (a marker, a CTM pid, or "not a browser" at all) — every one is a refusal.
const CLAIM_REFUSALS = new Set([
  'not_loopback', 'socket_not_found', 'timeout', 'lookup_failed', 'unsupported_platform',
  'chain_unresolved', 'ctm_process', 'agent_marker', 'automation_browser', 'not_browser',
]);

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// =================================================================================================
// HALF 1 — the real server, real curl: an agent gets nothing
// =================================================================================================

/**
 * A real curl child of THIS agent session. `-D -` prints the response head (status line + headers) to
 * stdout and `-o <file>` the body, so both are read back without a second request. The child carries an
 * agent-session marker explicitly (the EM condition is "a curl an agent session spawned"), so the
 * chain refuses it under any runner.
 */
function runCurl(url, { method = 'GET', headers = [], bodyFile } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-sS', '-D', '-', '-o', bodyFile || '/dev/null', '--max-time', '20', '-X', method];
    for (const header of headers) args.push('-H', header);
    args.push(url);
    const child = spawn('curl', args, { env: { ...process.env, CTM_SESSION_ID: 'claim-agent-curl' } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

/** Split a `curl -D -` dump into `{status, headers}` (lower-cased header names; repeated ones joined). */
function parseHead(dump) {
  const text = String(dump || '');
  const blocks = text.split(/\r?\n\r?\n/).filter((block) => /^HTTP\//.test(block.trim()));
  const block = blocks.length ? blocks[blocks.length - 1] : text;
  const lines = block.split(/\r?\n/).filter(Boolean);
  const status = Number((/^HTTP\/[\d.]+\s+(\d+)/.exec(lines[0] || '') || [])[1] || 0);
  const headers = {};
  for (const line of lines.slice(1)) {
    const eq = line.indexOf(':');
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim().toLowerCase();
    const value = line.slice(eq + 1).trim();
    headers[name] = headers[name] ? `${headers[name]}, ${value}` : value;
  }
  return { status, headers };
}

function setCookiesNamed(headers, name) {
  const raw = headers['set-cookie'] || '';
  return raw.split(/,(?=[^;=]+=)/).map((part) => part.trim())
    .filter((part) => part.toLowerCase().startsWith(`${name.toLowerCase()}=`));
}

test('a real curl from this agent session gets NO ctm_owner_device cookie and 403 local_browser_unproven', { skip: LINUX_ONLY }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-claim-curl-data-'));
  const bodyFile = path.join(dataDir, 'body.json');
  let server = null;
  try {
    server = await startServer({ dataDir, readyTimeoutMs: hangGuardMsFor(__filename) });

    // (1) the DESKTOP DOCUMENT: the static hook runs the proof and must refuse this caller, so no
    //     Set-Cookie rides the HTML.
    const doc = parseHead((await runCurl(`${server.url}/index.html`, { bodyFile })).stdout);
    assert.equal(doc.status, 200, 'the document is served to the loopback caller');
    assert.deepEqual(setCookiesNamed(doc.headers, 'ctm_owner_device'), [],
      `an agent curl must not be handed the owner cookie: ${JSON.stringify(doc.headers)}`);

    // (2) the CLAIM ROUTE: 403 with the reason, and still no cookie.
    const claimRes = await runCurl(`${server.url}/api/auth/desktop-browser/claim`, { method: 'POST', bodyFile });
    const claimHead = parseHead(claimRes.stdout);
    assert.equal(claimHead.status, 403, `POST claim: ${claimRes.stdout.slice(0, 400)}`);
    assert.deepEqual(setCookiesNamed(claimHead.headers, 'ctm_owner_device'), [], 'a refused claim sets no cookie');
    const claimBody = JSON.parse(fs.readFileSync(bodyFile, 'utf8'));
    assert.equal(claimBody.ok, false);
    assert.equal(claimBody.code, 'local_browser_unproven');
    assert.ok(CLAIM_REFUSALS.has(claimBody.reason), `the refusal names a known reason, got ${claimBody.reason}`);

    // (3) An agent curl with NO cookie still cannot read the owner surface.
    const pendingRes = await runCurl(`${server.url}/api/programs/grants/pending?session=sess-em`, { bodyFile });
    const pendingHead = parseHead(pendingRes.stdout);
    assert.equal(pendingHead.status, 403, `GET pending: ${pendingRes.stdout.slice(0, 400)}`);
    const pendingBody = JSON.parse(fs.readFileSync(bodyFile, 'utf8'));
    assert.equal(pendingBody.code, 'owner_session_required');
  } finally {
    if (server) await server.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// =================================================================================================
// HALF 2 — the credential the auto-claim writes IS the one branch (e) admits
// =================================================================================================

const BOX_SELF = 'box-claim-self';
const EM = 'sess-em';
const TL = 'sess-tl';
// The mint is driven from THIS clock, but the read half of the round trip (`resolveDesktopTokenReadonly`
// via `primeOwnerDeviceRow`) runs on the store's OWN clock, which refuses a row whose `created_at` is
// older than `deviceTokenAbsoluteMaxMs()` (90 days). A frozen 2023 epoch would therefore be refused by
// the absolute cap before the branch under test is ever reached; anchoring to real now keeps the
// minted row inside its own lifetime.
const T0 = Date.now();
const GIT_TARGET = Object.freeze({ remote_url: 'git@github.com:owner/repo.git', ref: 'refs/heads/main', sha: 'a'.repeat(40) });
/** A routing key that names no pool, so the read falls through to the caller's own in-process handle. */
const NO_POOL = Object.freeze({ getDbPath: () => '' });

function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog', title: 'Program', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane', title: 'Lane', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL,
    createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', { ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z' });
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-11-05T00:00:00.000Z' });
  const clock = { t: T0 };
  const grants = grantsModule.createGrants({ store: mutate, db, now: () => clock.t });
  return { db, store, mutate, grants, clock, programId, ticketId };
}

function makeDbModule(w) {
  return {
    db: w.db,
    dbFor: () => w.db,
    getDomainDb: () => w.db,
    programStoreMutate: (op, args) => w.store.mutate(op, args),
    getSetting: (_key, def) => def,
    setSetting: () => {},
    flushWal: () => {},
  };
}

function ownerHandlers(w) {
  programsApi.configure({
    dbModule: makeDbModule(w),
    grants: w.grants,
    readJsonRequestBody: async (req) => JSON.parse(req.rawBody || '{}'),
    sendJsonResponse: null,
  });
  return programsApi._handlers();
}

function recorder() {
  return {
    status: 0, headers: null, body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function headerSink() {
  return {
    headers: {},
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    getHeader(name) { return this.headers[String(name).toLowerCase()]; },
  };
}

/** Mint a desktop-browser row with the REAL claim module, kernel lookup injected. */
async function mintViaClaim(deviceDb) {
  const req = {
    method: 'GET', url: '/index.html',
    headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/120' },
    socket: { encrypted: false, remoteAddress: '127.0.0.1' },
  };
  const res = headerSink();
  const result = await claim.claimLocalBrowser(req, res, {
    db: deviceDb,
    dbModule: NO_POOL,
    authStore,
    pairing: desktopPairing,
    selfInstanceId: () => BOX_SELF,
    now: () => T0,
    attributeLoopbackPeer: async () => ({ ok: true, pid: 4321, chain: [{ pid: 4321, exe: '/opt/google/chrome/chrome', name: 'chrome' }] }),
    localBrowserVerdict: () => ({ ok: true, browser: 'Chrome' }),
    ctmProcessPids: async () => new Set(),
  });
  const setCookie = res.getHeader('Set-Cookie');
  return { result, setCookie, token: setCookie ? decodeURIComponent(/ctm_owner_device=([^;]+)/.exec(setCookie)[1]) : '' };
}

/** A loopback request exactly as the browser sends it: the HttpOnly cookie + the loopback principal. */
function loopbackCookieReq(method, url, token, extra = {}) {
  return {
    method, url,
    headers: { cookie: `ctm_token=forged; ctm_owner_device=${encodeURIComponent(token)}; other=1`, ...(extra.headers || {}) },
    ctmAuth: { authenticated: true, isLoopback: true, source: 'loopback' },
    ...extra,
  };
}

test.before(() => desktopPairing.configure({ selfInstanceId: () => BOX_SELF }));
test.after(() => {
  desktopPairing._resetForTests();
  priming._resetForTests();
  claim._resetForTests();
});

test('the auto-claim mints ONE HttpOnly/SameSite=Strict row via the real store, and a second claim is a no-write already_claimed', async () => {
  const deviceDb = new Database(':memory:');
  OPEN_DBS.push(deviceDb);

  const first = await mintViaClaim(deviceDb);
  assert.equal(first.result.claimed, true, JSON.stringify(first.result));
  assert.ok(first.result.rowId, 'the claim names the row it minted');
  assert.deepEqual(Object.keys(first.result).sort(), ['claimed', 'rowId'], 'the raw token never appears in the result');
  assert.equal(first.result.token, undefined, 'the raw token never appears in the result');
  assert.match(first.setCookie, /^ctm_owner_device=/);
  assert.match(first.setCookie, /HttpOnly/);
  assert.match(first.setCookie, /SameSite=Strict/);
  assert.match(first.setCookie, /Path=\//);

  const row = authStore.resolveDesktopTokenReadonly(deviceDb, first.token);
  assert.equal(row.kind, 'desktop-browser');
  assert.equal(row.paired_via_instance_id, BOX_SELF, 'paired via THIS machine');
  assert.equal(row.expires_at > T0, true, 'the row carries an absolute expiry');

  // A SECOND document GET presents the cookie: `already_claimed`, and NOTHING is written.
  const before = deviceDb.prepare('SELECT COUNT(*) AS n FROM ctm_device_tokens').get().n;
  const again = await claim.claimLocalBrowser(
    loopbackCookieReq('GET', '/index.html', first.token),
    headerSink(),
    { db: deviceDb, dbModule: NO_POOL, authStore, pairing: desktopPairing, selfInstanceId: () => BOX_SELF },
  );
  assert.deepEqual(again, { claimed: false, reason: 'already_claimed', rowId: row.id });
  assert.equal(deviceDb.prepare('SELECT COUNT(*) AS n FROM ctm_device_tokens').get().n, before, 'no second row');
});

test('the claimed cookie row admits the pending read (200) and the approve (active) as client desktop:<row> with this hub as approver', async () => {
  const w = world();
  const grant = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, granteeSessionId: TL,
    action: 'git_push', target: GIT_TARGET, quote: 'push memda-oss deadbeef', ttlMs: 60_000,
  });
  assert.equal(grant.state, 'pending');

  const deviceDb = new Database(':memory:');
  OPEN_DBS.push(deviceDb);
  const { result, token } = await mintViaClaim(deviceDb);
  assert.equal(result.claimed, true);

  const handlers = ownerHandlers(w);

  // The resolver pre-step, then the SYNCHRONOUS gate — exactly the production order.
  const pendingReq = loopbackCookieReq('GET', `/api/programs/grants/pending?session=${EM}`, token);
  assert.equal(await priming.primeOwnerDeviceRow(pendingReq, { db: deviceDb, dbModule: NO_POOL, isOwnerAssertedRoute: () => true }), true);
  const auth = ownerAuth.ownerAuthOf(pendingReq);
  assert.equal(auth.ok, true);
  assert.equal(auth.client, `desktop:${result.rowId}`);
  assert.equal(auth.source, 'desktop-local');
  assert.equal(auth.approverHub, BOX_SELF, 'the approver hub is THIS machine');

  // The pending read is admitted for that credential.
  const pendingRes = recorder();
  await handlers.handleGetPendingGrants(pendingReq, pendingRes, new URL(`http://localhost/api/programs/grants/pending?session=${EM}`));
  assert.equal(pendingRes.status, 200, pendingRes.body);
  const pendingBody = JSON.parse(pendingRes.body);
  assert.equal(pendingBody.grants.length, 1);
  assert.equal(pendingBody.grants[0].id, grant.id);

  // The card mints the single-use nonce...
  const cardRes = recorder();
  await handlers.handleGetGrantCard(pendingReq, cardRes, grant.id);
  assert.equal(cardRes.status, 200, cardRes.body);
  const nonce = JSON.parse(cardRes.body).nonce;
  assert.ok(nonce, 'the card minted a nonce');

  // ...and the approve activates the grant, recording the desktop client + this hub.
  const decideReq = loopbackCookieReq('POST', `/api/programs/grants/${grant.id}/approve`, token, { rawBody: JSON.stringify({ nonce }) });
  assert.equal(await priming.primeOwnerDeviceRow(decideReq, { db: deviceDb, dbModule: NO_POOL, isOwnerAssertedRoute: () => true }), true);
  const decideRes = recorder();
  await handlers.handlePostGrantDecision(decideReq, decideRes, grant.id, 'approve');
  assert.equal(decideRes.status, 200, decideRes.body);
  assert.deepEqual(JSON.parse(decideRes.body), { ok: true, id: grant.id, state: 'active' });

  const decided = w.grants.readGrant(grant.id);
  assert.equal(decided.state, 'active');
  assert.equal(decided.attestation.client, `desktop:${result.rowId}`);
  assert.equal(decided.attestation.approver_hub, BOX_SELF);
  assert.equal(decided.attestation.owner_principal, 'owner');
});

test('the SAME loopback request with NO cookie is refused by the gate and moves no row', async () => {
  const w = world();
  const grant = await w.grants.requestGrant({
    programId: w.programId, emSessionId: EM, granteeSessionId: TL,
    action: 'git_push', target: GIT_TARGET, quote: 'push memda-oss deadbeef', ttlMs: 60_000,
  });
  const handlers = ownerHandlers(w);
  const bare = { method: 'GET', url: `/api/programs/grants/pending?session=${EM}`, headers: {}, ctmAuth: { authenticated: true, isLoopback: true, source: 'loopback' } };
  assert.equal(ownerAuth.ownerAuthOf(bare).ok, false, 'loopback alone is worth nothing');
  const res = recorder();
  await handlers.handleGetPendingGrants(bare, res, new URL(`http://localhost/api/programs/grants/pending?session=${EM}`));
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).code, 'owner_session_required');
  assert.equal(w.grants.readGrant(grant.id).state, 'pending', 'no row moved');
});
