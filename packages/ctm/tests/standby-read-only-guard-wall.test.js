'use strict';

// @test-inputs: ../server/parts/11-authorize-ws.js ../server/state.js ../lib/auth-rules.js ../lib/auth-rules/init/02.js ../lib/auth-rules/parts/01-rule.js ../lib/auth-rules/standby-guard.js ../lib/phone-origin-follow.js ../lib/population-configuration.js ../lib/transport-security.js

// The standby read-only guard, proven THROUGH THE REAL HTTP AUTH WALL.
//
// `tests/standby-read-only-guard.test.js` proves the decision at `authorize()`'s seam by passing
// `options.req` itself. This file proves the WIRING: it drives the SHIPPED
// `server/parts/11-authorize-ws.js#_authorizeHttpRequest` — the one production function that builds
// `authorizeOptions` (line 546, which now carries `req`) and calls `S.authorizeByRule` — with a fake
// request/response and the real rule table. Nothing here re-implements the wall; the collaborators it
// needs are stubbed onto the shared `server/state` singleton and restored in `after()`.

const test = require('node:test');
const assert = require('node:assert/strict');

const S = require('../server/state');
const wall = require('../server/parts/11-authorize-ws');
const { getHttpAuthRule, authorize } = require('../lib/auth-rules');
const follow = require('../lib/phone-origin-follow');
const population = require('../lib/population-configuration');

const FLAG = 'CTM_RELAY_STANDBY_TAKEOVER';
const HOST = 'box-b.relay.example.test';       // the phone name the relay edge serves
const COORD = 'hub-1';
const STANDBY = 'hub-2';
const MARKED_PATH = '/api/pool/roster';   // init/02.js:393 — standbyRefused: true
const FREE_PATH = '/api/sessions/ai-search'; // a session read the phone keeps on the standby

// The one holder `server/state` exposes; capture whichever fields this test overwrites so `after()`
// can put them back (the module is a process-wide singleton).
const SAVED = {};
const S_FIELDS = [
  '_microsoftOwnerRuntime', '_microsoftOwnerServer', 'getHttpAuthRule', 'authorizeByRule', 'ingressPolicy',
  'authRateLimiter', 'shouldRecordIpAuthFailure', 'resolveAuthContext', 'shouldForceRemoteForTest',
  'requestClientIp', 'mobileAuthStore', 'dbModule', 'config', 'isLoopbackRequest',
  'authorizeRequestOrigin', 'serverConfig', 'parseAllowedOrigins', 'rateKindForRule',
];

/** An authenticated OWNER principal that arrived remotely (the phone on the relay edge). */
function ownerAuth() {
  return { authenticated: true, isLoopback: false, deviceId: 'phone-device-1', scopes: new Set(['admin']) };
}

/** A fake response that records the status + JSON body `_sendAuthFailure` writes. */
function fakeRes() {
  const res = { statusCode: null, headers: null, body: '', ended: false };
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; };
  res.end = (body) => { res.body = String(body == null ? '' : body); res.ended = true; };
  return res;
}

/** A request that reached the box at `host` (a remote relay caller; no ingress listener ⇒ raw Host). */
function aliasReq(pathname, host = HOST) {
  return {
    method: 'POST',
    url: pathname,
    headers: { host, 'content-type': 'application/json' },
    socket: { remoteAddress: '203.0.113.7' },
  };
}

/** Install the wall's collaborators + this box's world; `after()` restores everything. */
function wireWall({ flag, self = STANDBY, state = 'standby_serving', hostname = HOST } = {}) {
  for (const f of S_FIELDS) SAVED[f] = S[f];
  SAVED._flag = process.env[FLAG];
  SAVED._active = follow.activePhoneOriginStatus();

  // The wall's collaborators — REAL rule table + REAL evaluator, everything else a thin stub.
  S._microsoftOwnerRuntime = null;                 // no owner runtime ⇒ legacy auth path
  S.getHttpAuthRule = getHttpAuthRule;
  S.authorizeByRule = authorize;
  S.ingressPolicy = () => null;                    // no step-up rule ⇒ ingressStepUp false
  S.authRateLimiter = {
    isIpLocked: () => ({ ok: true }),
    check: () => ({ ok: true }),
    recordAuthAttempt() {}, recordAuthFailure() {}, recordAuthSuccess() {},
  };
  S.shouldRecordIpAuthFailure = () => false;
  S.shouldForceRemoteForTest = () => false;
  S.requestClientIp = () => '203.0.113.7';
  S.isLoopbackRequest = () => false;               // the phone reached the box remotely
  S.resolveAuthContext = () => ownerAuth();        // the resolved owner principal
  S.mobileAuthStore = { insertAudit: () => null };  // audit is a no-op sink
  S.dbModule = { getDb: () => ({}) };
  S.config = {};
  // The gates the marked rule passes AFTER authorize (origin + rate limit) — stubbed to "allow", so a
  // non-refused request reaches the routing tail (dispatch = today's answer).
  S.authorizeRequestOrigin = () => ({ ok: true });
  S.serverConfig = { CTM_ALLOWED_ORIGINS: '' };
  S.parseAllowedOrigins = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
  S.rateKindForRule = () => 'admin';

  // This box's world — the same three readers the guard consults.
  population.selfInstanceId = () => self;
  population.currentPopulationConfiguration = () => ({ assignment: { revision: 2, coordinatorIds: [COORD, STANDBY] } });
  follow.setActiveFollow(state === null ? null : { status: () => ({ state, slug: 'mac', hostname }) });
  if (flag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = String(flag);
}

test.after(() => {
  for (const f of S_FIELDS) {
    if (f === '_microsoftOwnerRuntime' || f === '_microsoftOwnerServer') { S[f] = SAVED[f]; continue; }
    S[f] = SAVED[f];
  }
  if (SAVED._flag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = SAVED._flag;
  follow.setActiveFollow(SAVED._active ? { status: () => SAVED._active } : null);
});

/* ------------------------------------------------------------------------------------------------
 * Through the wall: a marked rule gets 409 standby_serving_read_only
 * ---------------------------------------------------------------------------------------------- */

test('wall: POST /api/pool/roster is refused 409 standby_serving_read_only through _authorizeHttpRequest', async () => {
  wireWall({ flag: 1 });
  // The rule really is the marked one (guard is only consulted for `standbyRefused` rules).
  assert.equal(getHttpAuthRule('POST', MARKED_PATH)?.standbyRefused, true, 'the probe path must be a standbyRefused rule');

  const req = aliasReq(MARKED_PATH);
  const res = fakeRes();
  const dispatched = await wall._authorizeHttpRequest(req, res, new URL('http://' + HOST + MARKED_PATH));

  assert.equal(dispatched, false, 'the wall must refuse (not dispatch) the marked write');
  assert.equal(res.statusCode, 409, `expected 409, got ${res.statusCode} (body: ${res.body})`);
  assert.equal(JSON.parse(res.body).error, 'standby_serving_read_only', 'the refusal code the guard names');
});

test('wall: with the flag OFF the SAME request gets today’s answer, not the guard’s 409', async () => {
  wireWall({ flag: undefined });
  const req = aliasReq(MARKED_PATH);
  const res = fakeRes();
  const dispatched = await wall._authorizeHttpRequest(req, res, new URL('http://' + HOST + MARKED_PATH));

  // With step-up retired, a remote caller holding the row's scope is ADMITTED on a
  // `stepUp: 'remote'` mutation — so today's answer is "dispatch", and the guard must not change that
  // when the flag is OFF.
  assert.notEqual(res.statusCode, 409, `the guard must not fire with the flag off (body: ${res.body})`);
  assert.equal(dispatched, true, 'the unmarked-answer is a real dispatch, not a refusal');
  assert.equal(res.statusCode, null, 'nothing was written to the response');
});

test('wall: a non-phone host on the same marked rule keeps today’s answer even with the flag ON', async () => {
  wireWall({ flag: 1 });
  const own = 'box-a.relay.example.test'; // the box's own relay name, not the phone name
  const req = aliasReq(MARKED_PATH, own);
  const res = fakeRes();
  const dispatched = await wall._authorizeHttpRequest(req, res, new URL('http://' + own + MARKED_PATH));
  assert.notEqual(res.statusCode, 409, `only the phone-name host is served as standby (body: ${res.body})`);
  assert.equal(dispatched, true, 'a non-phone host keeps today’s answer: the caller is admitted');
  assert.equal(res.statusCode, null);
});

test('wall: a session route the phone keeps stays dispatched on the standby', async () => {
  wireWall({ flag: 1 });
  const req = aliasReq(FREE_PATH);
  const res = fakeRes();
  const dispatched = await wall._authorizeHttpRequest(req, res, new URL('http://' + HOST + FREE_PATH));
  assert.equal(dispatched, true, 'session drives are unmarked — the phone keeps them on the standby');
  assert.equal(res.statusCode, null);
});

test('wall: the coordinator itself (self === coordinatorIds[0]) is never refused', async () => {
  wireWall({ flag: 1, self: COORD });
  const req = aliasReq(MARKED_PATH);
  const res = fakeRes();
  const dispatched = await wall._authorizeHttpRequest(req, res, new URL('http://' + HOST + MARKED_PATH));
  assert.notEqual(res.statusCode, 409, `the coordinator is not a standby (body: ${res.body})`);
  assert.equal(dispatched, true, 'the coordinator is admitted (step-up is retired)');
  assert.equal(res.statusCode, null);
});

/* ------------------------------------------------------------------------------------------------
 * The request-path device lookup
 * never waits on the DB writer. `_legacyAuthContextForRequest` used to await
 * `S.mobileAuthStore.resolveDeviceToken`, which `_installStoreMutationBridges` turns into a db-owner
 * BASE-writer round trip — so a held writer silenced every remote HTTP request (a multi-minute hang with no
 * response headers), including a `ctmpool1_…` peer bearer that can never match a device row. The
 * lookup now runs on the read pool, bounded by AUTH_LOOKUP_DEADLINE_MS; a peer/reach bearer skips it
 * entirely; and a lookup that cannot answer in time is a retryable 503, never a hang.
 * ---------------------------------------------------------------------------------------------- */
const runCtm = require('../server/parts/06-run-ctm');
const { resolveAuthContext: realResolveAuthContext } = require('../lib/auth-context');

const LOOKUP_URL = 'http://' + HOST + FREE_PATH;

/** A remote caller presenting `token` (the same shape `getAuthToken` reads). */
function lookupReq(token) {
  return {
    method: 'GET',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    socket: { remoteAddress: '203.0.113.9' },
  };
}

/** Wire the wall collaborators a lookup probe needs; returns a restore fn (S is a process singleton). */
function wireLookup(resolveAuthContext) {
  const saved = {};
  for (const f of S_FIELDS) saved[f] = S[f];
  S._microsoftOwnerRuntime = null;      // no owner runtime ⇒ the legacy auth path
  S.shouldForceRemoteForTest = () => false;
  S.isLoopbackRequest = () => false;    // a NON-loopback caller: only a credential can identify it
  S.requestClientIp = () => '203.0.113.9';
  S.config = {};
  S.resolveAuthContext = resolveAuthContext;
  return () => { for (const f of S_FIELDS) S[f] = saved[f]; };
}

test('wall: a ctmpool1_ / ctmreach1_ bearer never reaches the device lookup', async () => {
  const resolved = [];
  const restore = wireLookup((req, url, options) => {
    resolved.push(typeof options.resolveDeviceToken === 'function' ? options.resolveDeviceToken() : 'no-resolver');
    return { authenticated: false, isLoopback: false, scopes: new Set(), source: 'lookup-probe' };
  });
  const savedLookup = runCtm._lookupDeviceTokenOffWriter;
  const looked = [];
  runCtm._lookupDeviceTokenOffWriter = (token) => { looked.push(token); return Promise.resolve(null); };
  const peer = 'ctmpool1_' + 'a'.repeat(40);
  const reach = 'ctmreach1_' + 'b'.repeat(40);
  const device = 'ctmdev1_' + 'c'.repeat(40);
  try {
    await wall._legacyAuthContextForRequest(lookupReq(peer), new URL(LOOKUP_URL));
    await wall._legacyAuthContextForRequest(lookupReq(reach), new URL(LOOKUP_URL));
    assert.deepEqual(looked, [], 'a peer / reach bearer can never name a device row — no lookup');
    assert.deepEqual(resolved, [null, null], 'both requests still resolved (no hang, no throw)');

    // Control: an ordinary device-shaped bearer DOES consult the lookup, so the probe is not vacuous.
    await wall._legacyAuthContextForRequest(lookupReq(device), new URL(LOOKUP_URL));
    assert.deepEqual(looked, [device], 'a device-shaped bearer is the one shape that must be looked up');
  } finally {
    runCtm._lookupDeviceTokenOffWriter = savedLookup;
    restore();
  }
});

test('wall: with the DB writer held, a device-token request authenticates via the read path', async () => {
  const restore = wireLookup((req, url, options) => {
    const resolvedDeviceToken = options.resolveDeviceToken();
    return resolvedDeviceToken && resolvedDeviceToken.authenticated
      ? { authenticated: true, isLoopback: false, deviceId: resolvedDeviceToken.deviceId, scopes: resolvedDeviceToken.scopes, source: resolvedDeviceToken.source }
      : { authenticated: false, isLoopback: false, scopes: new Set(), source: resolvedDeviceToken?.code || 'missing-token', retryable: !!resolvedDeviceToken?.retryable };
  });
  const savedLookup = runCtm._lookupDeviceTokenOffWriter;
  const savedWorkerOp = runCtm._runCtmDbWorkerOp;
  let writerDispatches = 0;
  // The held writer: any db-owner round trip never settles — exactly the live failure.
  runCtm._runCtmDbWorkerOp = () => { writerDispatches += 1; return new Promise(() => {}); };
  runCtm._lookupDeviceTokenOffWriter = async () => ({
    authenticated: true, deviceId: 'lookup-device', scopes: new Set(['read']), source: 'device-token', renewal: null,
  });
  try {
    const auth = await wall._legacyAuthContextForRequest(lookupReq('ctmdev1_lookupa'), new URL(LOOKUP_URL));
    assert.equal(auth.authenticated, true, 'the read path answered while the writer was held');
    assert.equal(auth.deviceId, 'lookup-device');
    assert.equal(writerDispatches, 0, 'no renewal was due ⇒ no owner write was even dispatched');
  } finally {
    runCtm._lookupDeviceTokenOffWriter = savedLookup;
    runCtm._runCtmDbWorkerOp = savedWorkerOp;
    restore();
  }
});

test('wall: a lookup that cannot answer in 2 s answers HTTP 503 auth_store_busy, not a hang', async () => {
  wireWall({ flag: undefined });                       // the full guard wiring (rule table, limiter, fake res)
  S.resolveAuthContext = realResolveAuthContext;       // the REAL resolver, so the source flows through
  const savedLookup = runCtm._lookupDeviceTokenOffWriter;
  runCtm._lookupDeviceTokenOffWriter = () => new Promise(() => {});   // the read pool never answers
  try {
    const auth = await wall._legacyAuthContextForRequest(lookupReq('ctmdev1_lookupb'), new URL(LOOKUP_URL));
    assert.equal(auth.authenticated, false);
    assert.equal(auth.source, 'auth_store_busy');
    assert.equal(auth.retryable, true);

    // ...and through the shipped wall, that source is a 503 + Retry-After: 2 with its own JSON body.
    const res = fakeRes();
    const dispatched = await wall._authorizeHttpRequest(lookupReq('ctmdev1_lookupb'), res, new URL(LOOKUP_URL));
    assert.equal(dispatched, false, 'a store-busy lookup must refuse, never dispatch unauthenticated');
    assert.equal(res.statusCode, 503, `expected 503, got ${res.statusCode} (body: ${res.body})`);
    assert.equal(res.headers['Retry-After'], '2');
    assert.deepEqual(JSON.parse(res.body), { ok: false, code: 'auth_store_busy', retryable: true });
  } finally {
    runCtm._lookupDeviceTokenOffWriter = savedLookup;
  }
});

test('wall: the request-path lookup runs inside a request zone without a main-DB op', async () => {
  const census = require('../lib/main-db-census');
  const { loadSqliteDriver } = require('../lib/sqlite-driver');
  const Database = loadSqliteDriver({ source: 'lookup-request-zone-test' });
  const rawDb = new Database(':memory:');
  const instrumented = census.maybeInstrument(rawDb);
  const restore = wireLookup((req, url, options) => options.resolveDeviceToken());
  const savedLookup = runCtm._lookupDeviceTokenOffWriter;
  runCtm._lookupDeviceTokenOffWriter = async () => ({ authenticated: true, deviceId: 'lookup-zone', scopes: new Set(['read']), source: 'device-token', renewal: null });
  S.dbModule = { getDb: () => instrumented };
  S.mobileAuthStore = { resolveDeviceToken: () => { instrumented.prepare('SELECT 1 AS x').get(); return null; } };
  try {
    // The guard is armed (mode 'throw' by default): the OLD shape — a main-handle read inside the
    // zone — is exactly what this change removes.
    assert.throws(
      () => census.runInRequestZone({ method: 'GET', pathname: FREE_PATH }, () => instrumented.prepare('SELECT 1 AS x').get()),
      (error) => error?.code === 'CTM_MAIN_DB_REQUEST_FORBIDDEN',
      'the instrumented main handle must refuse a request-zone read (the guard this change satisfies)',
    );
    census.getRequestGuard({ reset: true });
    const auth = await census.runInRequestZone({ method: 'GET', pathname: FREE_PATH },
      () => wall._legacyAuthContextForRequest(lookupReq('ctmdev1_lookupd'), new URL(LOOKUP_URL)));
    assert.equal(auth.authenticated, true);
    assert.equal(census.getRequestGuard().throws, 0, 'the lookup performed no main-DB op inside the request zone');
  } finally {
    runCtm._lookupDeviceTokenOffWriter = savedLookup;
    rawDb.close();
    restore();
  }
});
