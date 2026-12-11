'use strict';
const S = require('../state');
const os = require('os');
const crypto = require('crypto');
// The ONE module that records a pool-managed forward (`ctm-pool route add`) and
// classifies the two facts — `forwardUnused` and `lanListenerUnreachable`. A pure
// library (its own file read only), so requiring it here adds no boot ordering.
const poolRoutes = require('../../../pool-routes');
// The pairing attempt registry — ONE
// instance per process, created here where the machines cluster's deps are assembled, injected into
// the pair handler and read by the GET route. Pure and in-memory (no boot ordering).
const { createPairAttempts } = require('../../../machine-pair-attempts');
const PAIR_PUSH_TIMEOUT_MS = 10_000;
// Low-connectivity: every box dial this cluster makes follows the target row's
// measured RTO (5 RTO, ceiling 30 s). `PAIR_PUSH_TIMEOUT_MS` above stays the floor, so a LAN or
// flag-off dial is byte-identical to today.
const PAIR_PUSH_BUDGET = Object.freeze({ rtts: 5, ceilingMs: 30_000 });
const lqWiring = require('../../../link-quality-wiring');
// This process's LAST re-learn
// verdict per row, read from the module's own in-memory record — never a DB column. Pure and
// in-memory (no boot ordering).
const { relearnRecordFor } = require('../../../machine-relay-relearn');
const { rowForOrigin } = require('../../../peer-transport');
// The ONE accessor for a row's
// pinned member key. The Machines list publishes only its DIGEST (see `memberKeyFingerprintFor`),
// never the key itself — the key is a secret of the signed lane.
const { peerKeyOf } = require('../../../member-peer-probe');
const MAX_TRAFFIC_PEERS = 64;
const TRAFFIC_BASIS = 'application-bytes-submitted-and-read';



function configure({
  db,
  registry,
  pool,
  readJsonRequestBody,
  sendJsonResponse,
  ready = null,
  fetchImpl = null,
  // The hub's own data dir (import backups + the exclusion file) and the hub user's home (the
  // installed skill root). Both injected, so a route test never reads the real hub home/data dir.
  dataDir = null,
  hubHomeDir = null,
  hubEnv = null,
  now = null,
  // The availability handler's three seams. All optional — production reads the
  // loopback Memda client, the coding-agent-auth probe and the real clock.
  memdaClient = null,
  probe = null,
  probeLoginState = null,
  delegateDefaults = null,
  // The self-hub read's three CACHED facades and the runtime observation controller.
  // All optional — production reads the process singletons, a route test injects doubles.
  hubRole = null,
  hubRoleLifecycle = null,
  populationConfiguration = null,
  populationData = null,
  bulkBudget = null,
  // The population runtime whose per-target
  // attempt log annotates each row's `coordinatorSync`. Optional — production reads the module
  // singleton the boot ladder starts, a route test injects a double.
  populationRuntime = null,
  // This process's memory/history sync verdicts per member (lib/memory-sync.js). Optional —
  // production reads the module singleton, a route test injects a double.
  memorySync = null,
  // The bounded process peer-traffic counter (lib/peer-wire-traffic.js — the SAME
  // singleton the real transport boundaries note into). Optional; production reads the singleton.
  trafficAccounting = null,
  // Where the pairing attempt timing line is written. Optional — production uses
  // `console` (the same sink lib/api's info lines use); a route test injects a capturing double.
  logger = null,
  // The proof dialer/verifier seams for the owner `lan-repin` route. Optional —
  // production binds the verifier at the composition root (lib/hub-bridge-peer.js onto the registry
  // state bag) and dials through the real lib/peer-transport import; a route test injects
  // `{fetchLanKeyProof, verifyLanKeyProof, isLanHost}` so it can drive a loopback LAN listener.
  lanProof = null,
} = {}) {
  // ONE registry per configured process. It is created here (not lazily per call) so the
  // pair handler and the GET route below observe the SAME attempts, and it takes this cluster's own
  // clock, so a route test that injects `now` also drives the elapsed/remaining arithmetic.
  const machinePairAttempts = createPairAttempts({ now: _now });
  S._deps = {
    db, registry, pool, readJsonRequestBody, sendJsonResponse, ready, fetchImpl, dataDir, hubHomeDir, hubEnv, now,
    memdaClient, probe, probeLoginState, delegateDefaults,
    hubRole, hubRoleLifecycle, populationConfiguration, populationData, bulkBudget, trafficAccounting,
    memorySync,
    populationRuntime,
    lanProof,
  };
  // The extracted pairing module and the directory group are bound LAZILY from this same
  // entrypoint (and from lib/api/machine-pool.js's), so no server/init file changes are needed.
  S.machineDirectoryPairing.configure({
    db,
    registry,
    pool,
    readJsonRequestBody,
    sendJsonResponse,
    ready,
    fetchImpl,
    now,
    instanceId: _instanceId,
    rosterMembers: () => require('../../machine-pool').rosterMembers(),
    // This machine's OWN roster entry — the same `{instanceId, urls, displayName?}` lib/api/
    // machine-pool.js appends to its roster. It is NOT a lookup of a `machines` row for self, because
    // that table holds peers only and has no self row.
    selfMember: _selfMember,
    peerHeadersFor: _peerHeadersFor,
    // The one registry and the timing line's sink. The `console.log` style is the
    // same one lib/api's info lines use (lib/api/fleet.js, lib/api/machine-pairing.js).
    attempts: machinePairAttempts,
    logger: logger || console,
    // The hub's credential engine, read LAZILY from the routes module
    // server/init/09.js configures (`lib/api/pool-credentials.js`'s `credentials()`). An arrow, like
    // `rosterMembers` above, so the read happens at removal time: the machines cluster is configured
    // before the credential engine exists, and it must not force it into this require graph.
    credentials: () => require('../../pool-credentials').credentials(),
  });
  S.populationDirectoryApi.configure({
    pool,
    db: db || null,
    registry: registry || null,
    peerHeaders: _peerHeadersFor,
    selfMember: _selfMember,
  });
}

/**
 * This machine's OWN roster entry — `{instanceId, urls}` and, when machine-self has one, its
 * `displayName` (the SAME reader lib/api/machine-pool.js's roster uses, never a second copy). The
 * pair/join flow hands this to the receiving hub as the joining machine's row, so without the name
 * the receiver could only label it by its dial URL. The key is omitted, never carried empty.
 */
function _selfMember() {
  const pool = require('../../machine-pool');
  const displayName = pool._selfDisplayName();
  return { instanceId: _instanceId(), urls: pool.selfUrls(), ...(displayName ? { displayName } : {}) };
}

/** The hub data dir (the exclusion store + import backups live under it). */
function _dataDir() {
  if (S._deps && S._deps.dataDir) return S._deps.dataDir;
  return require('../../../data-dir').getDataDir();
}

/** The hub user's home and env — the two inputs the installed skill root is resolved from. */
function _hubHomeDir() {
  return (S._deps && S._deps.hubHomeDir) || os.homedir();
}

function _hubEnv() {
  return (S._deps && S._deps.hubEnv) || process.env;
}

/** An injected clock, so a test controls the retire/backup directory stamps. */
function _now() {
  return typeof (S._deps && S._deps.now) === 'function' ? Number(S._deps.now()) || 0 : Date.now();
}

/**
 * The boot read's promise (server.js `_machinePoolReady`) — pair/remove MUTATE the pool. Accepts
 * either the promise itself or a thunk returning it: server.js configures this cluster (and its
 * `machines` route group) BEFORE the pool block is evaluated, so the value can only be read lazily.
 */
function ready() {
  const source = S._deps && S._deps.ready;
  if (typeof source === 'function') return Promise.resolve(source());
  return source || Promise.resolve();
}

function _send(res, status, payload) {
  if (S._deps && typeof S._deps.sendJsonResponse === 'function') return S._deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** This machine's own minted id — '' rather than a throw before boot has primed identity. */
function _instanceId() {
  try {
    const identity = require('../../../instance-identity-access').getInstanceIdentity({ required: false });
    return (identity && identity.instanceId) || '';
  } catch {
    return ''; // expected: instance identity is not ready yet (early boot / pre-initDb)
  }
}

/** The pool store — the singleton by default, or whatever the injected thunk returns (see ready()). */
function _pool() {
  const source = S._deps && S._deps.pool;
  if (typeof source === 'function') return source();
  return source || require('../../../machine-pool').getMachinePool();
}

/**
 * The credential this member dials ONE target with (pool for a pool member, env
 * otherwise). Used for OPERATING calls — the roster delta and rotate, and the directory
 * announcement — where the target is a machine this pool already holds. The identity PROBE and the
 * JOIN hand-off deliberately do NOT use it: neither carries an Authorization header (see
 * lib/api/machine-directory-pairing.js), because the box being paired has not issued this member
 * anything to authenticate with.
 */
function _peerHeadersFor(instanceId) {
  try {
    return require('../../../remote-machine-create').buildPeerControlHeaders(process.env, { instanceId }) || {};
  } catch {
    return {}; // expected: no credential configured — the call goes out anonymous and is refused
  }
}

/** The machine row that owns a dial url's ORIGIN (lib/peer-transport.js `rowForOrigin`). */
function _machineIdForUrl(url) {
  try {
    const rows = require('../../../peer-row-fetch').listMachineRows();
    const row = rowForOrigin(rows, url);
    return row && row.instanceId ? String(row.instanceId) : '';
  } catch {
    return ''; // expected: an unreadable registry measures nothing — the floor is the answer
  }
}

/**
 * One JSON round trip with a deadline. `AbortSignal.timeout(ms)` is the codebase's sanctioned
 * non-timer deadline (lib/api/setup.js:168,190,209; lib/api/painted-rows.js:28; lib/oauth-proxy-
 * supervisor.js) — this file therefore adds NO `setTimeout` site for the stabilization lint to own.
 *
 * Without a caller `timeoutMs`, the budget is resolved from the dial url's own machine
 * row (its measured RTO stretches the deadline; `PAIR_PUSH_TIMEOUT_MS` is the floor).
 */
function _fetchJson(url, { method = 'GET', headers = {}, body = null, timeoutMs = null } = {}) {
  // The box dial (_callBox) walks a row's advertised urls, so the fallback is the
  // row-pinned fetch (a self-signed LAN https row). An injected fetch still wins.
  const fetchFn = (S._deps && S._deps.fetchImpl) || require('../../../peer-row-fetch').peerRowFetch;
  if (typeof fetchFn !== 'function') return Promise.resolve({ ok: false, status: 0, body: null });
  const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Number(timeoutMs)
    : lqWiring.linkBudgetMs(_machineIdForUrl(url), PAIR_PUSH_TIMEOUT_MS, PAIR_PUSH_BUDGET);
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(budgetMs)
    : undefined;
  return fetchFn(url, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body === null ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === null ? undefined : JSON.stringify(body),
    signal,
  }).then(async (res) => {
    let parsed = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null; // expected: a non-JSON body is reported by status alone, never as a transport fault
    }
    return { ok: !!res.ok, status: Number(res.status) || 0, body: parsed };
  }).catch(() => ({ ok: false, status: 0, body: null }));
}

/**
 * A provider origin is a BARE public HTTPS origin — scheme, host and optional port, nothing else.
 * Anything with credentials, a path, a query, a fragment or another scheme is not an origin this hub
 * will hand to a browser, so it reads `null` rather than being copied through as opaque text.
 */
function _accessOrigin(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > 500) return null;
  if (raw.includes('@') || raw.includes('?') || raw.includes('#')) return null;
  const match = /^https:\/\/([A-Za-z0-9.-]+)(?::(\d{1,5}))?\/?$/.exec(raw);
  if (!match) return null;
  return `https://${match[1].toLowerCase()}${match[2] === undefined ? '' : `:${match[2]}`}`;
}

/**
 * The producer's revision is a NON-NEGATIVE, SAFE integer — and a number, never a string that
 * merely looks like one. This mirrors the host's authoritative contract (the producer hands over a
 * number), so a coerced `'2'` reads `null` here rather than inventing a revision the producer never
 * wrote; an unsafe integer is not a revision either.
 */
function _accessRevision(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** The same number-only rule for the declared schema version. */
function _accessSchema(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** A non-negative epoch stamp, or null (0 and absent are the same fact: nothing was recorded). */
function _accessStamp(value) {
  const stamp = Number(value);
  return Number.isFinite(stamp) && stamp > 0 ? stamp : null;
}

/** A dial URL with credentials, a query or a fragment REMOVED, never copied through. */
function _probeUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > 1000) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.pathname === '/' ? `${url.protocol}//${url.host}` : `${url.protocol}//${url.host}${url.pathname}`;
  } catch (error) {
    return ''; // expected: an unparsable dial URL is nothing a browser can be pointed at
  }
}

/**
 * The peer's Internet-access block, PROJECTED field by field. The registry
 * already normalizes it (lib/machine-access-status.js `viewFields` → `{access:{checkedAt,stale,
 * unknown,methods}, lastProbePath}`), so this is not a second validator — it is a bounded whitelist so
 * that a future producer field cannot ride out to a browser by accident (`do not spread the producer`).
 * `null` stays `null`: "never read" is a fact, not an empty object.
 */
function _accessBlockFor(access) {
  if (!access || typeof access !== 'object') return null;
  const methods = Array.isArray(access.methods) ? access.methods.slice(0, 8).map((method) => {
    if (!method || typeof method !== 'object') return null;
    const token = (value) => (typeof value === 'string' ? value.slice(0, 80) : '');
    const bool = (value) => (typeof value === 'boolean' ? value : null);
    return {
      pluginId: token(method.pluginId),
      availability: token(method.availability) || 'unknown',
      enabled: bool(method.enabled),
      enrolled: bool(method.enrolled),
      connector: token(method.connector) || 'unknown',
      reason: method.reason ? token(method.reason) : null,
      service: token(method.service) || 'unknown',
      origin: _accessOrigin(method.origin),
      providerOrigin: _accessOrigin(method.providerOrigin),
      checkedAt: _accessStamp(method.checkedAt),
      certificateNotAfter: _accessStamp(method.certificateNotAfter),
      quota: method.quota && typeof method.quota === 'object'
        ? {
          usedBytes: Number.isFinite(Number(method.quota.usedBytes)) ? Number(method.quota.usedBytes) : null,
          limitBytes: Number.isFinite(Number(method.quota.limitBytes)) ? Number(method.quota.limitBytes) : null,
          resetAt: _accessStamp(method.quota.resetAt),
          checkedAt: _accessStamp(method.quota.checkedAt),
          stale: bool(method.quota.stale),
        }
        : null,
    };
  }).filter(Boolean) : [];
  return {
    // The distributed-schema identity: the three fields a reader needs to tell one producer's answer
    // from another's. Dropping them would make every peer read look like the same (anonymous) snapshot.
    schema: _accessSchema(access.schema),
    instanceId: typeof access.instanceId === 'string' ? access.instanceId.slice(0, 160) : '',
    revision: _accessRevision(access.revision),
    checkedAt: _accessStamp(access.checkedAt),
    stale: access.stale === true,
    unknown: access.unknown === true,
    methods,
  };
}

/**
 * The row's own last-probe classification: `{kind,url,checkedAt,lanSince}` or null. Bounded, never
 * re-derived. `lanSince` is the epoch ms since when the row's own private-LAN
 * https address has been the answering one, and null when the answering address is not one (a restart
 * also reads null — the clock is module state, never persisted).
 */
function _probePathFor(path) {
  if (!path || typeof path !== 'object') return null;
  const kind = String(path.kind || '').slice(0, 40);
  if (!kind) return null;
  return {
    kind,
    url: _probeUrl(path.url),
    checkedAt: _accessStamp(path.checkedAt),
    lanSince: _accessStamp(path.lanSince),
  };
}


/**
 * This process's memory/history sync verdict for ONE member — `{ state }`, or null when this
 * process holds none. A peer whose build family differs from this box's storage brand refuses every
 * memory / conversation / population-history exchange, so its row reads `state: 'brand_mismatch'`
 * while its memory and history never move; every other state is the module's own failure verdict.
 * ONE verdict carries a second key: the replication alarm (`lib/replication-outcomes.js`, read
 * through lib/memory-sync.js) answers `{ state: 'stalled', since }` for a peer whose sync direction
 * has failed for a day, so the row can say for how long. Every other verdict stays exactly `{ state }`.
 *
 * A PURE read of lib/memory-sync.js's module state through its `memorySyncMemberState` accessor, in
 * the same shape as `machineFleetLine`'s row read: no DB, no network, no timer, no per-card I/O, and
 * nothing written back — the sync round's retry timing and stored state are untouched. The module is
 * reached through the injected seam exactly like the neighbouring facades (an unreadable one claims
 * nothing about a peer rather than failing the list).
 */
function _memorySyncFor(instanceId) {
  try {
    const injected = S._deps && S._deps.memorySync;
    const module = injected && typeof injected === 'object' ? injected : require('../../../memory-sync');
    const read = module && typeof module.memorySyncMemberState === 'function' ? module.memorySyncMemberState : null;
    if (!read) return null;
    const verdict = read.call(module, instanceId);
    const state = verdict && typeof verdict.state === 'string' ? verdict.state.slice(0, 40) : '';
    if (!state) return null;
    // The replication alarm's verdict carries WHEN the stall is measured
    // from, so the row can say "sync stalled 26 h" instead of only "sync stalled". It is an optional
    // EXTRA key, present only when the verdict names one: every pre-existing verdict (brand_mismatch,
    // excluded_window, the module's own failure states) keeps exactly `{ state }`, keys and order.
    const since = verdict && typeof verdict.since === 'string' ? verdict.since.trim().slice(0, 40) : '';
    return since ? { state, since } : { state };
  } catch {
    return null; // expected: an unreadable memory-sync module claims nothing about a peer
  }
}

/** The role cache: the injected double in a test, else the process singleton. */
function _hubRoleFacade() {
  const injected = S._deps && S._deps.hubRole;
  if (injected && typeof injected === 'object') return injected;
  try { return require('../../../hub-role'); } catch { return null; }
}

/**
 * The population-configuration cache: the injected double in a test, else the process singleton.
 * Guarded because a caller may inject a partial double — a facade that cannot answer reads as
 * "nothing known", never as a thrown list.
 */
function _populationConfigurationFacade() {
  const injected = S._deps && S._deps.populationConfiguration;
  if (injected && typeof injected === 'object') return injected;
  try { return require('../../../population-configuration'); } catch { return null; }
}

/** The lifecycle controller's last observation, or null (no controller / unreadable). */
function _hubObservedForSelf() {
  try {
    const injected = S._deps && S._deps.hubRoleLifecycle;
    const lifecycle = injected && typeof injected === 'object' ? injected : require('../../../hub-role-lifecycle');
    const snapshot = lifecycle && typeof lifecycle.snapshot === 'function' ? lifecycle.snapshot() : null;
    const observed = snapshot && snapshot.observed;
    return observed && typeof observed === 'object' ? observed : null;
  } catch {
    return null; // expected: no lifecycle yet (early boot) — the row then shows no observation
  }
}

/** The bulk scheduler's own bounded snapshot, or null (never a fabricated zero queue). */
function _bulkBudgetSnapshot() {
  try {
    const injected = S._deps && S._deps.bulkBudget;
    const bulk = injected && typeof injected === 'object' ? injected : require('../../../population-bulk-budget');
    const snapshot = bulk && typeof bulk.snapshot === 'function' ? bulk.snapshot() : null;
    return snapshot && typeof snapshot === 'object' ? snapshot : null;
  } catch {
    return null; // expected: an unreadable scheduler claims nothing rather than reporting an empty queue
  }
}

/**
 * The process peer-wire counter's own bounded snapshot, or null.
 *
 * The SAME singleton every real transport boundary notes into (lib/peer-wire-traffic.js ->
 * lib/peer-traffic-accounting.js). It is a plain in-memory read: no RPC, no SQL, no network, no
 * filesystem and no per-machine work. An unreadable counter is null, so the block says "unknown"
 * instead of a reassuring empty total.
 */
function _peerWireTrafficSnapshot() {
  try {
    const injected = S._deps && S._deps.trafficAccounting;
    const counter = injected && typeof injected === 'object' ? injected : require('../../../peer-wire-traffic');
    const snapshot = counter && typeof counter.snapshot === 'function' ? counter.snapshot() : null;
    return snapshot && typeof snapshot === 'object' ? snapshot : null;
  } catch {
    return null; // expected: an unreadable counter claims nothing rather than reporting an empty one
  }
}

/**
 * The self hub's traffic block: the bounded counter, copied field by field.
 *
 * `applicationBytes` is the sum over the counter's peers PLUS its overflow row, so it is conserved
 * even when the counter evicted a peer. `measuredDomains` names only the domains the counter actually
 * holds (the overflow row keeps no per-domain detail), which is why `coverage` is `partial` and never
 * a claim of complete network coverage. `appBytes` stays the bulk scheduler's OUTSTANDING
 * reservations — a different fact from lifetime submitted bytes.
 */
function _trafficBlock(counter, bulk) {
  const measuredDomains = new Set();
  const peers = [];
  let applicationBytes = 0;
  if (counter) {
    const rows = Array.isArray(counter.peers) ? counter.peers : [];
    for (const peer of rows) {
      const jsonBytes = Math.max(0, Number(peer && peer.jsonBytes) || 0);
      applicationBytes += jsonBytes;
      const byDomain = peer && peer.byDomain && typeof peer.byDomain === 'object' ? peer.byDomain : {};
      for (const domain of Object.keys(byDomain)) measuredDomains.add(domain);
      peers.push({
        peerId: String((peer && peer.peerId) || '').slice(0, 200),
        jsonBytes,
        frames: Math.max(0, Number(peer && peer.frames) || 0),
      });
    }
    applicationBytes += Math.max(0, Number(counter.overflow && counter.overflow.jsonBytes) || 0);
  }
  const overflow = counter && counter.overflow && typeof counter.overflow === 'object' ? counter.overflow : null;
  return {
    scope: 'this-process',
    // `partial` states the SHAPE of the measurement; `coverage` states whether it happened at all.
    coverage: counter ? 'partial' : 'unknown',
    partial: true,
    basis: TRAFFIC_BASIS,
    // THIS read is stamped by the counter's own observation clock, not the role cache's — the block is
    // a measurement, never a proof of the hub role.
    observedAt: counter ? Number(counter.observedAt) || 0 : null,
    applicationBytes: counter ? applicationBytes : null,
    peerCount: counter ? peers.length : null,
    maxPeers: MAX_TRAFFIC_PEERS,
    peers,
    overflow: counter
      ? {
        peers: Math.max(0, Number(overflow && overflow.peers) || 0),
        jsonBytes: Math.max(0, Number(overflow && overflow.jsonBytes) || 0),
      }
      : null,
    measuredDomains: [...measuredDomains].sort(),
    transportBytes: null, // never measured here: an unmeasured number is null, not 0
    wireBytes: null,
    appBytes: bulk ? { active: bulk.active.bytes, queued: bulk.queued.bytes } : null,
  };
}

/**
 * The data producer's readiness snapshot, or null. Handed over VERBATIM like the manifest seam does:
 * the pure normalizer binds it to `lastResult.observedAt` (the last REAL tick) rather than the
 * getter's wall clock. The producer's `snapshot()` is pure cached state — no DB, no network.
 */
function _populationDataSnapshot() {
  try {
    const injected = S._deps && S._deps.populationData;
    const producer = injected && typeof injected === 'object' ? injected : require('../../../population-data');
    const snapshot = producer && typeof producer.snapshot === 'function' ? producer.snapshot() : null;
    return snapshot && typeof snapshot === 'object' ? snapshot : null;
  } catch {
    return null; // expected: an unreadable producer claims nothing
  }
}

/** The two coordinator responsibilities as copied, validated rows (or null when unreadable). */
function _responsibilitiesForSelf() {
  try {
    const facade = _hubRoleFacade();
    if (typeof facade.currentMachineResponsibilities !== 'function') return null;
    const rows = facade.currentMachineResponsibilities() || {};
    const out = {};
    for (const name of S.SELF_HUB_RESPONSIBILITIES) {
      const row = rows[name];
      out[name] = row && typeof row === 'object'
        ? {
          name: String(row.name || name).slice(0, 64),
          assigneeInstanceId: String(row.assigneeInstanceId || '').slice(0, 160),
          revision: Number(row.revision) || 0,
          updatedAt: Number(row.updatedAt) || 0,
        }
        : null;
    }
    return out;
  } catch {
    return null; // expected: an unreadable responsibility cache is NOT "no assignment"
  }
}

/**
 * The phone-origin follow's LAST raw verdict. The follow instance is published
 * by its own module (lib/phone-origin-follow.js#setActiveFollow, called from
 * lib/api/phone-auth.js#bootPhoneAuth), so this read pulls neither the db nor the owner-channel
 * surface into the Machines request path. `null` covers both "no follow wired yet" and "never
 * ticked": the client renders nothing, never a guessed state.
 */
function _phoneOriginStatus() {
  try {
    return require('../../../phone-origin-follow').activePhoneOriginStatus();
  } catch {
    return null; // expected: the follow module is unavailable — the Machines page must not fail
  }
}

/**
 * `selfHub.phoneOrigin` as the COMPACT FLEET FACT —
 * `{state, slug, hostname, epoch, reason|null, checkedAt, machineId}` (lib/phone-origin-follow.js
 * `phoneOriginFact`). This machine's own card is rendered from it, and the SAME shape is what a
 * coordinator publishes in its manifest `hub` block so every OTHER hub can render its card. One
 * builder, so the local card and a remote hub's card can never drift. `null` when no follow has
 * ticked — never a guessed state.
 */
function _phoneOriginFact() {
  try {
    const mod = require('../../../phone-origin-follow');
    return mod.phoneOriginFact(mod.activePhoneOriginStatus(), _now(), _instanceId());
  } catch {
    return null; // expected: an unreadable follow module claims nothing, never a failed list
  }
}

/**
 * `selfHub.phoneOriginReadiness` — THIS machine's phone-URL READINESS
 * (`{ready, reason, checkedAt}`: relay client enrolled, tunnel connected), built by the readiness
 * module from ALREADY-CACHED singletons (the follow feature flag and the relay policy the follow last
 * read). The standby's own card renders "Can take over the phone URL" from it, the SAME shape travels
 * in this box's manifest `hub` block so every other hub can render it, and the switch preflight reads
 * it off a TARGET before the fence. `null` when the module is unreadable — never a guessed verdict.
 */
function _phoneUrlReadiness() {
  try {
    return require('../../../phone-url-readiness').localPhoneUrlReadiness(_now());
  } catch {
    return null; // expected: an unreadable readiness module claims nothing, never a failed list
  }
}

/**
 * The self hub block: the SAME pure normalization the manifest publishes (`normalizeHubRoleBlock`), so
 * the desktop/phone row and the manifest can never disagree about the desired role, the revision or
 * the observed readiness. On top of it, the EFFECTIVE history mode: a configured fleet
 * defaults to `on-demand`, so a persisted legacy `existing` is reported as its effective value (the
 * local data that already exists is preserved, never deleted or re-labelled as fresh).
 */
function _selfHubBlock(populationConfigured) {
  const facade = _hubRoleFacade();
  const role = facade && typeof facade.currentHubRole === 'function' ? facade.currentHubRole() : null;
  const observed = _hubObservedForSelf();
  const data = _populationDataSnapshot();
  const source = { ...role };
  if (observed) source.observed = observed;
  if (data) source.data = data;
  const block = require('../../../instance-manifest').normalizeHubRoleBlock(source);
  block.effectiveHistoryMode = populationConfigured && block.historyMode === 'existing' ? 'on-demand' : block.historyMode;
  return block;
}

/** The population configuration + THIS box's own pool label, bounded, never a grant. */
function _populationForSelf() {
  const facade = _populationConfigurationFacade();
  let view = null;
  try {
    view = facade && typeof facade.currentPopulationConfiguration === 'function'
      ? facade.currentPopulationConfiguration()
      : null;
  } catch {
    view = null; // expected: an unreadable configuration is unknown, never a default assignment
  }
  let poolId = '';
  try {
    poolId = facade && typeof facade.activePoolId === 'function' ? String(facade.activePoolId() || '') : '';
  } catch {
    poolId = ''; // expected: no pool file yet — this box holds no pool
  }
  const assignment = view && view.assignment && typeof view.assignment === 'object' ? view.assignment : null;
  return {
    configured: !!(view && view.configured === true),
    revision: Number(view && view.revision) || 0,
    poolId,
    assignment: assignment ? {
      poolId: String(assignment.poolId || '').slice(0, 160),
      authorityId: String(assignment.authorityId || '').slice(0, 160),
      revision: Number(assignment.revision) || 0,
      coordinatorIds: (Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [])
        .map((id) => String(id).slice(0, 160)).filter(Boolean).slice(0, 2),
    } : null,
  };
}

/**
 * This process's population-runtime attempt
 * log, keyed by TARGET, so each machine row can carry the `coordinatorSync` verdict its card needs — the
 * registry probe dials through the pinned fetch and reports the box reachable while the coordinator's
 * own interest lane to it keeps failing, and until now no surface said so.
 *
 * It is the runtime's OWN snapshot: a box that runs no rounds has an empty log, so no row is annotated
 * (that is what "only on the box that runs the population runtime" means — there is no second flag). The
 * runtime the boot ladder starts is read through the `S._deps` seam, so a route test injects a double;
 * production reads the module singleton. Every field is bounded and any fault is "no data" — never a
 * failed /api/machines list.
 */
function _coordinatorSyncByTarget() {
  const out = new Map();
  try {
    const runtime = (S._deps && S._deps.populationRuntime) || require('../../../population-runtime');
    if (!runtime || typeof runtime.snapshot !== 'function') return out;
    const snapshot = runtime.snapshot();
    const attempts = snapshot && Array.isArray(snapshot.lastAttempts) ? snapshot.lastAttempts : [];
    for (const attempt of attempts) {
      if (!attempt || typeof attempt !== 'object') continue;
      const targetId = String(attempt.targetId || '').slice(0, 160);
      if (!targetId) continue;
      out.set(targetId, {
        ok: attempt.ok === true,
        code: String(attempt.code || '').slice(0, 64),
        consecutiveFailures: Math.max(0, Math.floor(Number(attempt.consecutiveFailures) || 0)),
        at: Math.max(0, Math.floor(Number(attempt.at) || 0)),
      });
    }
  } catch {
    return out; // expected: no population runtime reachable here — the rows carry no coordinatorSync
  }
  return out;
}

/**
 * The current coordinator switch, or null — `selfHub.switch`, the SAME view
 * `GET /api/coordinator-switch` serves (one store read, no network). It never makes a Machines LIST
 * fail: an unreadable/unwired switch is reported as "no switch".
 */
async function _currentSwitch() {
  try {
    return await require('../../coordinator-switch').currentSwitchView();
  } catch (error) {
    console.error('[machines] current switch read failed:', (error && error.message) || String(error));
    return null;
  }
}

/**
 * The away-hub fact the
 * Machines page fleet bar renders — `null` unless THIS box's pool uplink is armed AND the coordinator
 * holds a link over it (`selfHub.uplink`). The projection itself lives in lib/pool-uplink-boot.js,
 * beside the boot wiring that owns this machine's uplink readers; the two reads it needs are already
 * here: `_deps.registry` is the boot machine registry (the coordinator's row) and `_deps.db` its db
 * module, while lib/pool-uplink is the process singleton the boot ladder armed. Everything is read
 * lazily, once per list, and any fault is "no uplink fact" — never a failed /api/machines.
 */
function _selfUplinkSummary() {
  try {
    const deps = S._deps || {};
    return require('../../../pool-uplink-boot').uplinkSummary({
      S: { poolUplink: require('../../../pool-uplink'), machineRegistry: deps.registry || null, dbModule: deps.db || null },
    });
  } catch {
    return null; // expected: an unreadable uplink module or projection is "no uplink fact"
  }
}

/**
 * THIS computer's own uplink, in the shape the Machines page needs to say when
 * the machine that is cut off is the one the owner is LOOKING AT — `{armed, connected, downSince,
 * coordinatorId, coordinatorName, lastCause}`, or null while the uplink is not armed.
 *
 * Why it is not `uplink` above: `uplink` answers "is this Mac away from its machines?" and is
 * null unless the coordinator HOLDS a link. This one is deliberately non-null while the dial loop is
 * armed but NOT connected — that is the incident's own state (an off-LAN member whose outbound uplink
 * has been down for hours), and it is exactly the state the client needs a `downSince` for.
 *
 * The three fields map onto lib/pool-uplink.js's own `status()`:
 *   * `connected`  — the link the coordinator holds (`uplinkSummary().linked`), or a live dialer
 *                    row; either one means this computer can reach out right now.
 *   * `downSince`  — `status().since`: while nothing is connected it is set once per `_startDial`, i.e.
 *                    when this dial loop began trying. The client's own 10-minute floor is what keeps a
 *                    single failed dial from being announced as an outage.
 *   * `lastCause`  — the uplink's own `lastError` (or the live row's), '' when it has never failed.
 *                    Absent until the boot worker lands its own reader ⇒ '' (never "undefined").
 * Read lazily once per list; any fault is "no uplink fact", never a failed /api/machines.
 */
function _selfUplinkSelf(summary) {
  const up = summary === undefined ? _selfUplinkSummary() : summary; // null unless armed
  if (!up) return null;
  let status = null;
  try {
    const handle = require('../../../pool-uplink-boot').currentPoolUplink();
    status = handle && typeof handle.status === 'function' ? handle.status() : null;
  } catch {
    status = null; // expected: a process without the booted uplink module — the summary's own word stands
  }
  const dialer = status && Array.isArray(status.dialer) ? status.dialer : [];
  const live = dialer.find((row) => row && row.state === 'connected') || null;
  return {
    armed: true,
    connected: up.linked === true || !!live,
    // 0 while connected: the dial loop's `since` is the moment it STARTED trying, so publishing it
    // beside `connected: true` would read as "down since <when it came up>".
    downSince: up.linked === true || live ? 0 : Number((status && status.since) || 0),
    coordinatorId: String(up.coordinatorId || ''),
    coordinatorName: String(up.coordinatorName || ''),
    lastCause: String((status && status.lastError) || ''),
    // the relay EDGE's own verdict, present ONLY while it is refusing new connections. The Machines
    // page's self row reads it to say WHY (the relay is refusing), not only that this computer is cut
    // off. Absent = accepting / unknown, exactly like `uplinkSummary`'s own optional `via`.
    ...(status && status.relayEdge ? { relayEdge: status.relayEdge } : {}),
  };
}

/**
 * The self hub block for GET /api/machines.
 *
 * `traffic` is the bounded process peer-wire counter (what THIS process actually SUBMITTED to, and
 * READ from, real peer transports) — `coverage` is therefore `partial`, and every domain this
 * process does not measure stays `null`/absent rather than a reassuring zero ("Unknown values
 * say Unknown; no inferred 0 B"). `traffic.appBytes` keeps its own meaning: the bulk
 * replica/offline scheduler's OUTSTANDING reservations, not lifetime bytes.
 *
 * `switchView` is handed IN rather than read here: the store read behind it is async, and
 * the caller (handleMachinesList) is the one async frame — so this stays the pure, allocation-only
 * snapshot it has always been.
 */
function _selfHub(switchView) {
  const population = _populationForSelf();
  // the uplink projection is read ONCE per list — both keys below are projections of it,
  // and its own coordinator-name read goes through the machine registry.
  const uplinkSummary = _selfUplinkSummary();
  const bulkSnapshot = _bulkBudgetSnapshot();
  const bulk = bulkSnapshot ? {
    maxBytes: Number(bulkSnapshot.maxBytes) || 0,
    maxQueued: Number(bulkSnapshot.maxQueued) || 0,
    active: {
      operations: Number(bulkSnapshot.active && bulkSnapshot.active.operations) || 0,
      bytes: Number(bulkSnapshot.active && bulkSnapshot.active.bytes) || 0,
      oversized: Number(bulkSnapshot.active && bulkSnapshot.active.oversized) || 0,
    },
    queued: {
      operations: Number(bulkSnapshot.queued && bulkSnapshot.queued.operations) || 0,
      bytes: Number(bulkSnapshot.queued && bulkSnapshot.queued.bytes) || 0,
    },
    // The presenter's `queueLength` is the scheduler's OWN queue depth when the scheduler is readable,
    // and null when it is not — never a fabricated 0. `diskBytes` is null: the encoded history journal
    // is not OS disk usage, and this read measures no filesystem at all.
    queueLength: Number(bulkSnapshot.queued && bulkSnapshot.queued.operations) || 0,
    diskBytes: null,
    counters: { ...(bulkSnapshot.counters || {}) },
  } : null;
  // The machine's OWN display name, so the promotion dialog can title itself
  // "Promote box-c to hub" instead of falling back to "This machine". Read lazily and defensively:
  // lib/machine-self.js is the process-wide cache server/init/13.js configures at boot, and an
  // unconfigured/errored read is '' — the client then falls back to "This machine".
  let displayName = '';
  try {
    displayName = String((require('../../../machine-self').current() || {}).displayName || '');
  } catch {
    /* expected: machine-self not configured yet (boot) — the client falls back to "This machine" */
  }
  return {
    instanceId: _instanceId(),
    displayName,
    hub: _selfHubBlock(population.configured),
    population,
    responsibilities: _responsibilitiesForSelf(),
    traffic: _trafficBlock(_peerWireTrafficSnapshot(), bulk),
    bulk,
    // The coordinator switch this box is running (or its last one, for 24 h),
    // or null — the same view GET /api/coordinator-switch serves. The Machines page renders the
    // progress line and Cancel switch from it instead of opening a second poll.
    // Coordinator switch: the key is present ONLY when CTM_COORDINATOR_SWITCH is on, so the client
    // can tell "feature off" (no key: today's UI) from "no switch running" (null).
    ...(require('../../../coordinator-switch-flag').coordinatorSwitchEnabled() ? { switch: switchView || null } : {}),
    // This Mac's pool uplink to its coordinator — `{state, coordinatorId, coordinatorName,
    // linked, openUrl}` while the dial loop is armed, else null. The key is ALWAYS present (like
    // `bulk`), so a client can tell "no uplink" from "an unreadable one", and the fleet bar's
    // away banner needs no second read.
    uplink: uplinkSummary,
    // the SAME uplink, in the shape the fleet bar needs to say "THIS computer is
    // the one cut off" — non-null while the dial loop is armed, with the outage's own start
    // (`downSince`) and cause. Nested here as well as top level because BOTH pages store `selfHub`
    // wholesale (`public/m/machines.js` is frozen), so the phone reads it without a page change.
    uplinkSelf: _selfUplinkSelf(uplinkSummary),
    // The phone-origin follow's verdict as the COMPACT FLEET FACT
    // — `{state, slug, hostname, epoch, reason|null, checkedAt (ISO), machineId}` while a follow has
    // ticked, else null. The Machines card renders the coordinator's phone URL from it on this
    // machine; on every OTHER hub the SAME shape travels in the coordinator's manifest `hub` block
    // (read as `row.hub.phoneOrigin`), so every hub shows the coordinator's phone-name state
    // (visible, never silent). The key is ALWAYS present, like `uplink`.
    phoneOrigin: _phoneOriginFact(),
    // THIS machine's phone-URL READINESS — `{ready, reason, checkedAt}`
    // (`{ready, reason}`: relay client enrolled, tunnel connected) or null. The standby's own card
    // renders "Can take over the phone URL: yes / no (reason)" from it, and the switch/takeover
    // preflight reads the TARGET's copy (this box's, or a peer's row) BEFORE the fence. The key is
    // ALWAYS present, like `phoneOrigin`.
    phoneOriginReadiness: _phoneUrlReadiness(),
  };
}

/**
 * The hub's LAST relay re-learn
 * verdict for one row, as the `{ relearn }` spread a row view wants — `{}` when this process has
 * reached no verdict for the row, so an ordinary row keeps the exact response shape it has always had
 * (the `transport` spread's own rule) and no existing reader or golden sees a new field.
 */
function relearnFieldFor(instanceId) {
  const relearn = relearnRecordFor(instanceId);
  return relearn ? { relearn } : {};
}

/**
 * The Machines page groups the
 * duplicate rows a re-mint leaves behind by the row's pinned member KEY, but the key itself is a
 * secret of the signed lane and must never ride a list payload. This is the one-way digest the row
 * carries instead — the first 16 hex characters of the sha256 of `peer.memberKey`, or '' when the
 * row pins none. Two rows that pin the SAME key share a fingerprint, and a reader can never recover
 * the key from it. This projection is the ONLY caller; `memberKey` itself is never put on a payload.
 */
function memberKeyFingerprintFor(machine) {
  const key = peerKeyOf(machine);
  return key ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 16) : '';
}

async function handleMachinesList(req, res) {
  const registry = S._deps && S._deps.registry;
  // The row's `skills` block also carries this machine's plugin exclusions. The provider
  // is injected here — the registry module never reads a data dir — and it reads the one hub-side file
  // (cached in memory by lib/agent-bundle/skill-transfer.js).
  try {
    await S.skillTransfer.loadExcludePlugins(_dataDir());
  } catch {
    /* expected: an unreadable exclusion file is "nothing excluded", never a failed list */
  }
  const excludePluginsFor = (instanceId) => {
    try {
      return S.skillTransfer.excludePluginsFor(_dataDir(), instanceId);
    } catch {
      return []; // expected: an unreadable exclusion file is "nothing excluded", never a failed list
    }
  };
  // `now` is handed to the registry so each row states its hub block's AGE (`hub.ageMs`) against the
  // SAME read clock the response is built with — one clock per list, and no per-row I/O either way.
  const { machines, hubNetworkSuspect } = registry.listMachines({ db: S._deps && S._deps.db, excludePluginsFor, now: _now });
  // Which credential this hub will actually dial THIS row with — computed per row
  // from the row's instanceId, because a pool hub sends the pool secret only to pool members and the
  // env bearer to a legacy box that never joined (see peerCredentialState). The token itself is
  // never read into this response — only which class is in play.
  const peerCredentialFor = require('../../../remote-machine-create').peerCredentialState;
  // The box's coding-CLI sign-in truth the probe sweep last read. Guarded by typeof so a test
  // registry that only carries listMachines still serves rows (they just read 'unknown').
  const agentAuthFor = registry && typeof registry.agentAuthFor === 'function' ? registry.agentAuthFor : null;
  // The box's own available-agents presence (`{ dsh: { available } }`), the read the
  // probe sweep keeps. Guarded the same way: a test registry that only carries listMachines serves
  // rows whose presence is null ("unknown"), never a fabricated verdict.
  const agentAvailabilityFor = registry && typeof registry.agentAvailabilityFor === 'function' ? registry.agentAvailabilityFor : null;
  // The hub's own fleet
  // target — its local refs/heads/main (local main IS the fleet target). Memoized in
  // lib/fleet-update.js, so a list of N boxes costs one `git` read every 15 s, and a hub without a
  // readable main answers '' (never an error page for an informational field).
  const fleetTarget = await require('../../../fleet-update').readHubTarget();
  // The forward-routes file, read ONCE
  // for the whole list — `readRoutes` is the same file lib/pool-status.js resolves routes with, and
  // never a per-card read.
  const forwardRoutes = poolRoutes.readRoutes();
  // One read per list of THIS process's own population attempt log, keyed by target. A box
  // that runs no rounds yields an empty map, so no row is annotated; the map is never re-read per card.
  const coordinatorSyncFor = _coordinatorSyncByTarget();
  // THIS box's own hub projection, read once — its `uplinkSelf` is served at the
  // top level too, so an API reader (and the desktop page's own state) gets it without walking into
  // `selfHub`. Additive: the key is null while this box runs no armed uplink.
  const selfHub = _selfHub(await _currentSwitch());
  _send(res, 200, {
    machines: machines.map((machine) => ({
      instanceId: machine.instanceId,
      // The duplicate-row grouping digest — the sha256 prefix of the pinned member
      // key, or '' when the row pins none. Never the key itself; see `memberKeyFingerprintFor`.
      memberKeyFingerprint: memberKeyFingerprintFor(machine),
      displayName: machine.displayName,
      // The ONE owner-facing label the
      // policy computed — equal to `displayName` today, and never an id. `labelRole` says which row
      // of a colliding group this is ('primary' | 'old' | 'twin'), so a reader can mark or hide an
      // old row without re-deriving the collision. Additive fields; no machine-readable field moves.
      ownerLabel: machine.ownerLabel || machine.displayName || '',
      labelRole: machine.labelRole || 'primary',
      // The PLAIN name, before a colliding label gained its qualifier. The rename box
      // seeds from this; the qualified label stays the card's own name.
      baseDisplayName: machine.baseDisplayName || machine.displayName || '',
      url: machine.url,
      memdaUrl: machine.memdaUrl,
      // (reverse reach): how this row is dialled — present as 'reach' exactly while a link
      // overlays it (the address is then the loopback egress port, not a dial address of its own). A
      // direct row keeps the response shape it has always had, so no existing reader or golden
      // (`tests-integration/api-machines.test.js`) sees a new field on the ordinary path.
      ...(machine.transport === 'reach' ? { transport: 'reach' } : {}),
      enabled: machine.enabled,
      health: machine.health,
      healthDetail: machine.healthDetail,
      // Why an unreachable
      // box cannot be dialled from here ('no_away_path' / 'away_path_down'), or null.
      awayReason: machine.awayReason || null,
      // A link-only member this hub holds no live link to is NAMED, never silently unreachable.
      ...(machine.reason === 'member_link_down' ? { reason: machine.reason, since: Number(machine.since) || 0 } : {}),
      lastSeenAt: machine.lastSeenAt,
      // The LAST PROBE ATTEMPT — the hub-clock stamp it ran on and the
      // probe's own outcome code (`''` = the box answered). Distinct from `lastSeenAt`, which only
      // moves on a SUCCESS: this pair is what tells the phone "we tried at T and it failed" for a
      // registered box that has never answered. 0 / '' = never probed.
      lastAttemptAt: Number(machine.lastAttemptAt) || 0,
      lastProbeCode: machine.lastProbeCode || '',
      // The LAN key's not-proven state, so the Machines card (desktop AND phone) can name a changed or
      // unproven LAN identity and offer the owner "Re-verify" action. In-memory module state on the
      // registry view (never a DB column): '' means the key is not in doubt. `lanKeyState` is
      // 'changed' | 'unproven' | 'repinned' | ''.
      lanKeyState: machine.lanKeyState || '',
      presentedSpki: machine.presentedSpki || '',
      lanKeyProof: machine.lanKeyProof || '',
      // The hub's LAST relay
      // re-learn verdict for this row — the hub-clock stamp and the outcome name (`adopted` /
      // `unchanged` / `key_changed` / `no_relay` / `no_pin` / `relay_failed`) — read from
      // lib/machine-relay-relearn.js's in-memory record (see `relearnFieldFor`).
      ...relearnFieldFor(machine.instanceId),
      pickerState: machine.pickerState,
      visible: machine.visible,
      // The dial list, in dial order — the roster's urls, `url` first when the roster
      // is empty. The picker and the Machines page dial/render these; `url` stays the row's cached
      // working address.
      urls: Array.isArray(machine.urls) ? machine.urls : [],
      // Machine-owned settings, read from the box's own manifest by the sweep.
      // `favorite` is the picker star and is NEVER the identity pin (that word is reserved).
      favorite: machine.favorite ? 1 : 0,
      hidden: machine.hidden ? 1 : 0,
      // The box's own host sample + the hub-clock stamp of the read (null = never
      // read), and the newest session create on that machine (0 = none). Readers label staleness.
      stats: machine.stats || null,
      lastUsedAt: Number(machine.lastUsedAt) || 0,
      os: machine.os || '',
      arch: machine.arch || '',
      hostname: machine.hostname || '',
      // The build the box published in its own manifest (null = this hub has never read
      // one). `build.sha` is the version truth the Machines card compares against `fleetTarget`.
      build: machine.build || null,
      // The target-owned hub role this hub last read from the box's OWN
      // manifest, with the runtime observation it published beside it and the hub-clock stamp of the
      // read: `{configured, enabled, revision, state, historyMode, capabilities, coordinatorIds,
      // observed, data, checkedAt, ageMs}` — or null for a box that published no hub block (legacy).
      // `ageMs` is derived on this read (never frozen at fetch time, never re-stamped here) and the
      // LOCAL manifest wire deliberately never carries it, so nothing on it churns the manifest ETag.
      // A read of the cache the probe already filled: no per-card fetch, no DB read, no RPC.
      hub: machine.hub || null,
      // This box's last
      // fleet decision — `{ target, reason, behind, inFlight, lastVerdict }`, or null before the
      // reconciler's first pass (never a fabricated "current"). A pure read of the last plan + the
      // cached hub state: no I/O and no git, because this is evaluated once per row per list.
      fleet: require('../../../fleet-hub').fleetRowFor(machine.instanceId),
      // This process's memory/history sync verdict for the row — `{ state }`, PRESENT ONLY when
      // this process holds one (a peer that refuses sync across build families reads
      // `state: 'brand_mismatch'`). Present only when known, like `transport`/`forwardUnused` above, so
      // an ordinary row's shape is exactly what it has always been. A pure module-state read: no DB, no
      // fetch, no per-card work.
      ...(() => {
        const verdict = _memorySyncFor(machine.instanceId);
        return verdict ? { memorySync: verdict } : {};
      })(),
      // The coordinator's LAST interest-round verdict for this box, `{ok, code,
      // consecutiveFailures, at}` — PRESENT ONLY when THIS process has tried it (a box that runs no
      // rounds, or a row never tried, keeps the shape it has always had, like `memorySync`). The hub's
      // own population runtime is the writer; the card renders a reachable row whose lane keeps failing.
      ...(() => {
        const verdict = coordinatorSyncFor.get(String(machine.instanceId || ''));
        return verdict ? { coordinatorSync: verdict } : {};
      })(),
      peerCredential: peerCredentialFor(process.env, { instanceId: machine.instanceId }),
      agents: (agentAuthFor ? agentAuthFor.call(registry, machine.instanceId) : null)
        || { claude: 'unknown', codex: 'unknown', checkedAt: 0 },
      // Whether THIS box has the DeepSeek Harness, as the hub last read it from the
      // box's own available-agents answer. `{ dsh: true }` = the box has it, `{ dsh: false }` = it
      // said it does not, `{ dsh: null }` = this hub has no verdict ("Unknown != Dead"): the
      // New Session card disables the dsh card only on an explicit false.
      agentPresence: (() => {
        const verdict = agentAvailabilityFor ? agentAvailabilityFor.call(registry, machine.instanceId) : null;
        const available = verdict && verdict.dsh ? verdict.dsh.available : undefined;
        return { dsh: typeof available === 'boolean' ? available : null };
      })(),
      // (remote agent skills): the last bundle push to this box — sentTreeHash/pushError —
      // plus the classification of its own skills and the plugin exclusions.
      skills: machine.skills || null,
      // (remote box model access): the box's OWN model-availability block, read on the
      // existing probe tick — null = never read, or a box without the endpoint (404). Exposed exactly
      // like `skills`: the registry owns the read, this module only serves the row.
      models: machine.models || null,
      // The peer's safe Internet-access summary + the ACTUAL path this hub last
      // reached it over. Projected from the registry's already-normalized fields (never spread), and
      // null until the sweep has read one — the card renders "unknown", not "Off".
      access: _accessBlockFor(machine.access),
      lastProbePath: _probePathFor(machine.lastProbePath),
      // The SSH forward this hub installed for the row is no longer
      // needed — the row's own LAN https address has been the answering one for 24 h, so the card may
      // offer the owner `ctm-pool route rm <instanceId>`. Present ONLY when true (like `transport`
      // above), so an ordinary row's shape is exactly what it has always been. Nothing is removed
      // here, and nothing is removed anywhere else either.
      ...(poolRoutes.forwardUnused(machine.instanceId, {
        lastProbePath: machine.lastProbePath,
        routes: forwardRoutes,
        now: _now(),
      }) ? { forwardUnused: true } : {}),
      // The row ADVERTISED a pinned LAN listener (a fingerprint and urls) and the url
      // that answered was not one of them — the direct network address did not answer, so the owner
      // may need to allow incoming connections for node on that machine. Present only when true.
      ...(poolRoutes.lanListenerUnreachable(
        { health: machine.health, lanTls: machine.lanTls || null },
        machine.lastProbePath,
      ) ? { lanListenerUnreachable: true } : {}),
    })),
    hubNetworkSuspect,
    // The hub's own fleet target (local refs/heads/main), '' when this hub has no
    // readable main. Top level because it is one fact about the hub, not about any one box.
    fleetTarget,
    // The same role/readiness/data story for THIS box, plus the population
    // configuration and the two coordinator responsibilities — all cached facade snapshots, read once
    // per list (never per card), and all labels only: no token, no peer header, no origin vector,
    // no full roster.
    selfHub,
    // this computer's own uplink, top level — `{armed, connected, downSince,
    // coordinatorId, coordinatorName, lastCause}` or null. See _selfUplinkSelf; the same object is
    // mirrored at `selfHub.uplinkSelf` for the phone shell, which stores `selfHub` wholesale.
    uplinkSelf: selfHub.uplinkSelf || null,
  });
}
exports.configure = configure;
exports._dataDir = _dataDir;
exports._hubHomeDir = _hubHomeDir;
exports._hubEnv = _hubEnv;
exports._now = _now;
exports.ready = ready;
exports._send = _send;
exports._instanceId = _instanceId;
exports._pool = _pool;
exports._peerHeadersFor = _peerHeadersFor;
exports._fetchJson = _fetchJson;
exports._accessOrigin = _accessOrigin;
exports._accessRevision = _accessRevision;
exports._accessSchema = _accessSchema;
exports._accessStamp = _accessStamp;
exports._probeUrl = _probeUrl;
exports._accessBlockFor = _accessBlockFor;
exports._probePathFor = _probePathFor;
exports._memorySyncFor = _memorySyncFor;
exports._hubRoleFacade = _hubRoleFacade;
exports._populationConfigurationFacade = _populationConfigurationFacade;
exports._hubObservedForSelf = _hubObservedForSelf;
exports._bulkBudgetSnapshot = _bulkBudgetSnapshot;
exports._peerWireTrafficSnapshot = _peerWireTrafficSnapshot;
exports._trafficBlock = _trafficBlock;
exports._populationDataSnapshot = _populationDataSnapshot;
exports._responsibilitiesForSelf = _responsibilitiesForSelf;
exports._phoneOriginStatus = _phoneOriginStatus;
exports._phoneOriginFact = _phoneOriginFact;
exports._phoneUrlReadiness = _phoneUrlReadiness;
exports._selfHubBlock = _selfHubBlock;
exports._populationForSelf = _populationForSelf;
exports._coordinatorSyncByTarget = _coordinatorSyncByTarget;
exports._currentSwitch = _currentSwitch;
exports._selfHub = _selfHub;
exports._selfUplinkSelf = _selfUplinkSelf;
exports.handleMachinesList = handleMachinesList;
