'use strict';

// Reverse join: an outbound-only box joins a coordinator's pool.
//
// The REVERSE-JOIN acceptance suite: an outbound-only box M asks a coordinator C to join C's pool
// (M dials C; C cannot dial M), the owner approves on C, and M polls exactly once for the grant.
//
// WHERE THE BOUNDARIES ARE DRAWN
//   * The COORDINATOR side (create → poll → approve/deny, the store, the owner card) is driven
//     in-process against a real cloned database (tests/helpers/temp-db.js — never a bare
//     `db.initDb()`), through the REAL route handlers and, for the phase claim, the REAL
//     lib/api-router dispatch in phase 'api-cloudflare'. That is the phase server.js dispatches BEFORE
//     the /api auth wall, so a route the router reaches ONLY in that phase is proven pre-auth; one
//     registered in the default 'api' phase is not reachable there at all.
//   * No fixture SERVER is booted: a booted child adds request-path main-DB tuples that
//     tests/request-zone-baseline.json — a generated file — would have to be hand-extended for, which
//     the repo forbids. The trade is recorded as a doubt in the report.
//   * The MEMBER side is driven through `joinOutbound` with injected seams, so the ORDERING
//     claim ("the origin is proved before a single byte is sent") is checked with a fetch spy and no
//     network at all.
//
// Wall-clock never matters: the store takes the clock as an argument, so the 10-minute expiry is
// exercised by arithmetic, not by waiting.

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

const tempDb = require('../tests/helpers/temp-db');
const store = require('../lib/machine-pairing-requests-store');
const api = require('../lib/api/machine-pairing-requests');
const { joinOutbound, startJoinOutbound, pollJoinOutbound } = require('../lib/machine-pairing-join-outbound');
const apiRouter = require('../lib/api-router');
const { normalizeJoinMembers, applyPoolJoin } = require('../lib/pool-adopt');

const T0 = 1_700_000_000_000; // a fixed instant; the store takes its clock as an argument
const POOL_TOKEN = 'ctmpool1_reversepool.abcdefghijklmnopqrstuvwxyz0123456789';
const MEMBER_KEY = Buffer.from('member-public-key-spki').toString('base64');

// The principal shapes lib/auth-rate-limit.js `isOwnerPrincipal` distinguishes.
const OWNER_AUTH = Object.freeze({ authenticated: true, source: 'microsoft-owner-session', principal: { kind: 'owner' } });
const RELAYED_PEER_AUTH = Object.freeze({ authenticated: true, source: 'reach-grant', kind: 'peer' });

let _registered = false;
function ensureRegistered() {
  if (_registered) return;
  api.register();
  _registered = true;
}

// --- a real cloned database, with the module (not a raw handle) as the db object -----------------
//
// `deps.db` in production is the db MODULE (server/init/13.js hands it `S.dbModule`), which exposes
// `dbFor(table)` but no top-level `prepare()` — exactly the shape the example tests under
// tests-integration/ build with this pattern. Never `db.initDb()` bare; the helper opens the clone.

async function withTempDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-mpair-'));
  const prev = process.env.CTM_DATA_DIR;
  process.env.CTM_DATA_DIR = dir;
  delete require.cache[require.resolve('../db')];
  const dbModule = require('../db');
  try {
    tempDb.cloneDb(dir, { name: 'task-manager.db', dbModule });
    await fn(dbModule, dir);
  } finally {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* best-effort teardown */ }
    delete require.cache[require.resolve('../db')];
    if (prev === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The `prepare()`-capable handle for the requests table, resolved the same way the route module does. */
function raw(db) {
  return typeof db.prepare === 'function' ? db : db.dbFor('machine_pairing_requests');
}

/** A minimal MachinePool double: the ops a grant/registration touches, all observable. */
function fakePool(over = {}) {
  const members = new Set(over.members || []);
  return {
    _members: members,
    ensurePool: async () => (over.hasPool === false ? null : POOL_TOKEN),
    hasPool: () => over.hasPool !== false,
    addMember: async (id) => { members.add(String(id)); },
    isMember: (id) => members.has(String(id)),
    members: () => [...members],
    rosterVersion: () => (over.revision === undefined ? 0 : over.revision),
    bumpRoster: async () => 0,
  };
}

function fakeRegistry() {
  const state = { changes: 0 };
  return { noteRegistryChanged: () => { state.changes += 1; }, _state: state };
}

/** Bind the api module to `db`; returns the fakes so a test can inspect what the handler did. */
function configureApi({ db, pool = fakePool(), registry = fakeRegistry() } = {}) {
  api.configure({
    db,
    pool,
    registry,
    // The source address is the rate-limit key pre-auth; a per-request field keeps it deterministic.
    remoteIp: (req) => String((req && req._ipKey) || ''),
  });
  return { pool, registry };
}

// --- synthetic HTTP ----------------------------------------------------------------------------

function makeReq(body, { headers = {}, ip = '', auth } = {}) {
  const rawBody = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body));
  const req = Readable.from(rawBody === null ? [] : [Buffer.from(rawBody)]);
  req.method = 'POST';
  req.url = '/';
  req.headers = { 'content-type': 'application/json', ...headers };
  req._ipKey = ip;
  if (auth) req.ctmAuth = auth;
  return req;
}

function makeRes() {
  const res = { statusCode: 0, headers: null, body: '' };
  res.writeHead = (code, headers) => { res.statusCode = code; res.headers = headers || {}; };
  res.end = (chunk) => { if (chunk !== undefined && chunk !== null) res.body += String(chunk); };
  return res;
}

function parsed(res) {
  try { return JSON.parse(res.body); } catch { return null; }
}

/** Drive one REAL handler (never a copy of its logic). */
async function call(handler, body, opts = {}) {
  const res = makeRes();
  await handler(makeReq(body, opts), res, ...(opts.args || []));
  return { status: res.statusCode, json: parsed(res), text: res.body };
}

/** Drive the REAL router in a phase, exactly as server.js dispatches it. */
async function dispatch(method, pathname, body, phase = 'api-cloudflare') {
  const res = makeRes();
  const req = makeReq(body);
  req.method = method;
  const url = new URL(`http://127.0.0.1${pathname}`);
  const handled = await apiRouter.dispatchApi(req, res, url, { phase, perfTracker: null });
  return { handled, status: res.statusCode, json: parsed(res), text: res.body };
}

function createBody(over = {}) {
  return { name: 'outbound-box', memberKey: MEMBER_KEY, instanceId: 'inst-member-1', compare: '123456', ...over };
}

async function createRequest(db, over = {}) {
  const res = await call(api.handleCreate, createBody(over), { ip: over.ip || '10.0.0.9' });
  assert.equal(res.status, 201, `create failed: ${res.status} ${res.text}`);
  return res.json;
}

async function approve(db, requestId) {
  const res = await call(api.handleApprove, undefined, { args: [requestId], auth: OWNER_AUTH });
  assert.equal(res.status, 200, `approve failed: ${res.status} ${res.text}`);
  return res.json;
}

async function poll(requestId, secret) {
  return call(api.handlePoll, { secret }, { args: [requestId] });
}

// ===============================================================================================
// Request → approve → poll yields the grant EXACTLY ONCE, then 'consumed'
// ===============================================================================================

test('create → approve → the first poll yields the grant once, the second reads consumed', async () => {
  await withTempDb(async (db) => {
    const { pool } = configureApi({ db });
    const created = await createRequest(db);
    assert.ok(created.requestId, 'create mints a request id');
    assert.ok(created.secret, 'create returns the one-time poll secret');
    assert.equal(Number.isFinite(created.expiresAt), true, 'create returns an expiry');

    // Before any decision the poll reads pending — and a pending poll yields NO grant.
    const pending = await poll(created.requestId, created.secret);
    assert.equal(pending.status, 200);
    assert.equal(pending.json.state, 'pending');
    assert.equal(pending.json.grant, undefined, 'a pending poll never carries a grant');

    await approve(db, created.requestId);

    const first = await poll(created.requestId, created.secret);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.state, 'approved');
    const grant = first.json.grant;
    assert.ok(grant && typeof grant === 'object', 'the approved poll carries a grant');
    assert.equal(grant.token, POOL_TOKEN, 'the grant carries the pool secret');
    assert.equal(grant.poolId, 'reversepool', 'and the pool id parsed from it');
    assert.equal(grant.roster, grant.version, 'roster and version are the same roster version');
    assert.equal(Number.isFinite(grant.version), true, 'the roster version is a number');
    assert.ok(Array.isArray(grant.members), 'the grant carries a membership set');
    assert.equal(pool.isMember('inst-member-1'), true, 'approving registered M in the roster');

    // The second poll reads consumed — never a second grant.
    const second = await poll(created.requestId, created.secret);
    assert.equal(second.status, 200);
    assert.equal(second.json.state, 'consumed');
    assert.equal(second.json.grant, undefined, 'exactly-once: no second grant');
  });
});

test('the grant the coordinator hands over installs through the existing applyPoolJoin', async () => {
  await withTempDb(async (db) => {
    configureApi({ db });
    const created = await createRequest(db);
    await approve(db, created.requestId);
    const grant = (await poll(created.requestId, created.secret)).json.grant;

    // Unit level: the grant's own fields normalize into the member rows the join path stores.
    const members = normalizeJoinMembers(grant.members, 'inst-self');
    assert.ok(Array.isArray(members), 'normalizeJoinMembers accepts the grant membership set');

    // And applyPoolJoin consumes it with no translation layer.
    const seen = {};
    const adopted = await applyPoolJoin(
      { token: grant.token, version: grant.version, members: grant.members },
      {
        selfInstanceId: 'inst-self',
        pool: { adopt: async (payload) => { seen.adopt = payload; } },
        db: { replaceRosterMachines: async (payload) => { seen.roster = payload; } },
        registry: { noteRegistryChanged: () => { seen.noted = true; } },
      },
    );
    assert.equal(seen.adopt.token, grant.token, 'applyPoolJoin adopts the same pool secret');
    assert.equal(seen.adopt.roster, grant.version, 'and the same roster version');
    assert.equal(seen.noted, true, 'and it notifies the registry');
    assert.equal(adopted.instanceId, 'inst-self');
  });
});

// ===============================================================================================
// Deny → 'denied'; the 10-minute clock → 'expired'; neither ever yields a grant
// ===============================================================================================

test('a denied request reads denied on every poll and never yields a grant', async () => {
  await withTempDb(async (db) => {
    configureApi({ db });
    const created = await createRequest(db);
    const denied = await call(api.handleDeny, undefined, { args: [created.requestId], auth: OWNER_AUTH });
    assert.equal(denied.status, 200, denied.text);
    assert.equal(denied.json.request.state, 'denied');

    for (const _ of [1, 2]) {
      const res = await poll(created.requestId, created.secret);
      assert.equal(res.status, 200);
      assert.equal(res.json.state, 'denied');
      assert.equal(res.json.grant, undefined, 'a denied request never yields a grant');
    }
  });
});

test('a request whose 10 minutes have passed reads expired and never yields a grant', async () => {
  await withTempDb(async (db) => {
    configureApi({ db });
    // The store is handle-only by design (production resolves the handle once in the route module);
    // a direct caller resolves it the same way.
    const handle = raw(db);
    // Minted at T0 with the real TTL; read back at T0 + TTL the arithmetic alone makes it expired.
    const created = store.createMachinePairingRequest(handle, {
      body: createBody(), remoteIp: '10.0.0.9', nowMs: T0,
    });
    const requestId = created.request.id;
    assert.equal(
      store.machinePairingRequestState(store.getMachinePairingRequest(handle, requestId), T0 + store.DEFAULT_REQUEST_TTL_MS),
      'expired',
      'the store folds the 10-minute clock into the state',
    );

    // The poll handler reads the row with the real clock; move the row into the past and poll.
    raw(db).prepare('UPDATE machine_pairing_requests SET expires_at = ? WHERE id = ?').run(T0, requestId);
    const res = await poll(requestId, created.secret);
    assert.equal(res.status, 200);
    assert.equal(res.json.state, 'expired');
    assert.equal(res.json.grant, undefined, 'an expired request never yields a grant');

    // The owner cannot resurrect it: an approval of an expired request is refused.
    const approval = await call(api.handleApprove, undefined, { args: [requestId], auth: OWNER_AUTH });
    assert.equal(approval.status, 400, approval.text);
    assert.equal(approval.json.error, 'machine_pairing_request_expired');
  });
});

// ===============================================================================================
// A pending request survives a coordinator restart
// ===============================================================================================

test('a pending request is a durable row, not module state — it survives a restart', async () => {
  await withTempDb(async (db, dir) => {
    configureApi({ db });
    const created = await createRequest(db);

    // Restart the coordinator: close the handle and re-open the SAME file. The store keeps no state.
    db.closeDb({ checkpointMode: 'NONE' });
    delete require.cache[require.resolve('../db')];
    const reopened = require('../db');
    tempDb.restartClonedDb(reopened, path.join(dir, 'task-manager.db'));
    configureApi({ db: reopened });

    const survivor = store.getMachinePairingRequest(raw(reopened), created.requestId);
    assert.ok(survivor, 'the request row is still there after the restart');
    assert.equal(survivor.instanceId, 'inst-member-1');

    const res = await poll(created.requestId, created.secret);
    assert.equal(res.status, 200);
    assert.equal(res.json.state, 'pending', 'and it is still pollable exactly as before');
  });
});

// ===============================================================================================
// Pre-auth admission, owner-only decisions, and the 5-per-10-minute source bucket
// ===============================================================================================

test('request and poll are registered PRE-AUTH (phase api-cloudflare), the rest post-auth', async () => {
  ensureRegistered();
  const mine = apiRouter.listRegisteredRoutes().filter((route) => route.group === 'machine-pairing-requests');
  const phaseOf = (method, kind, spec) => mine.find((r) => r.method === method && r.kind === kind && r.spec === spec)?.phase || 'api';

  assert.equal(phaseOf('POST', 'exact', '/api/machine-pairing/requests'), 'api-cloudflare');
  assert.equal(phaseOf('POST', 'regex', '^\\/api\\/machine-pairing\\/requests\\/([^/]+)\\/poll$'), 'api-cloudflare');
  // The read + M's own driver are ordinary authorised routes.
  assert.equal(phaseOf('GET', 'exact', '/api/machine-pairing/requests'), 'api');
  assert.equal(phaseOf('POST', 'regex', '^\\/api\\/machine-pairing\\/requests\\/([^/]+)\\/approve$'), 'api');
  assert.equal(phaseOf('POST', 'regex', '^\\/api\\/machine-pairing\\/requests\\/([^/]+)\\/deny$'), 'api');
  assert.equal(phaseOf('POST', 'exact', '/api/machine-pairing/join-outbound'), 'api');
  assert.equal(phaseOf('GET', 'exact', '/api/machine-pairing/join-outbound'), 'api', 'the status read is post-auth too');
});

test('the dispatcher reaches create/poll pre-auth with NO credential, and not in the post-auth phase', async () => {
  ensureRegistered();
  await withTempDb(async (db) => {
    configureApi({ db });

    // Post-auth phase: nothing of ours matches — a relayed, unauthenticated caller gets no route here.
    const denied = await dispatch('POST', '/api/machine-pairing/requests', createBody(), 'api');
    assert.equal(denied.handled, false, 'the create route is NOT reachable in the post-auth phase');

    // Pre-auth phase: both routes answer with no credential on the request at all.
    const created = await dispatch('POST', '/api/machine-pairing/requests', createBody());
    assert.equal(created.handled, true, 'the pre-auth phase dispatches the create route');
    assert.equal(created.status, 201, created.text);
    const res = await dispatch('POST', `/api/machine-pairing/requests/${created.json.requestId}/poll`, { secret: created.json.secret });
    assert.equal(res.handled, true);
    assert.equal(res.status, 200);
    assert.equal(res.json.state, 'pending');
  });
});

test('approve/deny/dismiss with a relayed non-owner principal is refused 403 owner_only', async () => {
  await withTempDb(async (db) => {
    configureApi({ db });
    const created = await createRequest(db);

    for (const handler of [api.handleApprove, api.handleDeny, api.handleDismiss]) {
      const res = await call(handler, undefined, { args: [created.requestId], auth: RELAYED_PEER_AUTH });
      assert.equal(res.status, 403, `${handler.name} must refuse a non-owner principal`);
      assert.equal(res.json.error, 'owner_only');
    }
    // An anonymous (relay-origin, no owner session) caller is refused the same way.
    const anon = await call(api.handleApprove, undefined, { args: [created.requestId] });
    assert.equal(anon.status, 403);
    assert.equal(anon.json.error, 'owner_only');

    // The refusals decided nothing: the request is still pending and still pollable.
    assert.equal((await poll(created.requestId, created.secret)).json.state, 'pending');
  });
});

test('the 6th request in 10 minutes from one source is refused 429 (per source)', async () => {
  await withTempDb(async (db) => {
    configureApi({ db });
    for (let i = 0; i < store.RATE_MAX_PER_WINDOW; i += 1) {
      const res = await call(api.handleCreate, createBody({ name: `box-${i}` }), { ip: '10.1.1.1' });
      assert.equal(res.status, 201, `request ${i + 1} of the window is admitted`);
    }
    const sixth = await call(api.handleCreate, createBody({ name: 'box-6' }), { ip: '10.1.1.1' });
    assert.equal(sixth.status, 429, sixth.text);
    assert.equal(sixth.json.error, 'machine_pairing_request_rate_limited');

    // A DIFFERENT source has its own bucket — the limit is per source, never global.
    const other = await call(api.handleCreate, createBody({ name: 'box-other' }), { ip: '10.2.2.2' });
    assert.equal(other.status, 201, 'another source is not throttled by this one');
  });
});

// ===============================================================================================
// M's POST returns at once (202 + compare code) and polls in the background; GET reports it
// ===============================================================================================

/** A gate the test releases to let the coordinator's /poll answer through, so 'pending' is observable. */
function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/** A fake coordinator: create answers at once, poll waits on the gate the test controls. */
function gatedCoordinator(create = { requestId: 'mpair_1', secret: 'sekret', card: { text: 'card', compare: '111222' } }) {
  const gate = deferred();
  const posted = [];
  const fetchImpl = async (url, init) => {
    posted.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
    if (String(url).endsWith('/api/machine-pairing/requests')) {
      return { status: 201, text: async () => JSON.stringify({ ok: true, ...create }) };
    }
    const answer = await gate.promise;
    return { status: 200, text: async () => JSON.stringify(answer) };
  };
  return { fetchImpl, posted, gate };
}

/** The real driver's seams, all faked: no network, no clock, no sleep. */
function joinDeps(fetchImpl, over = {}) {
  return {
    fetchImpl,
    verifyIdentity: async (origin, id) => ({ ok: true, instanceId: id }),
    memberKey: () => MEMBER_KEY,
    selfInstanceId: () => 'inst-member-1',
    displayName: () => 'outbound-box',
    compare: '111222',
    sleep: async () => {},
    applyJoin: async () => ({ ok: true }),
    ...over,
  };
}

/** Bind the api module to the real drivers behind a fake fetch, and start a clean attempt. */
function configureJoinOutbound(db, deps) {
  api._resetJoinOutbound();
  api.configure({ db, pool: fakePool(), registry: fakeRegistry(), remoteIp: () => '', joinOutboundDeps: deps, pinCoordinator: (deps && deps.pinCoordinator) || (async () => null) });
}

test('production join deps: the driver gets this box\'s own identity and the apply deps without any injected seam', async () => {
  await withTempDb(async (db) => {
    const pool = fakePool();
    const registry = fakeRegistry();
    api._resetJoinOutbound();
    api.configure({ db, pool, registry, remoteIp: () => '', machineSelf: { current: () => ({ displayName: 'Dev Member' }) } });
    const deps = api._productionJoinDeps();
    assert.equal(typeof deps.memberKey, 'function', 'memberKey is a provider, read at request time');
    assert.equal(typeof deps.selfInstanceId, 'function');
    assert.equal(deps.displayName(), 'Dev Member', 'the display name comes from this box\'s machine-self');
    assert.equal(typeof deps.memberKey(), 'string', 'an unready self record is an empty string, never a throw');
    // applyPoolJoin reads these by property access: the same trio the hub-dials-box join passes it.
    assert.equal(deps.applyDeps.pool, pool);
    assert.equal(deps.applyDeps.db, db);
    assert.equal(deps.applyDeps.registry, registry);
    assert.equal(typeof deps.applyDeps.selfInstanceId, 'string');
  });
});

test('the box\'s own loopback caller is the local owner: join-outbound status and approve are admitted, a relayed peer still is not', async () => {
  await withTempDb(async (db) => {
    configureJoinOutbound(db, joinDeps(async () => { throw new Error('no network'); }, {}));
    const LOOPBACK_AUTH = Object.freeze({ authenticated: true, isLoopback: true, source: 'loopback' });
    const local = await call(api.handleJoinOutboundStatus, undefined, { auth: LOOPBACK_AUTH });
    assert.equal(local.status, 200, local.text);
    assert.equal(local.json.state, 'idle');
    const relayed = await call(api.handleJoinOutboundStatus, undefined, { auth: RELAYED_PEER_AUTH });
    assert.equal(relayed.status, 403);
    // A loopback-LOOKING principal that is not the genuine loopback source is refused.
    const spoof = await call(api.handleJoinOutboundStatus, undefined, { auth: { authenticated: true, isLoopback: true, source: 'reach-grant' } });
    assert.equal(spoof.status, 403);
    const anon = await call(api.handleJoinOutboundStatus, undefined, { auth: { authenticated: false, isLoopback: true, source: 'loopback' } });
    assert.equal(anon.status, 403);
  });
});

test('join-outbound is owner-only and a failed origin proof is 502 with zero sends', async () => {
  await withTempDb(async (db) => {
    const calls = [];
    configureJoinOutbound(db, joinDeps(
      async (url) => { calls.push(String(url)); throw new Error('no network'); },
      { verifyIdentity: async () => ({ ok: false, code: 'instance_mismatch' }) },
    ));
    const denied = await call(api.handleJoinOutbound, { coordinatorUrl: 'https://x', coordinatorId: 'c' }, { auth: RELAYED_PEER_AUTH });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.error, 'owner_only');

    const refused = await call(api.handleJoinOutbound, { coordinatorUrl: 'https://x', coordinatorId: 'c' }, { auth: OWNER_AUTH });
    assert.equal(refused.status, 502, refused.text);
    assert.equal(refused.json.error, 'origin_identity_failed');
    assert.equal(calls.length, 0, 'NOTHING is sent to an origin that failed the proof');

    // The refusal is the reported attempt state, and it is terminal (a new POST is not blocked).
    const status = await call(api.handleJoinOutboundStatus, undefined, { auth: OWNER_AUTH });
    assert.equal(status.status, 200);
    assert.equal(status.json.state, 'refused');
  });
});

test('POST join-outbound returns 202 with the compare code without waiting for the poll', async () => {
  await withTempDb(async (db) => {
    const { fetchImpl, posted, gate } = gatedCoordinator();
    configureJoinOutbound(db, joinDeps(fetchImpl));

    // The coordinator's /poll answer is GATED (never released yet), so a POST that waited for it would
    // hang. It returns 202 at once — that is the guarantee.
    const res = await call(api.handleJoinOutbound, { coordinatorUrl: 'https://coord.example', coordinatorId: 'inst-c' }, { auth: OWNER_AUTH });
    assert.equal(res.status, 202, res.text);
    assert.equal(res.json.state, 'pending');
    assert.equal(res.json.requestId, 'mpair_1');
    assert.equal(res.json.compare, '111222', 'the compare code M must show is in the POST response');
    assert.ok(res.json.card, 'and the owner card travels with it');
    // The CREATE was the first request; the poll has been ISSUED but not answered (the gate is shut).
    assert.equal(posted[0].url, 'https://coord.example/api/machine-pairing/requests');
    assert.equal(posted[1] && posted[1].url, 'https://coord.example/api/machine-pairing/requests/mpair_1/poll');

    // GET reports pending while the background poll is still unanswered.
    const pending = await call(api.handleJoinOutboundStatus, undefined, { auth: OWNER_AUTH });
    assert.equal(pending.status, 200);
    assert.equal(pending.json.state, 'pending');
    assert.equal(pending.json.compare, '111222');

    // Release the poll: the coordinator approves, the background loop applies the grant and ends.
    gate.resolve({ ok: true, state: 'approved', grant: { token: 'ctmpool1_p.zzz', version: 7, members: [] } });
    await api._joinOutboundAttempt().promise;
    const done = await call(api.handleJoinOutboundStatus, undefined, { auth: OWNER_AUTH });
    assert.equal(done.json.state, 'approved', done.text);
  });
});

test('a second join-outbound POST while one is pending is refused 409', async () => {
  await withTempDb(async (db) => {
    const { fetchImpl, gate } = gatedCoordinator();
    configureJoinOutbound(db, joinDeps(fetchImpl));
    const first = await call(api.handleJoinOutbound, { coordinatorUrl: 'https://coord.example', coordinatorId: 'inst-c' }, { auth: OWNER_AUTH });
    assert.equal(first.status, 202, first.text);

    const second = await call(api.handleJoinOutbound, { coordinatorUrl: 'https://coord.example', coordinatorId: 'inst-c' }, { auth: OWNER_AUTH });
    assert.equal(second.status, 409, second.text);
    assert.equal(second.json.error, 'join_outbound_in_progress');

    // Once the attempt reaches a terminal state, a new POST may start.
    gate.resolve({ ok: true, state: 'denied' });
    await api._joinOutboundAttempt().promise;
    assert.equal((await call(api.handleJoinOutboundStatus, undefined, { auth: OWNER_AUTH })).json.state, 'denied');
    const third = await call(api.handleJoinOutbound, { coordinatorUrl: 'https://coord.example', coordinatorId: 'inst-c' }, { auth: OWNER_AUTH });
    assert.equal(third.status, 202, third.text);
  });
});

test('the join-outbound GET reads idle before any attempt, and is owner-only', async () => {
  await withTempDb(async (db) => {
    configureJoinOutbound(db, {});
    const idle = await call(api.handleJoinOutboundStatus, undefined, { auth: OWNER_AUTH });
    assert.equal(idle.status, 200);
    assert.equal(idle.json.state, 'idle');
    const anon = await call(api.handleJoinOutboundStatus, undefined, { auth: RELAYED_PEER_AUTH });
    assert.equal(anon.status, 403);
    assert.equal(anon.json.error, 'owner_only');
  });
});

test('no join-outbound response or status body ever contains the poll secret', async () => {
  await withTempDb(async (db) => {
    const canary = 'sekret-canary-must-never-ship';
    const { fetchImpl, gate } = gatedCoordinator({ requestId: 'mpair_1', secret: canary, card: { text: 'card' } });
    configureJoinOutbound(db, joinDeps(fetchImpl));

    const res = await call(api.handleJoinOutbound, { coordinatorUrl: 'https://coord.example', coordinatorId: 'inst-c' }, { auth: OWNER_AUTH });
    assert.equal(res.status, 202);
    assert.equal(res.text.includes(canary), false, 'the POST body must not carry the secret');
    const pending = await call(api.handleJoinOutboundStatus, undefined, { auth: OWNER_AUTH });
    assert.equal(pending.text.includes(canary), false, 'nor the pending status body');

    gate.resolve({ ok: true, state: 'denied' });
    await api._joinOutboundAttempt().promise;
    const after = await call(api.handleJoinOutboundStatus, undefined, { auth: OWNER_AUTH });
    assert.equal(after.text.includes(canary), false, 'nor the terminal status body');

    // The driver's own verdicts never carry it either — the secret travels only through `onCreated`.
    let seen = null;
    const started = await startJoinOutbound(
      { coordinatorUrl: 'https://coord.example', coordinatorId: 'inst-c' },
      joinDeps(fetchImpl, { onCreated: (created) => { seen = created.secret; } }),
    );
    assert.equal(JSON.stringify(started).includes(canary), false, 'startJoinOutbound verdict carries no secret');
    assert.equal(seen, canary, 'but the driver did receive it through onCreated');
  });
});

// ===============================================================================================
// The split steps driven directly (start, then poll), with the fakes above
// ===============================================================================================

test('startJoinOutbound creates without polling, and pollJoinOutbound installs the grant', async () => {
  const posted = [];
  const fetchImpl = async (url, init) => {
    posted.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null });
    if (String(url).endsWith('/api/machine-pairing/requests')) {
      return { status: 201, text: async () => JSON.stringify({ ok: true, requestId: 'mpair_9', secret: 's9', expiresAt: T0 + 600000, card: { text: 'c' } }) };
    }
    return { status: 200, text: async () => JSON.stringify({ ok: true, state: 'approved', grant: { token: 'ctmpool1_q.zz', version: 3, members: [{ instanceId: 'inst-c', urls: ['http://c'] }] } }) };
  };
  let secret = null;
  const started = await startJoinOutbound(
    { coordinatorUrl: 'https://coord.example/', coordinatorId: 'inst-c' },
    joinDeps(fetchImpl, { onCreated: (created) => { secret = created.secret; } }),
  );
  assert.equal(started.ok, true);
  assert.equal(started.state, 'pending');
  assert.equal(started.coordinatorUrl, 'https://coord.example', 'the origin is normalised');
  assert.equal(started.requestId, 'mpair_9');
  assert.equal(secret, 's9', 'the secret came through onCreated, not the verdict');
  assert.equal(posted.length, 1, 'start sends the create and nothing else');

  const applied = [];
  const final = await pollJoinOutbound(started, joinDeps(fetchImpl, { secret, applyJoin: async (payload) => { applied.push(payload); return { ok: true }; } }));
  assert.equal(final.ok, true);
  assert.equal(final.state, 'approved');
  assert.equal(applied.length, 1, 'the grant is applied exactly once');
  assert.equal(applied[0].token, 'ctmpool1_q.zz');
  assert.equal(applied[0].version, 3);

  // A poll handle missing its secret is refused, never a silent unauthenticated poll.
  assert.equal((await pollJoinOutbound({ coordinatorUrl: 'https://coord.example', requestId: 'x' }, { fetchImpl })).state, 'invalid');
});

test('the url-less coordinator entry gets the proven coordinator url before the grant is applied', async () => {
  const fetchImpl = async () => ({ status: 200, text: async () => JSON.stringify({ ok: true, state: 'approved', grant: { token: 'ctmpool1_q.zz', version: 3, members: [{ instanceId: 'inst-c', urls: [] }, { instanceId: 'inst-p', urls: ['http://p'] }] } }) });
  const applied = [];
  const final = await pollJoinOutbound(
    { coordinatorUrl: 'https://coord.example', coordinatorId: 'inst-c', requestId: 'mpair_9' },
    joinDeps(fetchImpl, { secret: 's9', applyJoin: async (payload) => { applied.push(payload); return { ok: true }; } }),
  );
  assert.equal(final.ok, true);
  assert.deepEqual(applied[0].members[0].urls, ['https://coord.example']);
  assert.deepEqual(applied[0].members[1].urls, ['http://p'], 'other entries are untouched');
});

test('approve persists the url-less member as a link-only machine row (the table refuses a row with no url)', async () => {
  await withTempDb(async (db) => {
    configureApi({ db });
    const realKey = require('node:crypto').generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const created = await createRequest(db, { memberKey: realKey });
    await approve(db, created.requestId);
    const rows = (typeof db.listMachineRows === 'function' ? db.listMachineRows() : []) || [];
    assert.equal(rows.length, 1, 'the approved member has a machine row (a url-less upsert writes nothing)');
    const row = rows[0];
    assert.equal(String(row.instanceId || row.instance_id), String(createBody({}).instanceId));
    assert.equal(row.peer && row.peer.reach, 'link-only', 'marked link-only, so no dial candidate is ever offered for its placeholder url');
    const { memberDialCandidates } = require('../lib/member-dial-candidates');
    assert.deepEqual(memberDialCandidates(row, {}), [], 'the placeholder url is never dialled');
  });
});

test('an approved join pins the coordinator; a failed pin is named, not swallowed', async () => {
  await withTempDb(async (db) => {
    const pinned = [];
    const finalOf = async (pin) => {
      api._resetJoinOutbound();
      api.configure({
        db, pool: fakePool(), registry: fakeRegistry(), remoteIp: () => '', pinCoordinator: pin,
        startJoinOutbound: async () => ({ ok: true, state: 'pending', requestId: 'r1', compare: '123456', coordinatorId: 'inst-c' }),
        pollJoinOutbound: async () => ({ ok: true, state: 'approved' }),
      });
      const res = await call(api.handleJoinOutbound, { coordinatorUrl: 'https://c.example', coordinatorId: 'inst-c' }, { auth: OWNER_AUTH });
      assert.equal(res.status, 202, res.text);
      return (await call(api.handleJoinOutboundStatus, undefined, { auth: OWNER_AUTH })).json;
    };
    let status = await finalOf(async (id) => { pinned.push(id); return {}; });
    for (let i = 0; i < 20 && status.state === 'pending'; i += 1) { await new Promise((r) => setTimeout(r, 20)); status = (await call(api.handleJoinOutboundStatus, undefined, { auth: OWNER_AUTH })).json; }
    assert.equal(status.state, 'approved');
    assert.deepEqual(pinned, ['inst-c']);
    status = await finalOf(async () => { const e = new Error('no pool'); e.code = 'population_pool_required'; throw e; });
    for (let i = 0; i < 20 && status.state === 'pending'; i += 1) { await new Promise((r) => setTimeout(r, 20)); status = (await call(api.handleJoinOutboundStatus, undefined, { auth: OWNER_AUTH })).json; }
    assert.equal(status.state, 'pin_failed');
    assert.equal(status.error, 'population_pool_required');
  });
});

test('a missing coordinatorUrl is refused 400 by the real driver (no probe, no send)', async () => {
  await withTempDb(async (db) => {
    const calls = [];
    configureJoinOutbound(db, joinDeps(async (url) => { calls.push(String(url)); throw new Error('no network'); }));
    const res = await call(api.handleJoinOutbound, { coordinatorId: 'inst-c' }, { auth: OWNER_AUTH });
    assert.equal(res.status, 400, res.text);
    assert.equal(res.json.state, 'invalid');
    assert.equal(res.json.error, 'coordinator_url_required');
    assert.equal(calls.length, 0);
  });
});

test('a grant whose apply fails is reported as apply_failed, never a crash', async () => {
  await withTempDb(async (db) => {
    const { fetchImpl, gate } = gatedCoordinator();
    configureJoinOutbound(db, joinDeps(fetchImpl, { applyJoin: async () => { throw new Error('roster write refused'); } }));
    const res = await call(api.handleJoinOutbound, { coordinatorUrl: 'https://coord.example', coordinatorId: 'inst-c' }, { auth: OWNER_AUTH });
    assert.equal(res.status, 202, res.text);
    gate.resolve({ ok: true, state: 'approved', grant: { token: 'ctmpool1_p.zzz', version: 1, members: [] } });
    const final = await api._joinOutboundAttempt().promise;
    assert.equal(final.state, 'apply_failed');
    assert.equal(final.error, 'roster write refused');
    const status = await call(api.handleJoinOutboundStatus, undefined, { auth: OWNER_AUTH });
    assert.equal(status.json.state, 'apply_failed', 'the failure is visible on the status route');
  });
});

test('a background poll that THROWS is caught and reported as refused, not an unhandled rejection', async () => {
  await withTempDb(async (db) => {
    const { fetchImpl, gate } = gatedCoordinator();
    // A sleep that throws rejects the poll loop itself — the route's own try/catch must absorb it.
    configureJoinOutbound(db, joinDeps(fetchImpl, { sleep: async () => { throw new Error('timer blew up'); } }));
    const res = await call(api.handleJoinOutbound, { coordinatorUrl: 'https://coord.example', coordinatorId: 'inst-c' }, { auth: OWNER_AUTH });
    assert.equal(res.status, 202, res.text);
    // The coordinator answers `pending`, so the loop reaches its sleep — and the sleep throws.
    gate.resolve({ ok: true, state: 'pending' });
    const final = await api._joinOutboundAttempt().promise;
    assert.equal(final.state, 'refused', 'the route caught the throw and marked the attempt refused');
    const status = await call(api.handleJoinOutboundStatus, undefined, { auth: OWNER_AUTH });
    assert.equal(status.status, 200);
    assert.equal(status.json.state, 'refused');
  });
});

// ===============================================================================================
// The owner approval card, and dismiss != deny
// ===============================================================================================

test('the owner card names the machine, its key fingerprint and the compare code, dismissible', async () => {
  await withTempDb(async (db) => {
    configureApi({ db });
    const created = await createRequest(db, { name: 'box-a', compare: '654321' });
    const card = created.card;
    assert.ok(card, 'create returns the owner card descriptor');
    assert.equal(card.dismissible, true, 'the card is dismissible');
    assert.equal(card.name, 'box-a');
    assert.equal(card.compare, '654321');
    assert.equal(card.keyFingerprint, store.memberKeyFingerprint(MEMBER_KEY));
    assert.equal(
      card.text,
      `box-a asks to join the pool · key ${store.memberKeyFingerprint(MEMBER_KEY)} · code 654321`,
    );
    assert.equal(card.text.includes(MEMBER_KEY), false, 'the card never echoes the full member key');

    // The owner list surfaces it too.
    const list = await call(api.handleList, undefined, { auth: OWNER_AUTH });
    assert.equal(list.status, 200, list.text);
    assert.ok(list.json.requests.some((request) => request.requestId === created.requestId));

    // Dismissing HIDES the card and decides nothing: still pending, and still approvable.
    const dismissed = await call(api.handleDismiss, undefined, { args: [created.requestId], auth: OWNER_AUTH });
    assert.equal(dismissed.status, 200, dismissed.text);
    assert.ok(dismissed.json.request.dismissedAt);
    assert.equal((await poll(created.requestId, created.secret)).json.state, 'pending', 'dismiss != deny');
    await approve(db, created.requestId);
    assert.equal((await poll(created.requestId, created.secret)).json.state, 'approved', 'a dismissed card can still be approved');
  });
});

// ===============================================================================================
// Secret discipline — wrong secret, single-use, never stored in the clear
// ===============================================================================================

test('a wrong poll secret is refused 404 and does NOT consume the request', async () => {
  await withTempDb(async (db) => {
    configureApi({ db });
    const created = await createRequest(db);
    await approve(db, created.requestId);

    const wrong = await poll(created.requestId, `${created.secret}x`);
    assert.equal(wrong.status, 404, wrong.text);
    assert.equal(wrong.json.error, 'machine_pairing_request_not_found');

    // The correct secret still yields its one grant — the failed attempt spent nothing.
    const right = await poll(created.requestId, created.secret);
    assert.equal(right.status, 200);
    assert.equal(right.json.state, 'approved');
    assert.ok(right.json.grant, 'a wrong guess never burns the real yield');
  });
});

test('the poll secret is stored only as a sha256 digest, never in the clear', async () => {
  await withTempDb(async (db) => {
    configureApi({ db });
    const created = await createRequest(db);
    const row = raw(db).prepare('SELECT * FROM machine_pairing_requests WHERE id = ?').get(created.requestId);
    assert.ok(row, 'the request is persisted');
    assert.equal(row.secret_hash, store.sha256Hex(created.secret), 'the stored digest is sha256(secret)');
    assert.equal(row.secret_hash.length, 64);
    assert.equal(JSON.stringify(row).includes(created.secret), false, 'the plaintext secret never appears in the row');
  });
});

// ===============================================================================================
// M proves the coordinator origin BEFORE it sends anything
// ===============================================================================================

test('a failed origin proof refuses BEFORE any request is sent to the coordinator', async () => {
  const calls = [];
  const fetchImpl = async (url) => { calls.push(String(url)); throw new Error('network must not be reached'); };
  const result = await joinOutbound(
    { coordinatorUrl: 'https://wrong.example', coordinatorId: 'inst-c' },
    {
      fetchImpl,
      verifyIdentity: async () => ({ ok: false, code: 'instance_mismatch' }),
      memberKey: () => MEMBER_KEY,
      selfInstanceId: () => 'inst-member-1',
      displayName: () => 'outbound-box',
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.state, 'refused');
  assert.equal(result.phase, 'verify');
  assert.equal(result.error, 'origin_identity_failed');
  assert.equal(result.code, 'instance_mismatch');
  assert.equal(calls.length, 0, 'NOTHING is sent to an unproven origin — not even the create request');
});

test('the origin is proved first, then create → poll → approval applies the grant', async () => {
  const order = [];
  const posted = [];
  const fetchImpl = async (url, init) => {
    posted.push({ url: String(url), body: JSON.parse(init.body) });
    if (String(url).endsWith('/api/machine-pairing/requests')) {
      return { status: 201, text: async () => JSON.stringify({ ok: true, requestId: 'mpair_1', secret: 'sekret', expiresAt: T0 + 600000 }) };
    }
    return { status: 200, text: async () => JSON.stringify({ ok: true, state: 'approved', grant: { token: 'ctmpool1_p.zzz', version: 7, members: [{ instanceId: 'inst-c', urls: ['http://c'] }] } }) };
  };
  const applied = [];
  const result = await joinOutbound(
    { coordinatorUrl: 'https://coord.example/', coordinatorId: 'inst-c' },
    {
      fetchImpl,
      verifyIdentity: async (origin, id) => { order.push(['verify', origin, id]); return { ok: true, instanceId: id }; },
      memberKey: () => MEMBER_KEY,
      selfInstanceId: () => 'inst-member-1',
      displayName: () => 'outbound-box',
      compare: '111222',
      sleep: async () => {},
      applyJoin: async (payload) => { applied.push(payload); return { ok: true }; },
    },
  );

  assert.equal(order[0][0], 'verify', 'the identity probe runs first');
  assert.equal(order[0][1], 'https://coord.example', 'the probe is handed the normalised origin');
  assert.equal(order[0][2], 'inst-c');
  assert.equal(posted[0].url, 'https://coord.example/api/machine-pairing/requests');
  assert.deepEqual(posted[0].body, { name: 'outbound-box', memberKey: MEMBER_KEY, instanceId: 'inst-member-1', compare: '111222' });
  assert.equal(result.ok, true);
  assert.equal(result.state, 'approved');
  assert.equal(result.compare, '111222');
  assert.equal(applied.length, 1, 'the grant is applied exactly once');
  assert.equal(applied[0].token, 'ctmpool1_p.zzz');
  assert.equal(applied[0].version, 7);
});

test('a denied reverse join stops polling and never applies a grant', async () => {
  const applied = [];
  const result = await joinOutbound(
    { coordinatorUrl: 'https://coord.example', coordinatorId: 'inst-c' },
    {
      fetchImpl: async (url) => (String(url).endsWith('/poll')
        ? { status: 200, text: async () => JSON.stringify({ ok: true, state: 'denied' }) }
        : { status: 201, text: async () => JSON.stringify({ ok: true, requestId: 'mpair_1', secret: 's', expiresAt: T0 + 1 }) }),
      verifyIdentity: async () => ({ ok: true }),
      memberKey: () => MEMBER_KEY,
      selfInstanceId: () => 'inst-member-1',
      displayName: () => 'outbound-box',
      sleep: async () => {},
      applyJoin: async (payload) => { applied.push(payload); },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.state, 'denied');
  assert.equal(applied.length, 0, 'a denied join installs nothing');
});

test('a missing coordinatorUrl or coordinatorId refuses without a probe or a send', async () => {
  for (const input of [{ coordinatorId: 'c' }, { coordinatorUrl: 'https://c' }]) {
    const res = await joinOutbound(input, { fetchImpl: async () => { throw new Error('must not fetch'); } });
    assert.equal(res.ok, false);
    assert.equal(res.state, 'invalid');
  }
});

// ===============================================================================================
// The store's own guards
// ===============================================================================================

test('store: the source bucket is 5 per 10 minutes and the compare code must be 6 digits', async () => {
  await withTempDb(async (db) => {
    const handle = raw(db);
    for (let i = 0; i < store.RATE_MAX_PER_WINDOW; i += 1) {
      store.createMachinePairingRequest(handle, { body: createBody(), remoteIp: '10.9.9.9', nowMs: T0 });
    }
    assert.throws(
      () => store.createMachinePairingRequest(handle, { body: createBody(), remoteIp: '10.9.9.9', nowMs: T0 }),
      /machine_pairing_request_rate_limited/,
    );
    // The window is a WINDOW: an hour later the same source is admitted again.
    assert.doesNotThrow(
      () => store.createMachinePairingRequest(handle, { body: createBody(), remoteIp: '10.9.9.9', nowMs: T0 + 60 * 60 * 1000 }),
    );
    // The compare code is exactly six digits.
    for (const bad of ['12345', '1234567', 'abcdef', 123456]) {
      assert.equal(store.normalizeCreateInput(createBody({ compare: bad })).error, 'invalid_compare', `compare ${bad}`);
    }
    assert.equal(store.normalizeCreateInput(createBody({ compare: '123456' })).compare, '123456');
  });
});

test('store: an unknown request id is refused the same way as a wrong secret (no existence oracle)', async () => {
  await withTempDb(async (db) => {
    assert.throws(
      () => store.verifyMachinePairingRequestSecret(raw(db), 'mpair_does_not_exist', 'whatever'),
      /machine_pairing_request_not_found/,
    );
  });
});

// ===============================================================================================
// Unlisted boundary shapes (no oracle, every malformed input named)
// ===============================================================================================

test('boundary: malformed create bodies are refused by NAME, never a 500', async () => {
  await withTempDb(async (db) => {
    configureApi({ db });
    const cases = [
      ['not json at all', 'invalid_json'],
      [createBody({ name: 'x'.repeat(81) }), 'invalid_name'],
      [createBody({ name: '   ' }), 'invalid_name'],
      [createBody({ memberKey: 'not a key!' }), 'invalid_member_key'],
      [createBody({ memberKey: '' }), 'invalid_member_key'],
      [createBody({ instanceId: '' }), 'invalid_instance_id'],
      [createBody({ compare: '12345' }), 'invalid_compare'],
    ];
    for (const [body, error] of cases) {
      const res = await call(api.handleCreate, body, { ip: '10.4.4.4' });
      assert.equal(res.status, 400, `${error}: ${res.text}`);
      assert.equal(res.json.error, error);
    }
  });
});

test('boundary: a poll with no secret, an unknown id, and an approve of an unknown id are all 404', async () => {
  await withTempDb(async (db) => {
    configureApi({ db });
    const created = await createRequest(db);
    assert.equal((await call(api.handlePoll, {}, { args: [created.requestId] })).status, 404);
    assert.equal((await poll('mpair_nope', created.secret)).status, 404);
    assert.equal((await call(api.handleApprove, undefined, { args: ['mpair_nope'], auth: OWNER_AUTH })).status, 404);
    assert.equal((await call(api.handleDeny, undefined, { args: ['mpair_nope'], auth: OWNER_AUTH })).status, 404);
    // The unknown-id refusal is byte-identical to the wrong-secret one (no existence oracle).
    const unknown = await poll('mpair_nope', created.secret);
    const wrongSecret = await poll(created.requestId, 'wrong');
    assert.deepEqual(unknown.json, wrongSecret.json);
  });
});

test('boundary: the permutation-complete store primitives do not throw on hostile shapes', async () => {
  const { constantTimeEqual, sha256Hex, memberKeyFingerprint, machinePairingRequestState } = store;
  // Unequal lengths are "no match", never a throw from timingSafeEqual.
  assert.equal(constantTimeEqual('', 'x'), false);
  assert.equal(constantTimeEqual('abc', 'abcd'), false);
  assert.equal(constantTimeEqual('abc', 'abc'), true);
  assert.equal(constantTimeEqual(null, undefined), true, 'both coerce to the empty string');
  assert.equal(sha256Hex(null), sha256Hex(''));
  assert.equal(memberKeyFingerprint(MEMBER_KEY).length, 8);
  // A missing record and a zero expiry are total, not throws.
  assert.equal(machinePairingRequestState(null), 'unknown');
  assert.equal(machinePairingRequestState({ expiresAt: 0 }), 'pending', 'no expiry is pending, not expired');
  // Precedence: consumed beats denied beats expired beats approved.
  assert.equal(machinePairingRequestState({ consumedAt: 1, deniedAt: 1, expiresAt: 1, approvedAt: 1 }, 9e12), 'consumed');
  assert.equal(machinePairingRequestState({ deniedAt: 1, expiresAt: 1, approvedAt: 1 }, 9e12), 'denied');
  assert.equal(machinePairingRequestState({ expiresAt: 1, approvedAt: 1 }, 9e12), 'expired');
  assert.equal(machinePairingRequestState({ approvedAt: 1 }, 9e12), 'approved');
});

test('boundary: newCompareCode mints exactly six digits', () => {
  const { newCompareCode } = require('../lib/machine-pairing-join-outbound');
  for (let i = 0; i < 200; i += 1) {
    const code = newCompareCode();
    assert.match(code, /^\d{6}$/);
  }
});

before(() => {
  // The router is a process singleton; register the machine-pairing-requests group exactly once.
  ensureRegistered();
});

// ===============================================================================================
// Live-run blocker: one busy write lock on the coordinator must not turn an owner-approved join into a refusal
// ===============================================================================================

test('a busy write lock during consume is retried, so the approved poll still yields the grant', async () => {
  await withTempDb(async (db) => {
    configureApi({ db });
    const created = await createRequest(db);
    await approve(db, created.requestId);
    const real = store.consumeMachinePairingRequest;
    let calls = 0;
    store.consumeMachinePairingRequest = (...args) => {
      calls += 1;
      if (calls <= 2) throw new Error('SQLite write lock busy');
      return real(...args);
    };
    try {
      const res = await poll(created.requestId, created.secret);
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.state, 'approved');
      assert.ok(res.json.grant, 'the grant arrives after the retries');
      assert.equal(calls, 3);
    } finally {
      store.consumeMachinePairingRequest = real;
    }
  });
});

test('a consume that stays busy answers a retryable 503 and the approved request stays collectable', async () => {
  await withTempDb(async (db) => {
    configureApi({ db });
    const created = await createRequest(db);
    await approve(db, created.requestId);
    const real = store.consumeMachinePairingRequest;
    store.consumeMachinePairingRequest = () => { throw new Error('SQLite write lock busy'); };
    try {
      const res = await poll(created.requestId, created.secret);
      assert.equal(res.status, 503);
      assert.equal(res.json.retryable, true);
    } finally {
      store.consumeMachinePairingRequest = real;
    }
    const later = await poll(created.requestId, created.secret);
    assert.equal(later.json.state, 'approved', 'nothing was consumed by the failed attempt');
    assert.ok(later.json.grant);
  });
});

test('a member poll that gets a 503 (then a network error) keeps polling and installs the grant', async () => {
  let n = 0;
  const fetchImpl = async () => {
    n += 1;
    if (n === 1) return { status: 503, text: async () => JSON.stringify({ ok: false, error: 'machine_pairing_busy' }) };
    if (n === 2) throw new Error('socket hang up');
    return { status: 200, text: async () => JSON.stringify({ ok: true, state: 'approved', grant: { token: 'ctmpool1_q.zz', version: 3, members: [{ instanceId: 'inst-c', urls: ['http://c'] }] } }) };
  };
  const applied = [];
  const final = await pollJoinOutbound(
    { coordinatorUrl: 'https://coord.example', requestId: 'mpair_1', compare: '111222' },
    joinDeps(fetchImpl, { secret: 's1', applyJoin: async (payload) => { applied.push(payload); return { ok: true }; } }),
  );
  assert.equal(final.ok, true, JSON.stringify(final));
  assert.equal(final.state, 'approved');
  assert.equal(n, 3);
  assert.equal(applied.length, 1);
});

test('a member poll still treats an explicit 4xx as final (refused)', async () => {
  const fetchImpl = async () => ({ status: 404, text: async () => JSON.stringify({ ok: false, error: 'machine_pairing_request_not_found' }) });
  const final = await pollJoinOutbound(
    { coordinatorUrl: 'https://coord.example', requestId: 'mpair_1', compare: '111222' },
    joinDeps(fetchImpl, { secret: 's1' }),
  );
  assert.equal(final.state, 'refused');
});
