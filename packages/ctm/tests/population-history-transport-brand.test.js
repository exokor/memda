'use strict';

// The root cause: the history transport's IDENTITY PROBE is not a sync-data exchange,
// so it must not be brand-judged.
//
// Route contract:
//   GET  /api/sync/manifest                   -> 200, NO X-CTM-Storage-Brand header
//   POST /api/population/history              -> the sync routes stamp it (enforceStorageBrand)
// (The identity probe now dials the sync-scoped ALIAS `/api/sync/manifest` — the same
// handler as `/api/instance/manifest`, which the pool peer bearer is deliberately refused. Both routes
// serve the brand-less identity document, so the same judgement still applies to whichever path.)
// The identity document is served by the plain manifest route, which carries no brand, while
// `dial()` judged EVERY reply through `replyStorageBrandMismatch()` — and that treats a reply with no
// brand header as a mismatch (`peer` empty -> mismatch). So the pin fails `storage_brand_mismatch`
// on `phase: 'pin'` for every candidate and `openExchange` never opens.
//
// These cases pin BOTH halves of the fix:
//   (a) a manifest with NO brand header pins, and the following branded POST still succeeds;
//   (b) a manifest with NO brand header + a POST whose reply carries a DIFFERENT brand is still
//       refused `storage_brand_mismatch` — the gate still holds where it belongs;
//   (c) a POST that answers the receiver's own 409 brand refusal is refused the same way.
// Both ends stay bounded and no DB, port or server is needed: the transport factory is driven with an
// injected `fetchImpl` (the shape the folded brand cases below and
// tests-integration/population-history-flow.test.js use).

const assert = require('node:assert/strict');
const test = require('node:test');

const { STORAGE_BRAND_HEADER } = require('@memda/shared/storage-brand');
const transportModule = require('../lib/population-history-transport');
// (folded from tests/population-history-skip-reasons.test.js): the history
// driver's SILENT skips and its per-tick summary. Requires merged to the top of this file.
const flow = require('../lib/population-history');
const populationApi = require('../lib/api/population');

const SELF = 'self';
// A driven dev instance, dialled on loopback.
const PEER = 'dev-peer';
const ROW = { instanceId: PEER, url: 'http://127.0.0.1:4631', enabled: true };

/** Read one request header off the injected fetch's options, case-insensitively. */
function headerOf(options, name) {
  const want = String(name).toLowerCase();
  for (const [key, value] of Object.entries((options && options.headers) || {})) {
    if (key.toLowerCase() === want) return value;
  }
  return null;
}

/**
 * A peer whose MANIFEST reply carries NO brand header (the identity document, exactly as a live dev
 * instance answers) and whose POST reply carries `postBrand` (or the receiver's own 409 refusal when
 * `postRefusal` is set). `seen` records `${method} ${url}` for both dials plus the brand header the
 * REQUEST carried, so the test can prove the request is still branded.
 */
function fakePeer({ postBrand = 'memda', postRefusal = false, postStatus = null } = {}) {
  const seen = [];
  const fetchImpl = async (url, options) => {
    const brand = headerOf(options, STORAGE_BRAND_HEADER);
    seen.push({ call: `${options.method} ${url}`, brand });
    const isManifest = String(url).endsWith(transportModule.MANIFEST_PATH);
    if (isManifest) {
      // The identity document: 200 { instanceId: <peer> } and NO X-CTM-Storage-Brand header at all.
      return {
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ ok: true, instanceId: PEER }),
      };
    }
    if (postRefusal) {
      return {
        status: 409,
        headers: { get: () => null },
        text: async () => JSON.stringify({ ok: false, error: 'storage_brand_mismatch', mine: 'foreignbrand', theirs: null }),
      };
    }
    return {
      status: postStatus || 200,
      headers: { get: (name) => (String(name).toLowerCase() === STORAGE_BRAND_HEADER.toLowerCase() ? postBrand : null) },
      text: async () => JSON.stringify({ ok: true, throughSeq: 3 }),
    };
  };
  return { fetchImpl, seen };
}

function transportFor(peer) {
  return transportModule.createHistoryTransport({
    fetchImpl: peer.fetchImpl,
    selfInstanceId: SELF,
    storageBrand: 'memda',
  });
}

const CURSOR = { v: 1, op: 'cursor', targetInstanceId: PEER };

/* ------------------------------------------------------------------------------------------------
 * (a) an UNBRANDED manifest pins and the branded POST still sends.
 * ---------------------------------------------------------------------------------------------- */

test('(a) a manifest with NO brand header pins, and the branded history POST still succeeds', async () => {
  const peer = fakePeer({ postBrand: 'memda' });
  const transport = transportFor(peer);

  const exchange = await transport.openExchange({ row: ROW, scope: 'own-origin' });
  assert.equal(exchange.ok, true, `the identity probe pins an unbranded manifest (got ${JSON.stringify(exchange)})`);
  // The pin FAILURE this fixes is `phase: 'pin'` -> `storage_brand_mismatch`; assert the code is
  // never that.
  assert.notEqual(exchange.code, 'storage_brand_mismatch');
  assert.equal(exchange.pinnedOrigin, ROW.url);

  const body = transportModule.prepareBody(CURSOR);
  const sent = await transport.send(exchange, { op: 'cursor', prepared: body.prepared, bytes: body.bytes });
  exchange.close();

  assert.equal(sent.ok, true, `the branded POST after the pin still succeeds (got ${JSON.stringify(sent)})`);
  assert.deepEqual(peer.seen.map((entry) => entry.call), [
    `GET ${ROW.url}${transportModule.MANIFEST_PATH}`,
    `POST ${ROW.url}${transportModule.HISTORY_PATH}`,
  ], 'exactly one manifest probe and one history POST');
  // Skipping the JUDGEMENT never skips the HEADER: both requests still carry this node's brand, so the
  // receiver's own `enforceStorageBrand` gate still sees a branded caller.
  assert.deepEqual(peer.seen.map((entry) => entry.brand), ['memda', 'memda'], 'the requests still CARRY the brand header');
  const snap = transport.snapshot();
  assert.equal(snap.exchanges, 1);
  assert.equal(snap.manifestProbes, 1);
  assert.equal(snap.failedSends, 0);
});

/* ------------------------------------------------------------------------------------------------
 * (b) the gate still holds on the POST reply.
 * ---------------------------------------------------------------------------------------------- */

test('(b) a POST reply with a DIFFERENT brand is still refused storage_brand_mismatch', async () => {
  const peer = fakePeer({ postBrand: 'foreignbrand' });
  const transport = transportFor(peer);

  const exchange = await transport.openExchange({ row: ROW, scope: 'own-origin' });
  assert.equal(exchange.ok, true, 'the unbranded identity manifest still pins');

  const body = transportModule.prepareBody(CURSOR);
  const sent = await transport.send(exchange, { op: 'cursor', prepared: body.prepared, bytes: body.bytes });
  exchange.close();

  assert.equal(sent.ok, false, 'a peer on another storage brand is never written to');
  assert.equal(sent.code, 'storage_brand_mismatch');
  assert.equal(sent.status, 200, 'the refusal is this node\'s own judgement of the peer reply');
  assert.equal(transport.snapshot().failedSends, 1, 'a refused send is counted');
});

/* ------------------------------------------------------------------------------------------------
 * (c) the receiver's own 409 brand refusal is still read as a refusal.
 * ---------------------------------------------------------------------------------------------- */

test('(c) a 409 brand refusal from the receiver is still refused storage_brand_mismatch', async () => {
  const peer = fakePeer({ postRefusal: true });
  const transport = transportFor(peer);

  const exchange = await transport.openExchange({ row: ROW, scope: 'own-origin' });
  assert.equal(exchange.ok, true, 'the unbranded identity manifest still pins');

  const body = transportModule.prepareBody(CURSOR);
  const sent = await transport.send(exchange, { op: 'cursor', prepared: body.prepared, bytes: body.bytes });
  exchange.close();

  assert.equal(sent.ok, false);
  assert.equal(sent.code, 'storage_brand_mismatch');
  assert.equal(sent.status, 409);
  assert.equal(transport.snapshot().failedSends, 1, 'a refused send is counted');
});

/* ------------------------------------------------------------------------------------------------
 * (folded from tests/population-history-manifest-scope.test.js): the
 * history transport's IDENTITY PROBE must dial a route the credential it presents is actually
 * authorized for.
 *
 * `GET /api/population/status` on the coordinator (A) surfaces a failed pin per recipient under
 * `.history.lastTick.results` (a refusal carries `ok: false` plus the `code`/`phase`).
 * Root cause: lib/population-history-transport.js's pin probed `GET /api/instance/manifest` with the
 * pool peer bearer, which resolves to scopes {'sync','peer-control'} (lib/auth-context.js:222 pool,
 * :270 env — the SAME principal class). `/api/instance/manifest` is a plain `read` row with no
 * `peerControl` flag (lib/auth-rules.js:1035), and it is DELIBERATELY so: tests/peer-control-auth.test.js
 * pins it among the rows the peer bearer must be REFUSED (it answers THIS machine's own identity, not
 * a sync peer's). So the auth rule must NOT be widened; the transport must dial the sync-scoped ALIAS
 * of the same identity handler instead — `GET /api/sync/manifest` (lib/auth-rules.js:978), which
 * lib/api/services.js:113 routes to the very same `apiInstanceManifest` handler.
 *
 * This is a pure auth-table check: the REAL lib/auth-rules.js rows judged against the REAL principal
 * lib/auth-context.js resolves for the peer bearer. No server, no port, no db, no process.env write
 * (the peer secret is passed as the explicit `env` argument `resolveAuthContext` already accepts).
 * ---------------------------------------------------------------------------------------------- */

const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const { resolveAuthContext } = require('../lib/auth-context');
const { authorize, getHttpAuthRule } = require('../lib/auth-rules');
const transport = require('../lib/population-history-transport');

const PEER_ID = 'hub-laptop';
const PEER_TOKEN = 'peer-bearer-wp7k';
// The two shapes the box accepts for a paired peer (lib/auth-context.js parseSyncPeerTokens), exactly
// as tests/peer-control-auth.test.js builds them. The machine POOL secret takes the other branch
// (lib/auth-context.js:222) and mints the identical {'sync','peer-control'} set, so this env form is
// the same principal class the pool bearer resolves to.
const PEER_ENV = { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [PEER_ID]: PEER_TOKEN }) };

// The relay leg: the box sees the SSH forward on 127.0.0.1 with the tunnel's forwarding markers, so
// packages/shared/request-provenance.js refuses to call it loopback — the peer must authenticate as itself.
const RELAY_MARKERS = { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' };

// Mirrors server.js's getAuthToken for the two shapes the peer leg can present (bearer header, and
// the `?token=` query form on a non-sync path).
function getAuthToken(req, url) {
  const header = String(req?.headers?.authorization || '');
  const bearer = /^bearer\s+(\S+)/i.exec(header);
  if (bearer) return bearer[1];
  const query = url?.searchParams?.get('token');
  return query || null;
}

function relayPeerRequest() {
  return {
    method: 'GET',
    url: '/ws',
    headers: {
      host: 'box.example:3456',
      ...RELAY_MARKERS,
      authorization: `Bearer ${PEER_TOKEN}`,
      'x-ctm-sync-peer': PEER_ID,
    },
    socket: { remoteAddress: '127.0.0.1' },
  };
}

/** The REAL principal the box resolves for the peer bearer, through the real pipeline pieces. */
function peerPrincipal() {
  return resolveAuthContext(relayPeerRequest(), new URL('http://box.example:3456/ws'), {
    config: {},
    env: PEER_ENV,
    getAuthToken,
    isLocalhost: isLoopbackRequest,
  });
}

/* ------------------------------------------------------------------------------------------------
 * The transport probes a route its OWN credential can reach.
 * ---------------------------------------------------------------------------------------------- */

test('the peer bearer is AUTHORIZED for the transport\'s identity probe path', () => {
  const peer = peerPrincipal();
  // Identity first: this is the pool peer bearer's principal class — {'sync','peer-control'}.
  assert.equal(peer.authenticated, true, 'the peer bearer authenticates');
  assert.equal(peer.isLoopback, false, 'the relay shape is never loopback');
  assert.equal(peer.source, 'sync-peer-token');
  assert.deepEqual([...peer.scopes].sort(), ['peer-control', 'sync'],
    'the peer bearer carries the sync scope (lib/auth-context.js:222/:270)');

  const rule = getHttpAuthRule('GET', transport.MANIFEST_PATH);
  assert.ok(rule, `GET ${transport.MANIFEST_PATH} must have an auth rule row`);
  assert.equal(rule.scope, 'sync', 'the probe path is the sync-scoped alias of the identity handler');
  assert.deepEqual(authorize(peer, rule, { enforceStepUp: true }), { ok: true },
    `the pool peer bearer must reach GET ${transport.MANIFEST_PATH} — the pin that failed `
    + 'insufficient_scope (phase: "pin") while the probe dialled /api/instance/manifest');
});

// Reversed the old "never widened" pin: the
// read-scoped identity row is ALSO lib/peer-identity.js verifyOriginIdentity's probe (PROBE_PATH), which
// members already in the field send with the pool bearer, so the row now carries `peerControl`. It stays
// `read`-scoped and untagged for reach links; this transport still dials its own sync-scoped alias.
test('the same peer bearer now READS /api/instance/manifest through the peerControl flag', () => {
  const peer = peerPrincipal();
  const rule = getHttpAuthRule('GET', '/api/instance/manifest');
  assert.ok(rule, 'GET /api/instance/manifest must have an auth rule row');
  assert.equal(rule.scope, 'read', 'the identity manifest stays a read row');
  assert.equal(rule.peerControl, true, 'flagged peerControl for the identity probe');
  assert.equal(rule.reach, undefined, 'and never opened to a shared reach link');
  assert.deepEqual(authorize(peer, rule, { enforceStepUp: true }), { ok: true });
});

test('the two paths are distinct — the alias is not the read row', () => {
  // Under the OLD MANIFEST_PATH this test file fails on the FIRST case above (the peer is refused the
  // probe path); this assertion is the terse statement of the same fact.
  assert.notEqual(transport.MANIFEST_PATH, '/api/instance/manifest',
    'the probe must dial the sync-scoped alias, never the read-scoped identity row');
  const aliasRule = getHttpAuthRule('GET', transport.MANIFEST_PATH);
  const identityRule = getHttpAuthRule('GET', '/api/instance/manifest');
  assert.notEqual(aliasRule, identityRule, 'the alias and the identity row are different rules');
});

/* ------------------------------------------------------------------------------------------------
 * (folded from
 * tests/population-history-skip-reasons.test.js): every SILENT skip in the history driver must say
 * WHY, and the tick must publish a summary.
 *
 * WHY. Data can move for one domain (the brain) while the history domain never does, and the tick
 * result is otherwise
 * published NOWHERE (`GET /api/instance/sync-status` `transport.lastResult` is `null`), so a stuck
 * domain is invisible. The driver's
 * own snapshot is the one place that can say "the role was not enabled" or "no recipient was admitted".
 *
 * This drives the ACTUAL driver (`lib/population-history.js`) with an injected transport double — no
 * real db, no server, no port, no clock wait — so a passing run also proves every skip stayed a skip.
 *
 * FOLD NOTE: this section's fixtures keep their own names; the one clashing binding, the source file's
 * `SELF = 'ctm-history-primary'`, is renamed `HISTORY_SELF` here (this file already owns `SELF = 'self'`
 * for the transport-brand fixtures above).
 * ---------------------------------------------------------------------------------------------- */
const HISTORY_SELF = 'ctm-history-primary';
const STANDBY = 'ctm-history-standby';
const POOL = 'pool-history-1';
const DIGEST = 'a'.repeat(64);
const NOW = 1_700_000_000_000;
const SKIP = 'population_history_skipped:';
// lib/population-history.js#REASON_LIMIT — the bound `_reason` applies (oldest entry evicted first),
// the SAME bound the data producer applies.
const REASON_LIMIT = 12;

function assignment() {
  return { poolId: POOL, authorityId: 'owner-pinned-flow', revision: 1, coordinatorIds: [HISTORY_SELF, STANDBY] };
}

function machineRow(instanceId) {
  return { instanceId, enabled: true, url: `http://${instanceId}.test` };
}

/**
 * A transport double: the cursor is answered 0, and every replica page is answered with the page's OWN
 * last `fanoutSeq` (read off the prepared body), so the driver's ACK validation is exercised for real.
 * An admitted peer with no machine row never reaches it — the driver skips first.
 */
function fakeTransport() {
  const posts = [];
  return {
    posts,
    async openExchange({ guard } = {}) {
      if (typeof guard === 'function') {
        const verdict = guard();
        if (!verdict || verdict.ok !== true) return { ok: false, code: (verdict && verdict.code) || 'population_cancelled' };
      }
      return { ok: true, pin: 'http://peer.test', close() {} };
    },
    async send(_exchange, { op, prepared } = {}) {
      posts.push(op);
      if (op === 'cursor') return { ok: true, json: { throughSeq: 0 } };
      let body = {};
      try { body = JSON.parse(String(prepared || '{}')); } catch { body = {}; /* expected: a malformed body is answered as an empty page */ }
      const entries = Array.isArray(body.entries) ? body.entries : [];
      const last = entries.length ? entries[entries.length - 1].fanoutSeq : 0;
      return { ok: true, json: { throughSeq: last } };
    },
  };
}

/**
 * A PRIMARY driver context: `self === roots[0]`, so `runTick` takes the fanout half. `admitted` is the
 * runtime's admitted set (which also feeds `bulkReplicaPeerIds`), `rows` is the cached registry, and
 * `role` is the hub role the fanout gate reads.
 */
function primaryDeps({
  admitted = [STANDBY], rows = [machineRow(HISTORY_SELF), machineRow(STANDBY)],
  role = { enabled: 1, state: 'ready', historyMode: 'existing' },
  fanoutPages = 1, transport = fakeTransport(),
} = {}) {
  return {
    transport,
    configuration: {
      currentPopulationConfiguration: () => ({ configured: true, assignment: assignment(), poolId: POOL }),
      activePoolId: () => POOL,
    },
    runtime: {
      snapshot: () => ({
        configured: true, self: HISTORY_SELF, roots: [HISTORY_SELF, STANDBY], assignmentDigest: DIGEST,
        acknowledgedTargets: [], admittedPeerIds: [...admitted],
      }),
      isAdmittedPeer: (id) => admitted.includes(id),
      bulkReplicaPeerIds: () => admitted.filter((id) => id === STANDBY),
    },
    machineRegistry: { listMachines: () => rows },
    selfInstanceId: HISTORY_SELF,
    hubRole: role,
    now: () => NOW,
    owner: async (op, args) => {
      if (op === 'status') {
        return { ok: true, ownThrough: 0, seedDone: true, pendingFiles: 0, replicaThrough: 0, sourceThrough: 0, selfInstanceId: HISTORY_SELF };
      }
      if (op === 'seed') return { ok: true, done: true, phase: 'done', seedDone: true, pendingFiles: 0 };
      if (op === 'fanoutPage') {
        const index = Math.floor((Number(args && args.afterSeq) || 0) / flow.PAGE_LIMIT);
        if (index >= fanoutPages) return { ok: true, entries: [], more: false, seedDone: true };
        const entries = Array.from({ length: flow.PAGE_LIMIT }, (_v, offset) => ({
          fanoutSeq: index * flow.PAGE_LIMIT + offset + 1,
          sourceInstanceId: HISTORY_SELF,
          sourceSeq: index * flow.PAGE_LIMIT + offset + 1,
          entry: { entityType: 'folder', entityId: `fanout-${index}-${offset}`, op: 'upsert', payload: { offset } },
        }));
        return { ok: true, entries, more: index + 1 < fanoutPages, seedDone: true };
      }
      return { ok: true };
    },
  };
}

/** Drive ONE tick with the given deps; the driver is reset first so each case starts from zero state. */
async function tickOnce(deps) {
  flow._resetForTests();
  flow.configure(deps);
  flow.start();
  const result = await flow.tick();
  const snapshot = flow.snapshot();
  flow.stop();
  return { result, snapshot };
}

function reasonCodes(snapshot) {
  return (snapshot.counts.reasons || []).map((entry) => entry.code);
}

test('(a) an EMPTY recipient list records `…:no_recipients` with the plan facts', async () => {
  const { result, snapshot } = await tickOnce(primaryDeps({ admitted: [], rows: [machineRow(HISTORY_SELF)] }));

  // The return value is UNCHANGED (a tick with nothing to feed is still an ok tick)…
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.role, 'primary');
  assert.deepEqual(result.replicas, [], 'no recipient means no result row');

  const codes = reasonCodes(snapshot);
  assert.ok(codes.includes(`${SKIP}no_recipients`), `expected the named empty-feed skip, got ${JSON.stringify(codes)}`);
  const entry = snapshot.counts.reasons.find((row) => row.code === `${SKIP}no_recipients`);
  assert.equal(entry.bulkReplicaPeerIds, 0, 'the runtime admitted no bulk replica peer');
  assert.deepEqual(entry.defaultReplicaTargets, [], 'the plan held no default replica target');
  assert.ok(Number.isSafeInteger(entry.at), 'each entry carries the tick clock it was recorded at');
});

test('(b) a recipient with no machine row records `…:row_unavailable:<recipientId>`', async () => {
  const { result, snapshot } = await tickOnce(primaryDeps({ rows: [machineRow(HISTORY_SELF)] }));

  // The skip is a silent `ok:true` on the result — unchanged — and the ledger names it.
  assert.deepEqual(result.replicas, [{ recipientId: STANDBY, ok: true, skipped: 'row_unavailable' }], JSON.stringify(result.replicas));
  const codes = reasonCodes(snapshot);
  assert.ok(codes.includes(`${SKIP}row_unavailable:${STANDBY}`), `expected the named row skip, got ${JSON.stringify(codes)}`);
});

test('(c) a hub role that is not enabled records `…:population_role_unavailable`', async () => {
  const { result, snapshot } = await tickOnce(primaryDeps({ role: { enabled: 0, state: 'unconfigured', historyMode: 'existing' } }));

  // The refusal itself is UNCHANGED — this change only makes it say where it happened.
  assert.deepEqual(result.replicas, [{ recipientId: '', ok: false, code: 'population_role_unavailable' }], JSON.stringify(result.replicas));
  assert.equal(result.ok, false, 'a refused feed is not an ok tick');
  const codes = reasonCodes(snapshot);
  assert.ok(codes.includes(`${SKIP}population_role_unavailable`), `expected the named role refusal, got ${JSON.stringify(codes)}`);
});

test('(d) a tick that sends a page counts it and lists the recipient in `lastTick`', async () => {
  const transport = fakeTransport();
  const { snapshot } = await tickOnce(primaryDeps({ fanoutPages: 1, transport }));

  assert.ok(snapshot.counts.pagesSent >= 1, `expected at least one page sent, saw ${snapshot.counts.pagesSent}`);
  assert.equal(snapshot.counts.entriesSent, flow.PAGE_LIMIT, 'the whole page of entries is counted');
  assert.ok(transport.posts.filter((op) => op === 'replica').length >= 1, 'a replica page really went on the wire');

  assert.ok(snapshot.lastTick, 'the tick published a summary');
  assert.equal(snapshot.lastTick.ok, true);
  assert.equal(snapshot.lastTick.role, 'primary');
  assert.equal(snapshot.lastTick.at, NOW, 'the summary carries the tick clock');
  assert.deepEqual(snapshot.lastTick.recipients, [STANDBY], 'the summary names the recipient fed');
  const row = snapshot.lastTick.results.find((entry) => entry.recipientId === STANDBY);
  assert.ok(row, `expected the recipient in lastTick.results, got ${JSON.stringify(snapshot.lastTick.results)}`);
  assert.equal(row.ok, true);
  assert.equal(row.sentPages, 1);
  assert.equal(row.entriesSent, flow.PAGE_LIMIT);
  assert.ok(!('entries' in row) && !('entry' in row), 'no payload/entry ever rides the summary');
});

test('the ledger is bounded, prefixed, and `lastTick` is a summary of the newest tick', async () => {
  const { snapshot } = await tickOnce(primaryDeps({ rows: [machineRow(HISTORY_SELF)] }));
  const codes = reasonCodes(snapshot);
  assert.ok(codes.length <= REASON_LIMIT, 'the ledger stays bounded');
  assert.ok(codes.every((code) => code.startsWith(SKIP)), `every entry names itself: ${JSON.stringify(codes)}`);
  assert.ok(snapshot.counts.reasons.every((entry) => Number.isSafeInteger(entry.at)), 'each entry carries its tick clock');
  assert.ok(snapshot.lastTick && Array.isArray(snapshot.lastTick.results), 'the newest tick is summarised');
  assert.ok(snapshot.counts.pagesSent >= 0 && snapshot.counts.entriesSent >= 0, 'the lifetime totals are numbers');
});

test('a DECLINED tick also records a named reason and its own summary', async () => {
  // No driver started: `runTick` declines `stopped` before it reads anything.
  flow._resetForTests();
  const stopped = await flow.tick();
  const snapshot = flow.snapshot();
  assert.deepEqual(stopped, { ok: false, declined: 'stopped' }, 'the decline return value is UNCHANGED');
  assert.ok(reasonCodes(snapshot).includes(`${SKIP}stopped`), `expected the named decline, got ${JSON.stringify(reasonCodes(snapshot))}`);
  assert.equal(snapshot.lastTick.ok, false);
  assert.equal(snapshot.lastTick.role, 'unknown');
  assert.deepEqual(snapshot.lastTick.results, []);
  flow.stop();
});

test('`GET /api/population/status` answers a `history` key', async () => {
  // The driver is INJECTED (the hosted worker hands over the very instance it drives); the route reads
  // its snapshot defensively, exactly as it reads the data producer's.
  const deps = primaryDeps({ rows: [machineRow(HISTORY_SELF)] });
  flow._resetForTests();
  flow.configure(deps);
  flow.start();
  await flow.tick();

  const sent = [];
  populationApi.configure({
    history: flow,
    sendJsonResponse: (res, status, payload) => sent.push({ status, payload }),
  });
  try {
    await populationApi.handleStatus({}, {});
  } finally {
    populationApi._resetForTests();
    flow._resetForTests();
  }

  assert.equal(sent.length, 1, 'exactly one JSON body');
  assert.equal(sent[0].status, 200);
  assert.ok(sent[0].payload.history, 'the history snapshot is present');
  const codes = (sent[0].payload.history.counts.reasons || []).map((entry) => entry.code);
  assert.ok(codes.includes(`${SKIP}row_unavailable:${STANDBY}`), `expected the ledger on the route, got ${JSON.stringify(codes)}`);
});

test('with NO driver injected the route still answers 200 and always carries `history`', async () => {
  // The lazy `require('../population-history')` is what production relies on (server/init/13.js is not
  // touched): the module's own singleton snapshot. Either way the key is present and the read is 200.
  const sent = [];
  populationApi.configure({
    history: null,
    sendJsonResponse: (res, status, payload) => sent.push({ status, payload }),
  });
  try {
    await populationApi.handleStatus({}, {});
  } finally {
    populationApi._resetForTests();
    flow._resetForTests();
  }

  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 200, 'a driver that cannot be resolved is never a 500');
  assert.ok('history' in sent[0].payload, 'the key is always present');
});


/* ------------------------------------------------------------------------------------------------
 * The loopback fix, folded from tests/population-loopback-dial.test.js:
 * every transport that dials a machine ROW url itself must send an SSH/tailnet forward row
 * (`http://<name>.localhost:<port>`, RFC 6761 section 6.3 — unresolvable in Node on macOS) to 127.0.0.1.
 * Rationale in lib/loopback-dial.js.
 * ---------------------------------------------------------------------------------------------- */
// The loopback fix: the population plane and
// the memory transports dial machine ROW urls on their own, and an SSH-forward row is
// `http://<name>.localhost:<port>` — a name RFC 6761 section 6.3 reserves for loopback, but which Node on
// macOS does NOT resolve. Such a row dialled as-is yields
// `population_transport_failed`.
//
// These cases pin the SAME one-line rewrite (lib/loopback-dial.js, already applied at the three
// choke points) at every dial site that can be driven WITHOUT a DB, a server or a live Memda client:
// the data transport, the history transport, the runtime interest round, the directory's one JSON
// round trip, and the proxy's box forward. Each drives the exported entry with an injected fetch spy
// and asserts (a) a `<name>.localhost` row is dialled on 127.0.0.1 and (b) a LAN row is dialled
// EXACTLY as registered.
//
// The read-only half is the census at the bottom: the five dial sites that need a DB / server /
// live Memda client (population-readthrough, memory-join, memory-sync, memory-sync-verify,
// hub-bridge-demand) cannot be driven from a pure unit test, so their wrap is asserted at the source
// level and their behaviour is covered by their own suites.

const fs = require('node:fs');
const path = require('node:path');

const dataTransportModule = require('../lib/population-data-transport');
const historyModule = require('../lib/population-history-transport');
const runtimeModule = require('../lib/population-runtime');
const directoryModule = require('../lib/population-directory');
const proxyModule = require('../lib/remote-machine-proxy');

// The row shapes the fleet actually mints: an SSH/tailnet forward row (bin/ctm-pool.js) and a LAN row.
const ROW_URL = 'http://box.localhost:4600';
const LOOPBACK = 'http://127.0.0.1:4600';
const LAN_URL = 'http://192.0.2.7:3456';
const FORWARD_ROW = { instanceId: 'box', url: ROW_URL, enabled: true };
const LAN_ROW = { instanceId: 'box', url: LAN_URL, enabled: true };

/** A response the transports accept: the same storage brand, a JSON body, no redirect. */
function jsonResponse(body) {
  return {
    status: 200,
    ok: true,
    headers: { get: (name) => (String(name).toLowerCase() === STORAGE_BRAND_HEADER.toLowerCase() ? 'memda' : null) },
    text: async () => JSON.stringify(body),
  };
}

/* ------------------------------------------------------------------------------------------------
 * 1. The native data transport (`getVector` -> the ONE `dial`).
 * ---------------------------------------------------------------------------------------------- */

test('the data transport dials a <name>.localhost row on loopback and a LAN row unchanged', async () => {
  const calls = [];
  const transport = dataTransportModule.createTransport({
    fetchImpl: async (url, options) => {
      calls.push(`${options.method} ${url}`);
      return jsonResponse({ ok: true, vector: {} });
    },
    selfInstanceId: 'self',
    storageBrand: 'memda',
  });
  const res = await transport.getVector({ row: FORWARD_ROW, domain: 'brain', scope: 'own-origin' });
  assert.equal(res.ok, true, 'the forward row answers');
  assert.equal(calls[0], `GET ${LOOPBACK}/api/sync/brain/v2/vector`);
  assert.ok(calls[0].endsWith(`/api/sync/brain/v2/vector`), 'the fixed route is kept');
  assert.ok(calls[0].includes(`${LOOPBACK}/`), 'the row is dialled on 127.0.0.1 with its own port');
  // The ROW keeps its name: only the dial target is rewritten (identity is pinned elsewhere).
  assert.equal(FORWARD_ROW.url, ROW_URL);

  const lanCalls = [];
  const lanTransport = dataTransportModule.createTransport({
    fetchImpl: async (url, options) => {
      lanCalls.push(`${options.method} ${url}`);
      return jsonResponse({ ok: true });
    },
    selfInstanceId: 'self',
    storageBrand: 'memda',
  });
  await lanTransport.getVector({ row: LAN_ROW, domain: 'brain', scope: 'own-origin' });
  assert.deepEqual(lanCalls, [`GET ${LAN_URL}/api/sync/brain/v2/vector`], 'a LAN row is dialled exactly as registered');
});

/* ------------------------------------------------------------------------------------------------
 * 2. The history transport (`openExchange` probe + `send` POST).
 * ---------------------------------------------------------------------------------------------- */

test('the history transport dials the pin probe and the page on loopback', async () => {
  const calls = [];
  const transport = historyModule.createHistoryTransport({
    fetchImpl: async (url, options) => {
      calls.push(`${options.method} ${url}`);
      return jsonResponse(url.endsWith(historyModule.MANIFEST_PATH) ? { ok: true, instanceId: 'box' } : { ok: true });
    },
    selfInstanceId: 'self',
    storageBrand: 'memda',
  });
  const exchange = await transport.openExchange({ row: FORWARD_ROW, scope: 'own-origin' });
  assert.equal(exchange.ok, true);
  assert.equal(exchange.pinnedOrigin, ROW_URL, 'the PIN keeps the row name — only the dial is rewritten');
  await transport.send(exchange, { op: 'cursor', prepared: '{}', bytes: 2 });
  exchange.close();
  assert.deepEqual(calls, [
    `GET ${LOOPBACK}${historyModule.MANIFEST_PATH}`,
    `POST ${LOOPBACK}/api/population/history`,
  ]);

  const lanCalls = [];
  const lanTransport = historyModule.createHistoryTransport({
    fetchImpl: async (url, options) => {
      lanCalls.push(`${options.method} ${url}`);
      return jsonResponse({ ok: true, instanceId: 'box' });
    },
    selfInstanceId: 'self',
    storageBrand: 'memda',
  });
  const lanExchange = await lanTransport.openExchange({ row: LAN_ROW, scope: 'own-origin' });
  assert.equal(lanExchange.ok, true);
  lanExchange.close();
  assert.deepEqual(lanCalls, [`GET ${LAN_URL}${historyModule.MANIFEST_PATH}`], 'a LAN row is dialled exactly as registered');
});

/* ------------------------------------------------------------------------------------------------
 * 3. The runtime interest round (`sendInterest` -> the ONE interest dial).
 * ---------------------------------------------------------------------------------------------- */

test('the runtime interest round dials a <name>.localhost row on loopback', async () => {
  const calls = [];
  const interest = runtimeModule.createInterestTransport({
    machineRow: () => FORWARD_ROW,
    fetch: async (url, options) => {
      calls.push(`${options.method} ${url}`);
      // readCappedBody iterates `response.body`, so the fake answer is an async-iterable of bytes.
      return { status: 200, body: [Buffer.from(JSON.stringify({ ok: true }), 'utf8')] };
    },
    peerHeadersFor: () => ({}),
    selfInstanceId: () => 'self',
    setTimeoutFn: () => 1,
    clearTimeoutFn: () => {},
  });
  const body = { v: 1, assignmentDigest: 'a'.repeat(64), targetInstanceId: 'box' };
  const res = await interest.sendInterest('box', body);
  assert.equal(res.ok, true, `the interest is admitted (got ${JSON.stringify(res)})`);
  assert.equal(calls[0], `POST ${LOOPBACK}${runtimeModule.INTEREST_PATH}`);
  assert.ok(calls[0].includes(`${LOOPBACK}/`), 'the interest is dialled on 127.0.0.1 with the row port');

  const lanCalls = [];
  const lanInterest = runtimeModule.createInterestTransport({
    machineRow: () => LAN_ROW,
    fetch: async (url, options) => {
      lanCalls.push(`${options.method} ${url}`);
      return { status: 200, body: [Buffer.from(JSON.stringify({ ok: true }), 'utf8')] };
    },
    peerHeadersFor: () => ({}),
    selfInstanceId: () => 'self',
    setTimeoutFn: () => 1,
    clearTimeoutFn: () => {},
  });
  await lanInterest.sendInterest('box', body);
  assert.deepEqual(lanCalls, [`POST ${LAN_URL}${runtimeModule.INTEREST_PATH}`], 'a LAN row is dialled exactly as registered');
});

/* ------------------------------------------------------------------------------------------------
 * 4. The directory's ONE bounded JSON round trip.
 * ---------------------------------------------------------------------------------------------- */

test('the directory round trip dials a <name>.localhost base on loopback', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push(`${options.method} ${url}`);
    return jsonResponse({ ok: true });
  };
  const res = await directoryModule.requestJson({
    baseUrl: ROW_URL, pathname: directoryModule.DIRECTORY_PATH, fetchImpl,
  });
  assert.equal(res.ok, true, 'the directory answers');
  assert.equal(calls[0], `GET ${LOOPBACK}${directoryModule.DIRECTORY_PATH}`);

  const lanCalls = [];
  await directoryModule.requestJson({
    baseUrl: LAN_URL,
    pathname: directoryModule.DIRECTORY_PATH,
    fetchImpl: async (url, options) => {
      lanCalls.push(`${options.method} ${url}`);
      return jsonResponse({ ok: true });
    },
  });
  assert.deepEqual(lanCalls, [`GET ${LAN_URL}${directoryModule.DIRECTORY_PATH}`], 'a LAN base is dialled exactly as registered');
});

/* ------------------------------------------------------------------------------------------------
 * 5. The hub's own box forward (`forwardMachineHttp`).
 * ---------------------------------------------------------------------------------------------- */

test('the proxy box forward dials a <name>.localhost machine row on loopback', async () => {
  const calls = [];
  const deps = {
    env: {},
    buildPeerControlHeaders: () => ({ Authorization: 'Bearer test' }),
    fetchImpl: async (url, options) => {
      calls.push(`${options.method} ${url}`);
      return { status: 200, headers: { get: () => 'application/json' }, text: async () => '{"ok":true}' };
    },
  };
  const res = await proxyModule.forwardMachineHttp({
    machine: { instanceId: 'box', url: ROW_URL, displayName: 'box' },
    pathname: '/api/machines',
    method: 'GET',
    deps,
  });
  assert.equal(res.ok, true, `the forward answers (got ${JSON.stringify(res)})`);
  assert.equal(calls[0], `GET ${LOOPBACK}/api/machines`);

  const lanCalls = [];
  await proxyModule.forwardMachineHttp({
    machine: { instanceId: 'box', url: LAN_URL, displayName: 'box' },
    pathname: '/api/machines',
    method: 'GET',
    deps: {
      ...deps,
      fetchImpl: async (url, options) => {
        lanCalls.push(`${options.method} ${url}`);
        return { status: 200, headers: { get: () => 'application/json' }, text: async () => '{"ok":true}' };
      },
    },
  });
  assert.deepEqual(lanCalls, [`GET ${LAN_URL}/api/machines`], 'a LAN row is dialled exactly as registered');
});

/* ------------------------------------------------------------------------------------------------
 * 6. The read-only half: every dial site in the ten modules carries the wrap.
 * ---------------------------------------------------------------------------------------------- */

test('(read-only half) all ten modules require the leaf and wrap their row dial', () => {
  const FILES = [
    'lib/population-data-transport.js',
    'lib/population-history-transport.js',
    'lib/population-runtime.js',
    'lib/population-directory.js',
    'lib/population-readthrough.js',
    'lib/memory-join.js',
    'lib/memory-sync.js',
    'lib/memory-sync-verify.js',
    'lib/remote-machine-proxy.js',
    'lib/hub-bridge-demand.js',
  ];
  for (const file of FILES) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    assert.match(source, /const \{ loopbackDialUrl \} = require\('\.\/loopback-dial'\);/, `${file} requires lib/loopback-dial.js`);
    assert.match(source, /[Ff]etch\w*\(loopbackDialUrl\(/, `${file} passes its row url through loopbackDialUrl()`);
  }
});

/* ------------------------------------------------------------------------------------------------
 * 7. The PURE rewrite once more, as its own table (folded from tests/loopback-dial.test.js).
 * A machine row for an SSH/tailnet forward is `http://<name>.localhost:<port>`, a name RFC 6761
 * reserves for loopback — but which Node on macOS does NOT resolve. The three dial choke points are proven against a live loopback server in
 * tests-integration/loopback-dial.test.js (a real `.listen()` is integration-tier).
 * ---------------------------------------------------------------------------------------------- */

const { loopbackDialUrl, LOCALHOST_ROW_HOST_RE } = require('../lib/loopback-dial');

// The whole table, one row per rule half.
const CASES = [
  // The forward row itself, with path/query/hash kept verbatim.
  {
    name: 'forward row with path, query and hash',
    url: 'http://box-a.localhost:3556/api/sync/manifest?x=1#frag',
    expected: 'http://127.0.0.1:3556/api/sync/manifest?x=1#frag',
  },
  { name: 'forward row, bare root', url: 'http://box-a.localhost:3556', expected: 'http://127.0.0.1:3556/' },
  { name: 'uppercase host', url: 'http://BOX_A.LocalHost:3556/api', expected: 'http://127.0.0.1:3556/api' },
  // Anything that is not a one-label http forward is returned EXACTLY as given.
  { name: 'no port', url: 'http://box-a.localhost/api', expected: 'http://box-a.localhost/api' },
  { name: 'https is not the forward transport', url: 'https://x.localhost:1/', expected: 'https://x.localhost:1/' },
  { name: 'userinfo is never normalized into the owner\'s loopback', url: 'http://u:p@x.localhost:1/', expected: 'http://u:p@x.localhost:1/' },
  { name: 'a bare localhost is not a forward row', url: 'http://localhost:3456/', expected: 'http://localhost:3456/' },
  { name: 'two labels do not match the single-label regex', url: 'http://a.b.localhost:1/', expected: 'http://a.b.localhost:1/' },
  { name: 'a LAN address', url: 'http://192.0.2.5:3456/', expected: 'http://192.0.2.5:3456/' },
  { name: 'a tailnet name', url: 'http://box-a.tail0000.ts.net:3556/', expected: 'http://box-a.tail0000.ts.net:3556/' },
  { name: 'garbage', url: 'not a url', expected: 'not a url' },
  { name: 'empty', url: '', expected: '' },
];

test('loopbackDialUrl rewrites exactly the http <name>.localhost:<port> forward rows', () => {
  for (const { name, url, expected } of CASES) {
    assert.equal(loopbackDialUrl(url), expected, name);
  }
  // The exported regex is the SAME one owner-machine-channel.js uses, so the two cannot drift apart
  // silently: one label, then `.localhost`.
  assert.equal(LOCALHOST_ROW_HOST_RE.source, '^[a-z0-9][a-z0-9-]*\\.localhost$');
  assert.equal(LOCALHOST_ROW_HOST_RE.test('box-a.localhost'), true);
  assert.equal(LOCALHOST_ROW_HOST_RE.test('a.b.localhost'), false);
  assert.equal(LOCALHOST_ROW_HOST_RE.test('localhost'), false);
  // Pure: no IO, no DNS — calling it twice is the same answer, and it never throws.
  assert.equal(loopbackDialUrl(undefined), undefined);
  assert.equal(loopbackDialUrl('http://'), 'http://');
});
