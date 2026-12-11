'use strict';

// The phone-access
// ORCHESTRATOR — the pure logic behind the hub's one-click approval.
//
// What it does, in one paragraph. A phone has asked
// to pair on the ANCHOR — the
// coordinator when it is pairable, else the first machine with a public URL (`_anchorFrom`). This
// module reads the anchor's pending
// pairing requests over a channel the owner already holds admin on, approves the one the owner
// picked, and then asks the anchor for a one-time reach code and hands that code to every machine
// the owner ticked so those machines dial the anchor (path C).
//
// NO NEW TRUST. There are exactly two channels, and both are already loopback admin on the
// target:
//   'self'     this process's own loopback port;
//   'forward'  a `http://<name>.localhost:<port>` row — the hub's own SSH forward. The bytes go to
//              127.0.0.1:<port> with the row's `Host:` header, which is exactly what today's
//              forward sends and what packages/shared/request-provenance.js already counts as loopback
//              (observed: the pairing approve passes `loopbackOnly` that way).
// `callOverChannel` is the ONLY loopback socket in this module, and it always connects to 127.0.0.1:
// a row whose URL is not a `*.localhost` forward (a LAN address, a tailnet name, or a reach row)
// is never dialled over it. `tests/phone-access-channels.test.js` pins both halves.
//
// A row the owner cannot
// reach over loopback but CAN reach over the signed peer lane (a relay origin / pinned LAN url plus
// a member key) is channel `'peer'`. That is a SECOND, separately sanctioned network path, and this
// module does not touch it directly: `lib/phone-access-peer.js` owns every `hub-bridge-peer` call, so
// this file holds no peer-lane edge at all and `callOverChannel` remains its ONE socket — still
// connecting to 127.0.0.1 or throwing. `tests/phone-access-peer-read.test.js` pins both halves.
//
// NO SECRET LEAVES ITS MACHINE. The only credential-shaped value this module ever returns
// is the phone's own 6-digit pairing code, in `plan.pendingRequests[].code` — the code the owner is
// about to read off the phone. The reach offer code is minted, used, and dropped: it never reaches
// a result, a log line or a response body.

const http = require('node:http');

const { strFlag } = require('./env-flags');
// machine labels come from the ONE
// policy — this machine's own name from machine-self, never `os.hostname()`; peers never render as ids.
const { ownerNameOf, machineOwnerName, THIS, ANOTHER } = require('./machine-owner-label');

const DEFAULT_TIMEOUT_MS = 10_000;
// The caps: an include list long enough for a real fleet and no longer, and a request id the
// store can store.
const MAX_INCLUDE_IDS = 16;
const MAX_REQUEST_ID_LENGTH = 128;
/** The instanceId cap: a machine id, not a document. */
const MAX_INSTANCE_ID_LENGTH = 200;
/** The orchestrator's own scope vocabulary. */
const SCOPES = Object.freeze(['read', 'drive']);
/**
 * What each of our scopes means to the PHONE's pairing store (lib/mobile-auth-store.js normalizes
 * against lib/auth-rules.js ALL_SCOPES = read|respond|create|admin|sync). The phone's own page asks
 * for ['read','respond'] (public/m/claim.html:178); 'read' drops the respond scope, 'drive' keeps
 * it — the same two-step the pair dialog offers ("View only" / "View and drive").
 */
const PAIRING_SCOPES = Object.freeze({ read: Object.freeze(['read']), drive: Object.freeze(['read', 'respond']) });
/** The admin channel's row shape: `<name>.localhost` on 127.0.0.1 (packages/shared/request-provenance.js). */
const FORWARD_HOST_RE = /^[a-z0-9-]+\.localhost$/i;
/** The ONLY address this module ever connects to. Asserted, not merely intended. */
const CONNECT_HOST = '127.0.0.1';

const ANCHOR_FACTS_PATH = '/api/phone-access/anchor-facts';
const PAIRING_REQUESTS_PATH = '/api/auth/pairing-requests';
const REACH_GRANTS_PATH = '/api/reach/grants';
const REACH_OFFERS_PATH = '/api/reach/offers';
/**
 * The two bridge ops this machine serves over the signed peer lane, and the peer-lane
 * client that calls them on the other end. Re-exported here because this module is the orchestrator's
 * public face (`lib/api/phone-access.js` and the tests read them from here).
 */
const peer = require('./phone-access-peer');
const PEER_PENDING_OP = peer.PEER_PENDING_OP;
const PEER_DECIDE_OP = peer.PEER_DECIDE_OP;
const PEER_READ_DEADLINE_MS = peer.PEER_READ_DEADLINE_MS;
/**
 * How many rows the decide op's by-id peek walks. lib/mobile-auth-store.js exposes no by-id reader
 * (only `listPairingRequests`), and its own `limit` clamps at 100; a pairing request is a
 * 10-minute-lived row, so the newest 100 rows always contain it when it is still decidable.
 */
const PAIRING_PEEK_LIMIT = 100;
/**
 * The plan's per-member read budget — single-flight per instanceId ACROSS
 * plans, a 1.5 s answer, and the last-good store behind it. Its own module because lib/phone-access.js
 * is at its 1500-line cap; see lib/phone-access-read-budget.js for why the state has to outlive a plan.
 */
const readBudget = require('./phone-access-read-budget');
const PLAN_READ_BUDGET_MS = readBudget.PLAN_READ_BUDGET_MS;
/** The process's ONE budget: the single-flight map and the last-good store are per-process, not per-plan. */
const _readBudget = readBudget.createMemberReadBudget({ now: () => _now() });

let _deps = null;
let _peekWarnAt = 0; // The peek-fault clock — a read that keeps failing warns once a minute

/**
 * @param {{listMachines?: Function, selfIdentity?: Function, selfPort?: Function,
 *          httpRequest?: Function, now?: Function, logger?: object,
 *          coordinatorId?: Function}} [deps] `coordinatorId` is the anchor seam: it answers with
 *          the population assignment's PRIMARY instance id, or ''. Left out, `_coordinatorId()`
 *          reads the cached population-configuration facade itself.
 */
function configure(deps = {}) {
  _deps = {
    listMachines: typeof deps.listMachines === 'function' ? deps.listMachines : null,
    selfIdentity: typeof deps.selfIdentity === 'function' ? deps.selfIdentity : null,
    selfPort: typeof deps.selfPort === 'function' ? deps.selfPort : null,
    httpRequest: typeof deps.httpRequest === 'function' ? deps.httpRequest : null,
    coordinatorId: typeof deps.coordinatorId === 'function' ? deps.coordinatorId : null,
    // The machine's own anchor-facts inputs — the SAME two the routed
    // `GET /api/phone-access/anchor-facts` reads (lib/api/phone-access.js `_resolve()`).
    publicUrls: typeof deps.publicUrls === 'function' ? deps.publicUrls : null,
    probeMemdaHealth: typeof deps.probeMemdaHealth === 'function' ? deps.probeMemdaHealth : null,
    // The peer lane and the holder's own store. Both default to the real module
    // lazily, so a process that never uses them pays nothing and a unit test injects a fake.
    peerCall: typeof deps.peerCall === 'function' ? deps.peerCall : null,
    peerCandidates: typeof deps.peerCandidates === 'function' ? deps.peerCandidates : null,
    // Seam: a fresh PUSHED answer for an instanceId wins over the dial. lib/api/phone-access.js
    // `_resolve()` wires the process hub store (lib/phone-pairing-hub.js) here; a unit test injects a fake.
    freshAnswer: typeof deps.freshAnswer === 'function' ? deps.freshAnswer : null,
    store: deps.store && typeof deps.store === 'object' ? deps.store : null,
    dbModule: deps.dbModule && typeof deps.dbModule === 'object' ? deps.dbModule : null,
    now: typeof deps.now === 'function' ? deps.now : () => Date.now(),
    logger: deps.logger && typeof deps.logger.warn === 'function' ? deps.logger : console,
  };
}

function _now() {
  return Number(_deps && _deps.now ? _deps.now() : Date.now()) || Date.now();
}

/** One warning line on a NAMED logger, never a thrown error: a read is diagnostics as much as control. */
function _warnTo(logger, message) {
  try {
    (logger || console).warn(message);
  } catch { /* expected: a broken logger never fails a read */ }
}

/** One warning line on the configured logger. */
function _warn(message) {
  _warnTo(_loggerFrom(null), message);
}

/** The logger a call writes to: the given dep set's, else the configured one, else the console. */
function _loggerFrom(deps) {
  const source = deps && typeof deps === 'object' ? deps : _deps;
  return (source && source.logger) || console;
}

// The warning ledger (instanceId -> the last code warned about) lives in lib/phone-access-peer.js,
// beside the read that produces the codes; `_resetForTests()` below clears it for a test file.

// ---------------------------------------------------------------------------------------------
// The op path's own deps
// ---------------------------------------------------------------------------------------------

/**
 * The production deps the two bridge ops need, resolved LAZILY — every require sits inside the
 * function that uses it, so this module can be loaded at boot (lib/hub-bridge-ops.js does) before
 * the registry, the identity or the relay exist. These are the SAME modules lib/api/phone-access.js
 * `_resolve()` names for the routed anchor-facts handler: the op runs in the server process, where
 * no HTTP request has configured this module's `_deps`, so it cannot borrow the route's object.
 */
function _productionDeps() {
  return {
    selfIdentity: () => {
      // eslint-disable-next-line global-require
      const identity = require('./instance-identity-access').getInstanceIdentity({ required: false });
      const instanceId = (identity && identity.instanceId) || '';
      // The phone sees this machine's machine-self label, never `os.hostname()`.
      return { instanceId, displayName: machineOwnerName(instanceId, { fallback: THIS }) };
    },
    /**
     * The registry, read exactly as lib/api/phone-access.js `_resolve()` reads it: the same
     * lib/machine-registry.js over the same db handle (`require('../db')`, the lib/api/reach.js
     * precedent). Only the decide op's reach-grant fan-out needs it — a decision taken ON a peer
     * anchor has to find the machines it was asked to grant.
     */
    listMachines: () => {
      // eslint-disable-next-line global-require
      const registry = require('./machine-registry');
      // eslint-disable-next-line global-require
      const db = require('../db');
      return registry.listMachines({ db });
    },
    /** The port this process listens on — the op lane's own loopback endpoint for a self call. */
    selfPort: () => {
      // eslint-disable-next-line global-require
      return require('./server-config').PORT;
    },
    publicUrls: () => {
      // eslint-disable-next-line global-require
      return require('./public-urls').publicUrls();
    },
    probeMemdaHealth: async () => {
      // eslint-disable-next-line global-require
      return { pairable: await require('./connection-health').registeredProbePairable() };
    },
    /** The pairing store's own db handle — the raw one the local approve/reject route writes. */
    dbModule: () => {
      // eslint-disable-next-line global-require
      return require('../db');
    },
    store: () => {
      // eslint-disable-next-line global-require
      return require('./mobile-auth-store');
    },
    now: () => Date.now(),
    logger: console,
  };
}

/** One op invocation's deps: whatever was injected, over the lazy production defaults. */
function _opDeps(deps) {
  const source = deps && typeof deps === 'object' ? deps : {};
  const base = _productionDeps();
  return {
    selfIdentity: typeof source.selfIdentity === 'function' ? source.selfIdentity : base.selfIdentity,
    listMachines: typeof source.listMachines === 'function' ? source.listMachines : base.listMachines,
    selfPort: typeof source.selfPort === 'function' ? source.selfPort : base.selfPort,
    publicUrls: typeof source.publicUrls === 'function' ? source.publicUrls : base.publicUrls,
    probeMemdaHealth: typeof source.probeMemdaHealth === 'function' ? source.probeMemdaHealth : base.probeMemdaHealth,
    // A store/dbModule is a MODULE OBJECT, so an injected one is used as is; the defaults are
    // functions so nothing is loaded until an op actually needs it.
    store: source.store && typeof source.store === 'object' ? source.store : base.store,
    dbModule: source.dbModule && typeof source.dbModule === 'object' ? source.dbModule : base.dbModule,
    now: typeof source.now === 'function' ? source.now : base.now,
    logger: source.logger && typeof source.logger.warn === 'function' ? source.logger : base.logger,
    offthreadRead: typeof source.offthreadRead === 'function' ? source.offthreadRead : null, // The store helper binds the pool itself; only a test double rides here
  };
}

/** The clock one op invocation reads: its own `now`, else the module's (injected, never ambient). */
function _nowFrom(deps) {
  const injected = deps && deps.now;
  return Number(typeof injected === 'function' ? injected() : Date.now()) || Date.now();
}

/** The store module an op invocation uses (injected, else the real one). */
function _storeFrom(deps) {
  const injected = deps && deps.store;
  if (injected && typeof injected === 'object') return injected;
  // eslint-disable-next-line global-require
  return require('./mobile-auth-store');
}

/** The live db handle an op invocation mutates — the same one the local approve/reject route writes. */
function _dbFrom(deps) {
  const module = (deps && deps.dbModule) || null;
  const resolved = module && typeof module === 'object'
    ? module
    : (() => {
      // eslint-disable-next-line global-require
      return require('../db');
    })();
  if (!resolved || typeof resolved.getDb !== 'function') throw _namedCodeError('store_unavailable');
  return resolved.getDb();
}

/** The op-lane refusal convention (lib/hub-bridge-ops.js): the code rides the error, never the text. */
function _namedCodeError(code) {
  return Object.assign(new Error(`phone-access op: ${code}`), { code });
}

/** A refusal whose `.code` the API layer maps onto the plan's status codes. */
class PhoneAccessError extends Error {
  constructor(code, status = 400) {
    super(`phone-access: ${code}`);
    this.name = 'PhoneAccessError';
    this.code = code;
    this.status = status;
  }
}

// ---------------------------------------------------------------------------------------------
// The peer lane — the calls live in lib/phone-access-peer.js
// ---------------------------------------------------------------------------------------------
//
// `peer.candidatesFor(row, deps)` answers "can this row be reached over the signed lane at all?", and
// `peer.readPending` / `peer.decide` are the lane's two round trips. Both read the SAME two test seams
// this module's `configure()` carries (`peerCandidates` / `peerCall`), forwarded per call, so a unit
// test injects a fake exactly where it always did.

// ---------------------------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------------------------

/**
 * How this process may reach one machine row:
 *   'self'     this machine;
 *   'forward'  a `http://<name>.localhost:<port>` row — the hub's own SSH forward;
 *   'peer'     a row with no loopback channel but a usable peer lane;
 *   'none'     everything else (LAN, tailnet, a reach row with no peer block, a malformed URL).
 *
 * A `transport: 'reach'` row is NEVER a forward, whatever its url reads — but it is a legitimate
 * peer row, so the reach check sits before the forward check and falls through to the peer test.
 *
 * @param {object} machineRow a row as lib/machine-registry.js serves it (`instanceId`, `url`, `transport`)
 * @param {string} selfInstanceId this process's own minted id
 * @returns {'self'|'forward'|'peer'|'none'}
 */
function channelFor(machineRow, selfInstanceId) {
  const row = machineRow && typeof machineRow === 'object' ? machineRow : {};
  const instanceId = String(row.instanceId || '');
  if (instanceId && instanceId === String(selfInstanceId || '')) return 'self';
  if (String(row.transport || '') !== 'reach' && _isForwardUrl(row.url)) return 'forward';
  if (peer.candidatesFor(row, _deps).length > 0) return 'peer';
  return 'none';
}

/** True only for a `http://<name>.localhost:<port>` dial address — the SSH forward's own shape. */
function _isForwardUrl(url) {
  let parsed = null;
  try {
    parsed = new URL(String(url || ''));
  } catch {
    return false; // expected: no URL / an unparseable one is not a channel
  }
  if (parsed.protocol !== 'http:') return false;
  if (!FORWARD_HOST_RE.test(parsed.hostname)) return false;
  const port = Number(parsed.port || 0);
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

/** The loopback port + Host header a channel call uses, or throws `phone_access_channel_refused`. */
function _endpointFor(target, deps) {
  const source = deps && typeof deps === 'object' ? deps : _deps;
  const machine = target && typeof target === 'object' ? target : {};
  const channel = String(machine.channel || '');
  if (channel === 'self') {
    const port = Number(source && source.selfPort ? source.selfPort() : 0);
    if (!Number.isInteger(port) || port <= 0) throw new PhoneAccessError('phone_access_channel_refused', 409);
    return { port, hostHeader: `${CONNECT_HOST}:${port}` };
  }
  if (channel === 'forward') {
    let parsed = null;
    try {
      parsed = new URL(String(machine.url || ''));
    } catch {
      throw new PhoneAccessError('phone_access_channel_refused', 409);
    }
    // Defence in depth: a caller that hands us a 'forward' whose host is not a `*.localhost` name
    // is refused here too, so the Host header we send is always the row's own forward name —
    // never something that would read as a remote origin on the target.
    if (parsed.protocol !== 'http:' || !FORWARD_HOST_RE.test(parsed.hostname)) {
      throw new PhoneAccessError('phone_access_channel_refused', 409);
    }
    const port = Number(parsed.port || 0);
    if (!Number.isInteger(port) || port <= 0) throw new PhoneAccessError('phone_access_channel_refused', 409);
    return { port, hostHeader: `${parsed.hostname}:${port}` };
  }
  throw new PhoneAccessError('phone_access_channel_refused', 409);
}

/**
 * THE one network call in this module (a source assertion pins it). Always connects to 127.0.0.1@<port>; for a
 * forward row the row's own `Host:` header rides along, which is what makes the target see the
 * request as its own loopback forward. JSON in, JSON out, 10 s, no credentials.
 *
 * @param {{instanceId?:string, channel:'self'|'forward', url?:string}} target
 * @param {string} method
 * @param {string} requestPath
 * @param {object} [body]
 * @param {object} [deps] an explicit dep set (the op lane); omitted, the configured one
 * @returns {Promise<{status:number, json:object|null}>}
 */
async function callOverChannel(target, method, requestPath, body, deps) {
  const source = deps && typeof deps === 'object' ? deps : _deps;
  const { port, hostHeader } = _endpointFor(target, source);
  // The loopback assertion, spelled out: whatever a caller handed us, the socket is loopback or there is
  // no call. (_endpointFor never returns anything else; this is the tripwire that keeps it true.)
  const connectHost = CONNECT_HOST;
  if (connectHost !== '127.0.0.1') {
    throw new PhoneAccessError('phone_access_channel_refused', 409);
  }
  const payload = body === undefined || body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
  // The default transport: node's http, on a fresh connection, never a pooled socket. It lives HERE,
  // inside the one function that is allowed to open a socket, so the source assertion ("no
  // `fetch(` / `http.request(` / `https.request(` / `net.connect(` outside callOverChannel") is a
  // structural fact about the file rather than a promise.
  const defaultRequest = ({ method: requestMethod, path: requestPath, headers, payload: requestPayload, timeoutMs }) => (
    new Promise((resolve, reject) => {
      const req = http.request({
        host: connectHost,
        port,
        method: requestMethod,
        path: requestPath,
        agent: false,
        headers: { ...headers, host: hostHeader },
        // The codebase's sanctioned non-timer deadline (lib/fleet-hub.js:36): this module owns
        // no timer of its own (release/ownership-registry.json stays untouched).
        signal: AbortSignal.timeout(timeoutMs),
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null; // expected: a non-JSON body is carried as status only
          }
          resolve({ status: res.statusCode, json, text });
        });
      });
      req.on('error', (err) => {
        // An aborted deadline surfaces as the module's own timeout code; anything else as is.
        reject(err && (err.name === 'AbortError' || err.name === 'TimeoutError') ? new Error('phone_access_timeout') : err);
      });
      req.end(requestPayload || undefined);
    })
  );
  const request = source && source.httpRequest ? source.httpRequest : defaultRequest;
  const response = await request({
    host: connectHost,
    port,
    hostHeader,
    method: String(method || 'GET').toUpperCase(),
    path: String(requestPath || '/'),
    body,
    payload,
    headers: payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {},
    timeoutMs: DEFAULT_TIMEOUT_MS,
  });
  if (!response || typeof response !== 'object') {
    throw new PhoneAccessError('phone_access_channel_refused', 502);
  }
  return { status: Number(response.status) || 0, json: response.json || null };
}

// ---------------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------------

/**
 * This machine's own `{instanceId, name}`.
 *
 * @param {object} [deps] an explicit dep set (the op lane) — omitted, the configured one, so
 *        every route-path caller reads exactly what it read before.
 */
function _selfIdentity(deps) {
  const source = deps && typeof deps === 'object' ? deps : _deps;
  const identity = source && source.selfIdentity ? source.selfIdentity() : null;
  const value = identity && typeof identity === 'object' ? identity : {};
  return {
    instanceId: String(value.instanceId || ''),
    // The owner-facing name never falls back to the id — the policy names it (a fixed word last).
    name: ownerNameOf(value, { fallback: THIS }),
  };
}

/**
 * This machine + every registry row, each carrying the channel it will be reached over.
 * The self descriptor is always first.
 */
function _machines(deps) {
  const source = deps && typeof deps === 'object' ? deps : _deps;
  const self = _selfIdentity(source);
  const machines = [{ instanceId: self.instanceId, name: self.name, url: '', transport: '', channel: 'self', row: null }];
  let rows = [];
  try {
    const listed = source && source.listMachines ? source.listMachines() : null;
    rows = Array.isArray(listed) ? listed : ((listed && listed.machines) || []);
  } catch (error) {
    _warnTo((source && source.logger) || (_deps && _deps.logger) || console,
      `[phone-access] machine list failed: ${(error && error.message) || error}`);
    rows = [];
  }
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const instanceId = String(row.instanceId || '');
    if (!instanceId || instanceId === self.instanceId) continue;
    machines.push({
      instanceId,
      // A peer's owner-facing name is the policy's label — never its id.
      name: String(row.displayName || '') || machineOwnerName(instanceId, { fallback: ANOTHER }),
      url: String(row.url || ''),
      transport: String(row.transport || ''),
      channel: channelFor(row, self.instanceId),
      // The RAW registry row rides along — `peerCall` dials what the row advertises
      // (`lanTls`, `url`/`urls`, `peer.relayOrigins`), so it must get the row, not this projection.
      row,
    });
  }
  return machines;
}


// ---------------------------------------------------------------------------------------------
// One machine's pairing read
// ---------------------------------------------------------------------------------------------

/**
 * Seam: a fresh PUSHED answer for this member wins over the dial. A push store injects a
 * `freshAnswer(instanceId)` through `configure`; with none wired the seam answers null and the pull
 * path runs exactly as specified. A broken push store is "no push", never a thrown plan.
 * @returns {{facts:object, pending:object[]}|null}
 */
function _freshAnswer(instanceId) {
  const injected = _deps && _deps.freshAnswer;
  if (typeof injected !== 'function') return null;
  try {
    return injected(instanceId) || null;
  } catch {
    return null; // expected: an advisory push store never fails a plan read
  }
}

/**
 * The `phone_access.pending` op over the signed peer lane — this machine's own anchor-facts fields plus
 * its pending queue, one round trip (the holder is the only authority, so nothing is copied here,
 * it is ASKED; the call is lib/phone-access-peer.js's `readPending`). A machine that cannot be
 * answered for is `{ok:false, code}`, logged ONCE per (instanceId, code) change, never silently
 * filtered; a machine that answers clears its entry, so a later regression is reported again.
 * The refusal CODE is RETURNED, not only warned, so the caller reports the real cause
 * instead of collapsing every distinct failure into one literal.
 *
 * This is the RAW read (`_readAllMachines` runs it through the plan budget): it is deliberately NOT
 * memoised here — the single-flight that makes it one `peerCall` per member across plans lives in
 * lib/phone-access-read-budget.js.
 * @returns {Promise<{ok:false, code:string}|{ok:true, facts:object, pending:object[], source:'pull'|'push'}>}
 */
async function _peerRead(machine) {
  const pushed = _freshAnswer(machine.instanceId);
  if (pushed) {
    // The holder delivered it — no dial, and the ledger clears as an answered read.
    peer.clearWarn(machine.instanceId);
    return { ok: true, facts: pushed.facts, pending: pushed.pending, source: 'push' };
  }
  const read = await peer.readPending({
    machine,
    selfInstanceId: _selfIdentity(_deps).instanceId,
    deps: _deps,
  });
  if (!read.ok) {
    peer.warnOnce(machine.instanceId, read.code,
      `[phone-access] ${machine.instanceId} pairing read over peer: ${read.code}`, _loggerFrom(null));
    return { ok: false, code: read.code };
  }
  peer.clearWarn(machine.instanceId);
  return { ok: true, facts: read.facts, pending: read.pending, source: 'pull' };
}

/**
 * The `readMachine` read: one machine's pairing read over the channel `channelFor` chose —
 * `{facts, pending}`; `facts` is null when the machine has no public url, and `pending` is only ever
 * populated for a PEER machine, whose one round trip carries both (a loopback machine's queue is read
 * by `_pendingRequestsOn`, exactly as it always was).
 *
 * Throws `PhoneAccessError(code, status)` when the machine cannot be read at all. A peer row has
 * already logged its ONE warning inside `_peerRead`; a loopback row is reported by the caller.
 *
 * @param {object} machine one `_machines()` row
 */
async function readMachine(machine) {
  if (machine.channel === 'peer') {
    const read = await _peerRead(machine);
    if (!read.ok) throw new PhoneAccessError(read.code || 'peer_unreachable', 502);
    return { facts: read.facts, pending: read.pending };
  }
  const response = await callOverChannel(machine, 'GET', ANCHOR_FACTS_PATH);
  const facts = response && response.status === 200 ? response.json : null;
  const urls = facts && Array.isArray(facts.publicUrls) ? facts.publicUrls.filter((url) => typeof url === 'string' && url) : [];
  if (!urls.length) return { facts: null, pending: null };
  return {
    facts: {
      instanceId: String(facts.instanceId || machine.instanceId),
      name: String(facts.name || machine.name || ''),
      publicUrls: urls,
      pairable: facts.pairable === true,
    },
    pending: null,
  };
}

/**
 * Read Every machine, once, in parallel — and remember what each one's read DID, so the plan can
 * name it (`pairingRead: 'ok' | 'stale' | 'unreachable'`) instead of silently dropping the ones that
 * failed. Loopback candidates are asked in parallel; a peer candidate is read through the plan budget
 * — single-flight per instanceId ACROSS plans, answering within `PLAN_READ_BUDGET_MS` while
 * the read keeps running toward its own 8 s (its answer becomes the next plan's last-good rows).
 *
 * @returns {Promise<{pairable:Array<{machine:object, facts:object}>, states:Map<string,object>,
 *   memberRows:Map<string,{name:string, rows:object[]}>}>} `memberRows` is the RAW holder queue per
 *   PEER member worth offering (fresh or last-good); `buildPlan` merges it with the resolved anchor.
 */
async function _readAllMachines() {
  const machines = _machines();
  const states = new Map();
  const memberRows = new Map();
  const candidates = machines.filter((machine) => machine.channel !== 'none');
  const answered = await Promise.all(candidates.map(async (machine) => {
    if (machine.channel === 'peer') {
      // A fresh PUSHED answer wins over the dial — and, crucially, over a
      // pull the budget would JOIN. A pull hung on a dead relay stays in flight up to its own 8 s; a
      // plan that joined it would ignore a push that arrived meanwhile, so the push is consulted BEFORE
      // `_readBudget.read`. With no push the pull path runs exactly as specified. Either branch is
      // stored as the budget's last-good, so when a push ages out its rows survive.
      const pushed = _freshAnswer(machine.instanceId);
      let read = null;
      if (pushed) {
        _readBudget.noteGood(machine.instanceId, { facts: pushed.facts, pending: pushed.pending });
        peer.clearWarn(machine.instanceId);
        read = { ok: true, facts: pushed.facts, pending: pushed.pending, source: 'push' };
      } else {
        const outcome = await _readBudget.read(machine.instanceId, () => _peerRead(machine));
        read = outcome.settled ? outcome.result : null;
      }
      if (read && read.ok) {
        // `pairingReadSource` is 'push' when the holder delivered it, else 'pull'.
        states.set(machine.instanceId, { ...peer.stateFromPendingRead(read), pairingReadSource: read.source || 'pull' });
        if (!read.facts.publicUrls.length) return null; // No public url means no phone can land there
        memberRows.set(machine.instanceId, { name: read.facts.name, rows: read.pending });
        return { machine, facts: read.facts };
      }
      // A settled failure keeps today's `unreachable` + its real code; a budget expiry is
      // `stale`/`read_deadline`, NEVER `no_admin_channel`. Last-good rows ride along (stale-if-error).
      const state = read
        ? { pairingRead: 'unreachable', pairingReadCode: read.code || 'peer_unreachable' }
        : { pairingRead: 'stale', pairingReadCode: 'read_deadline' };
      const good = _readBudget.lastGood(machine.instanceId);
      if (good && good.facts && Array.isArray(good.facts.publicUrls) && good.facts.publicUrls.length) {
        state.pairingReadSource = 'last_good';
        state.asOf = good.asOf;
        memberRows.set(machine.instanceId, { name: (good.facts && good.facts.name) || machine.name, rows: good.pending });
      }
      states.set(machine.instanceId, state);
      // A read still RUNNING past the budget is slow, not failed — its last-good facts keep it in
      // the anchor rule, so `approve()` never re-anchors off a slow coordinator. A SETTLED failure drops out.
      if (!read && state.pairingReadSource === 'last_good') return { machine, facts: good.facts };
      return null;
    }
    let response = null;
    try {
      response = await callOverChannel(machine, 'GET', ANCHOR_FACTS_PATH);
    } catch (error) {
      _warn(`[phone-access] ${machine.instanceId} anchor-facts over ${machine.channel}: ${(error && error.message) || error}`);
      states.set(machine.instanceId, {
        pairingRead: 'unreachable',
        pairingReadCode: _errorCodeFrom(null, (error && error.code) || 'unreachable'),
      });
      return null;
    }
    if (!response || response.status !== 200) {
      states.set(machine.instanceId, { pairingRead: 'unreachable', pairingReadCode: _errorCodeFrom(response, 'unreachable') });
      return null;
    }
    const facts = response.json;
    const urls = facts && Array.isArray(facts.publicUrls) ? facts.publicUrls.filter((url) => typeof url === 'string' && url) : [];
    states.set(machine.instanceId, urls.length ? { pairingRead: 'ok' } : { pairingRead: 'ok', pairingReadCode: 'no_public_url' }); // Say why
    if (!urls.length) return null;
    return {
      machine,
      facts: {
        instanceId: String(facts.instanceId || machine.instanceId),
        name: String(facts.name || machine.name || ''),
        publicUrls: urls,
        pairable: facts.pairable === true,
      },
    };
  }));
  // A machine this process has NO channel to is still named, never dropped. It carries the same
  // code the plan's own `reason` field has always used, and it is deliberately NOT warned about: it
  // was never read (there is nothing to dial), and warning on every unreachable LAN row would turn a
  // routine fleet into a log flood. The warning is for a read that was ATTEMPTED and failed.
  for (const machine of machines) {
    if (!states.has(machine.instanceId)) {
      states.set(machine.instanceId, { pairingRead: 'unreachable', pairingReadCode: 'no_admin_channel' });
    }
  }
  return { pairable: answered.filter(Boolean), states, memberRows };
}

/**
 * Every machine the owner could let a phone in through: each `_machines()` row with a
 * channel (`self`/`forward`/`peer`, never `none`) whose anchor-facts answers with a non-empty
 * `publicUrls`. A phone can open any machine with a public URL, so a queue can exist on any of them —
 * not only on the anchor.
 *
 * @returns {Promise<Array<{machine:object, facts:{instanceId:string,name:string,publicUrls:string[],pairable:boolean}}>>}
 */
async function _pairableMachines() {
  return (await _readAllMachines()).pairable;
}


/**
 * The population assignment's PRIMARY — `coordinatorIds[0]` of the assignment this machine holds
 * — or '' when none is
 * assigned.
 *
 * Read from the SAME process-wide cache every other consumer reads
 * (lib/population-configuration.js `currentPopulationConfiguration()`: synchronous, allocation-only,
 * NO store read), so this adds no I/O to the plan or approve path and no second source of truth. An
 * unreadable/absent cache is "no coordinator", never a fabricated anchor. Tests inject
 * `deps.coordinatorId`.
 *
 * @returns {string}
 */
function _coordinatorId() {
  if (_deps && typeof _deps.coordinatorId === 'function') {
    try {
      return String(_deps.coordinatorId() || '').trim();
    } catch {
      return ''; // expected: a broken accessor is no coordinator, never a thrown plan
    }
  }
  try {
    // eslint-disable-next-line global-require
    const facade = require('./population-configuration');
    const view = facade && typeof facade.currentPopulationConfiguration === 'function'
      ? facade.currentPopulationConfiguration()
      : null;
    const assignment = view && view.assignment && typeof view.assignment === 'object' ? view.assignment : null;
    const ids = assignment && Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [];
    // A reader that sees ≤ 2 ids uses the FIRST and ignores the rest (version skew).
    return String(ids[0] || '').trim();
  } catch {
    return ''; // expected: an unreadable configuration is "no coordinator", never a fabricated anchor
  }
}

/**
 * The anchor: the COORDINATOR
 * when it is pairable, else the first pairable machine — the phone enters at the coordinator, which
 * is the machine that is actually always on.
 *
 *   1. `CTM_PHONE_ANCHOR` (an instanceId, through lib/env-flags.js) pins which pairable machine it
 *      is and still wins over the coordinator; empty — the shipped default — is automatic.
 *   2. With a coordinator that IS pairable (its own anchor-facts carries a public url), that machine
 *      is the anchor, even when another machine sorts first.
 *   3. Otherwise `pairable[0]` — today's rule, unchanged — and, because a coordinator IS
 *      assigned but has no public path, the anchor says why: `reason: 'coordinator_not_public'`,
 *      which the Machines page shows as the coordinator card's setup prompt.
 *
 * @param {Array<{machine:object, facts:object}>} pairable
 * @param {{coordinatorId?: string}} [options] the population assignment's primary (`coordinatorIds[0]`)
 * @returns {null|{machine:object, facts:object,
 *   reason:'override'|'coordinator'|'first_public'|'coordinator_not_public'}}
 */
function _anchorFrom(pairable, options = {}) {
  const entries = Array.isArray(pairable) ? pairable : [];
  const coordinatorId = String((options && options.coordinatorId) || '').trim();
  const override = String(strFlag('CTM_PHONE_ANCHOR', '') || '').trim();
  if (override) {
    const pinned = entries.find((entry) => entry.machine.instanceId === override) || null;
    return pinned ? { ...pinned, reason: 'override' } : null;
  }
  const first = entries[0] || null;
  if (!coordinatorId) return first ? { ...first, reason: 'first_public' } : null;
  const coordinator = entries.find((entry) => entry.machine.instanceId === coordinatorId) || null;
  if (coordinator) return { ...coordinator, reason: 'coordinator' };
  return first ? { ...first, reason: 'coordinator_not_public' } : null;
}

/** The anchor, resolved over the pairable list (unchanged result, one implementation). */
async function _resolveAnchor() {
  return _anchorFrom(await _pairableMachines(), { coordinatorId: _coordinatorId() });
}

/**
 * The pending list for ONE LOOPBACK machine — the local `GET /api/auth/pairing-requests`, read
 * once and projected once. A PEER machine is no longer read here: its queue is the budget's
 * already-paid answer, carried out of `_readAllMachines` for `buildPlan` to merge with the anchor.
 * The projection/grant helpers moved to lib/phone-access-read-budget.js (the file's line cap).
 *
 * @param {object} machine one `_machines()` row (channel `self`/`forward`, never `peer`/`none`)
 * @param {string} anchorId the resolved anchor's instanceId ('' when there is none)
 */
async function _pendingRequestsOn(machine, anchorId) {
  let response = null;
  try {
    response = await callOverChannel(machine, 'GET', PAIRING_REQUESTS_PATH);
  } catch (error) {
    _warn(`[phone-access] pairing requests over ${machine.channel} for ${machine.instanceId}: ${(error && error.message) || error}`);
    return [];
  }
  if (!response || response.status !== 200) return [];
  return readBudget.pendingFromRequests((response.json && response.json.requests) || [], machine, anchorId, undefined, _now());
}

/**
 * The `GET /api/phone-access/plan` body.
 *
 * Every machine's pairing read is named on its row — `pairingRead: 'ok' | 'unreachable'`
 * and, when it is unreachable, the code that says why. A machine this process cannot reach is LISTED,
 * never filtered out of the plan.
 *
 * @returns {Promise<{ok:true, anchor:object, machines:object[], pendingRequests:object[]}>}
 */
async function buildPlan() {
  const machines = _machines();
  const { pairable, states, memberRows } = await _readAllMachines();
  // The phone enters at the coordinator. Resolved once, from the cached population
  // assignment (no store read on this path), and handed to the ONE anchor rule.
  const coordinatorId = _coordinatorId();
  const resolved = _anchorFrom(pairable, { coordinatorId });
  const anchorMachine = resolved ? resolved.machine : null;
  const anchorId = anchorMachine ? anchorMachine.instanceId : '';
  const now = _now();

  // The reach-grant loop was SERIAL at 10 s per call, so N slow loopback machines cost
  // N × 10 s. It runs in PARALLEL now, each call keeping its own `callOverChannel` timeout.
  const rows = await Promise.all(machines.map(async (machine) => {
    const isAnchor = !!anchorId && machine.instanceId === anchorId;
    const state = states.get(machine.instanceId) || { pairingRead: 'unreachable', pairingReadCode: 'no_admin_channel' };
    const entry = {
      instanceId: machine.instanceId,
      name: machine.name,
      role: isAnchor ? 'anchor' : (machine.channel === 'self' ? 'self' : 'member'),
      channel: machine.channel,
      pairingRead: state.pairingRead,
      grantToAnchor: null,
    };
    // The code, field, `pairingReadSource` ('push'|'pull'|'last_good') and `asOf` ride through when stamped.
    for (const key of ['pairingReadCode', 'pairingReadField', 'pairingReadSource', 'asOf']) if (state[key]) entry[key] = state[key];
    if (machine.channel === 'none') {
      entry.reason = 'no_admin_channel';
    } else if (!isAnchor && machine.channel !== 'peer') {
      // The reach-grant state is a LOOPBACK read (`GET /api/reach/grants`), so it is only asked of a
      // loopback channel. A peer machine is deliberately not dialled here: `callOverChannel` is
      // loopback-only and the peer lane has exactly two ops, neither of which answers
      // reach grants — so its `grantToAnchor` stays null (the same "no live grant" state every
      // machine starts in) instead of reporting a channel refusal it never had.
      let response = null;
      try {
        response = await callOverChannel(machine, 'GET', REACH_GRANTS_PATH);
      } catch (error) {
        _warn(`[phone-access] grants over ${machine.channel} for ${machine.instanceId}: ${(error && error.message) || error}`);
        response = null;
      }
      if (!response) {
        entry.reason = 'unreachable';
      } else {
        entry.grantToAnchor = readBudget.grantToAnchor(response, anchorId, now);
      }
    }
    return entry;
  }));

  // `anchorReason`: stamped WHEN the anchor was chosen, alongside every field that was already here. `override`
  // / `coordinator` / `first_public` / `coordinator_not_public`; a coordinator that has no public
  // path still leaves `pairable[0]` the anchor (unchanged) and the plan says why, which is what the
  // Machines page turns into the coordinator card's setup prompt. With no anchor at all, the reason
  // is exactly the one `reason: 'no_anchor'` already carried — unless a coordinator IS assigned,
  // which is the same "its public path is missing" fact.
  const anchorReason = resolved ? resolved.reason : (coordinatorId ? 'coordinator_not_public' : undefined);
  const anchor = resolved
    ? {
      instanceId: resolved.facts.instanceId || anchorId,
      name: resolved.facts.name || (anchorMachine && anchorMachine.name) || '',
      publicUrls: resolved.facts.publicUrls,
      channel: anchorMachine.channel,
      ready: true,
      anchorReason,
    }
    : { instanceId: '', name: '', publicUrls: [], channel: 'none', ready: false, reason: 'no_anchor', anchorReason };

  // Every machine's queue, in parallel. A PEER member's rows are the budget's already-paid answer
  // (fresh or last-good); a LOOPBACK machine's are read here, once. A machine that cannot answer shows nothing.
  const pairableIds = new Set(pairable.map((entry) => entry.machine.instanceId));
  const pendingRequests = readBudget.mergePendingRequests(await Promise.all(machines.map((machine) => {
    const member = memberRows.get(machine.instanceId);
    if (member) {
      // The holder's `pending` IS this projection's output — MERGE it, never re-project it.
      return peer.mergePendingRows(member.rows, {
        instanceId: machine.instanceId, anchorId, machineName: member.name, nowMs: _now(), warn: _warn,
      }).rows;
    }
    if (machine.channel === 'peer' || !pairableIds.has(machine.instanceId)) return [];
    return _pendingRequestsOn(machine, anchorId);
  })));
  // The same value at the plan root too, so a consumer that does not descend into the anchor still
  // finds it ("the plan carries reason …"). Never a second truth: one local, two placements.
  return { ok: true, anchor, anchorReason, machines: rows, pendingRequests };
}

// ---------------------------------------------------------------------------------------------
// Approve
// ---------------------------------------------------------------------------------------------

function _failure(status, code) {
  return { ok: false, status, code };
}

/**
 * The refusal code a failed channel call reported (`{ok:false, error}` / `{code}`) — or the
 * fallback. This is a narrow gate on the way out: a code is echoed only when it is a short
 * identifier-shaped word, and never when it carries any of CTM's credential prefixes. A body that
 * answers with `ctmpool1_…`, a bearer, or a dotted token therefore degrades to the caller's own
 * fixed code instead of being copied into a result (and from there into a log or a UI).
 */
const SAFE_CODE_RE = /^[a-z][a-z0-9_]{0,47}$/;
const CREDENTIAL_PREFIXES = ['ctmreach1_', 'ctmattach1_', 'ctmpool1_', 'ctmdev1_', 'ctmsync1_', 'ctmowner1_', 'ctmstepup1_'];

function _errorCodeFrom(response, fallback) {
  const body = (response && response.json) || null;
  const code = body && (body.error || body.code || body.detail);
  const text = String(code || '').trim().toLowerCase();
  if (!SAFE_CODE_RE.test(text)) return fallback;
  if (CREDENTIAL_PREFIXES.some((prefix) => text.includes(prefix))) return fallback;
  if (text.includes('bearer')) return fallback;
  return text;
}

/** The one instanceId shape both decision paths accept (a non-empty string ≤ 200 chars). */
function _isInstanceId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_INSTANCE_ID_LENGTH;
}

/**
 * The machine a decision names: a `_machines()` row with an admin channel. `null` when nothing in
 * the registry answers to that instanceId — a machine the hub cannot reach is never a target
 * (it is also never a card in the dialog, since its queue is unreadable).
 */
function _targetMachine(instanceId) {
  return _machines().find((machine) => machine.instanceId === instanceId && machine.channel !== 'none') || null;
}

/**
 * The decision a machine HOLDS, taken AT that machine — `phone_access.decide` over the
 * same signed peer lane the read used (the holder is the only authority: nothing is copied).
 *
 * The op's own codes map onto the status vocabulary the local routes already answer with:
 * `request_unknown` is the 404 `request_not_found`, `request_expired` / `already_decided` are 409,
 * and anything else is the machine-level 502 the loopback path reports.
 *
 * The args are the LOOPBACK ROUTE'S OWN BODY, not a new spelling of it: the approve route posts
 * `{scopes: [...]}` to `/api/auth/pairing-requests/:id/approve`, so the op is handed the same
 * `scopes` array (the orchestrator's `read`/`drive` word mapped through `PAIRING_SCOPES`, exactly as
 * the loopback path does), and `reject` carries none — the mirror of the twenty lines below.
 *
 * @param {object} machine the peer row that holds the request
 * @param {{requestId:string, decision:'approve'|'reject', scope?:'read'|'drive', grantInstanceIds?:string[]}} request
 * @returns {Promise<{ok:boolean, status:number, results?:object[], code?:string}>}
 */
async function _decideOnPeer(machine, { requestId, decision, scope, grantInstanceIds }) {
  const outcome = await peer.decide({
    machine,
    requestId,
    decision,
    // The loopback approve route's own body, spelled the same way here (see PAIRING_SCOPES above).
    scopes: PAIRING_SCOPES[scope] || PAIRING_SCOPES.read,
    grantInstanceIds,
    selfInstanceId: _selfIdentity(_deps).instanceId,
    deps: _deps,
  });
  if (!outcome.ok) {
    _warn(`[phone-access] ${decision} over peer for ${machine.instanceId}: ${outcome.code}`);
    return _failure(outcome.status, outcome.code);
  }
  return { ok: true, status: outcome.status, results: outcome.results };
}

/**
 * The non-anchor approval: the request lives on a machine that is not the anchor, so the
 * approval happens THERE and nothing else does. No reach offer and no grant are minted — the phone
 * dials that machine's own public URL, and reach links are an anchor-only concept (path C).
 *
 * A PEER holder takes the same decision through `phone_access.decide` instead of the loopback
 * route; the include rule is identical, so a peer ruling is exactly as narrow as a loopback one.
 *
 * @returns {Promise<{ok:boolean, status:number, results?:object[], code?:string}>}
 */
async function _approveOnMachine(target, requestId, include, scope) {
  if (include.length > 0 && !(include.length === 1 && include[0] === target.instanceId)) {
    return _failure(400, 'invalid_request');
  }
  if (target.channel === 'peer') {
    return _decideOnPeer(target, { requestId, decision: 'approve', scope });
  }
  let approved = null;
  try {
    approved = await callOverChannel(target, 'POST',
      `${PAIRING_REQUESTS_PATH}/${encodeURIComponent(requestId)}/approve`,
      { scopes: [...PAIRING_SCOPES[scope]] });
  } catch (error) {
    _warn(`[phone-access] approve over ${target.channel} for ${target.instanceId}: ${(error && error.message) || error}`);
    return _failure(502, 'machine_unreachable');
  }
  if (!approved || approved.status !== 200 || (approved.json && approved.json.ok === false)) {
    const status = Number((approved && approved.status) || 0);
    if (status === 404) return _failure(404, 'request_not_found');
    return _failure(502, _errorCodeFrom(approved, 'machine_unreachable'));
  }
  return { ok: true, status: 200, results: [{ instanceId: target.instanceId, step: 'approve', ok: true }] };
}

/**
 * The `POST /api/phone-access/approve` route.
 *
 * (1) approve the request on the anchor; (2) for every included machine that has an admin channel
 * and no live grant to the anchor, mint a one-time code ON the anchor and hand it to the machine,
 * which mints itself a grant (path C). A failure in (2) never undoes (1); every result is
 * reported. No code, token or secret ever appears in a result.
 *
 * `instanceId` names the machine that HOLDS the request. Omitted — or the anchor's own id —
 * is exactly the path above, unchanged. Any other machine is approved on itself alone.
 *
 * @param {{requestId:string, instanceId?:string, include:string[], scope:'read'|'drive'}} input
 * @returns {Promise<{ok:boolean, status:number, results?:object[], code?:string}>}
 */
async function approve(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const requestId = source.requestId;
  const include = source.include;
  const scope = String(source.scope || '');
  const instanceId = source.instanceId;
  if (typeof requestId !== 'string' || !requestId || requestId.length > MAX_REQUEST_ID_LENGTH) {
    return _failure(400, 'invalid_request');
  }
  if (!SCOPES.includes(scope)) return _failure(400, 'invalid_scope');
  if (!Array.isArray(include) || include.length > MAX_INCLUDE_IDS
    || include.some((id) => typeof id !== 'string' || !id)) {
    return _failure(400, 'invalid_request');
  }
  if (instanceId !== undefined && !_isInstanceId(instanceId)) return _failure(400, 'invalid_request');

  const resolved = await _resolveAnchor();
  if (!resolved) return _failure(409, 'anchor_no_channel');
  const anchor = resolved.machine;
  const anchorId = resolved.facts.instanceId || anchor.instanceId;
  const publicUrl = resolved.facts.publicUrls[0] || '';

  // No instanceId at all, or the anchor's own — the request is the anchor's, so the path below
  // is exactly the one that shipped. Any other machine is approved on itself alone.
  const anchorTarget = instanceId === undefined || instanceId === anchorId || instanceId === anchor.instanceId;
  if (!anchorTarget) {
    const target = _targetMachine(instanceId);
    if (!target) return _failure(404, 'machine_unknown');
    return _approveOnMachine(target, requestId, include, scope);
  }

  // A peer-lane anchor takes (1) AND (2) at itself — one `phone_access.decide`
  // carries the include list, and the anchor runs the same reach-grant loop it would run for a
  // loopback caller. Nothing here can mint a code on it (`callOverChannel` is loopback-only), so
  // the fan-out cannot be run from this side at all; the anchor owns it, as the holder rule requires.
  if (anchor.channel === 'peer') {
    return _decideOnPeer(anchor, { requestId, decision: 'approve', scope, grantInstanceIds: include });
  }

  // (1) the pairing request, on the anchor.
  let approved = null;
  try {
    approved = await callOverChannel(anchor, 'POST',
      `${PAIRING_REQUESTS_PATH}/${encodeURIComponent(requestId)}/approve`,
      { scopes: [...PAIRING_SCOPES[scope]] });
  } catch (error) {
    _warn(`[phone-access] approve over ${anchor.channel}: ${(error && error.message) || error}`);
    return _failure(502, 'anchor_unreachable');
  }
  if (!approved || approved.status !== 200 || (approved.json && approved.json.ok === false)) {
    const status = Number((approved && approved.status) || 0);
    if (status === 404) return _failure(404, 'request_not_found');
    if (status >= 400 && status < 500) return _failure(status, _errorCodeFrom(approved, 'approve_failed'));
    return _failure(502, _errorCodeFrom(approved, 'anchor_unreachable'));
  }
  const results = [{ instanceId: anchorId, step: 'approve', ok: true }];
  results.push(...await _grantFanOut({ anchor, anchorId, publicUrl, include, scope }));
  return { ok: true, status: 200, results };
}

/**
 * Path C (2): one admin channel per included machine — mint a one-time code ON THE ANCHOR, hand
 * it to the machine, which mints itself a grant. Never mints for the anchor itself, never fails the
 * decision (a failure in (2) never undoes (1)), and never echoes a code.
 *
 * Shared by the two callers that legitimately run the anchor's fan-out: the loopback anchor path
 * above, and `decideLocal` — the machine that IS the anchor, running the approval the
 * `phone_access.decide` op asked it for (a peer-lane anchor owns its own fan-out, because the
 * caller cannot open a loopback channel to it at all).
 *
 * @param {{anchor:object, anchorId:string, publicUrl:string, include:string[], scope:'read'|'drive',
 *          machines?:object[], now?:number, deps?:object}} context `machines`/`now`/`deps` are the
 *          caller's own view (the route path passes nothing: the configured deps and clock).
 * @returns {Promise<object[]>} the `{instanceId, step:'grant', ok, code?}` rows, in `include` order
 */
async function _grantFanOut({ anchor, anchorId, publicUrl, include, scope, machines, now, deps }) {
  const results = [];
  const inventory = Array.isArray(machines) ? machines : _machines();
  const at = Number.isFinite(Number(now)) ? Number(now) : _now();
  for (const instanceId of include) {
    if (instanceId === anchorId) continue;
    const machine = inventory.find((entry) => entry.instanceId === instanceId) || null;
    if (!machine) {
      results.push({ instanceId, step: 'grant', ok: false, code: 'machine_unknown' });
      continue;
    }
    if (machine.channel === 'none') {
      results.push({ instanceId, step: 'grant', ok: false, code: 'no_admin_channel' });
      continue;
    }
    let existing = null;
    try {
      existing = await callOverChannel(machine, 'GET', REACH_GRANTS_PATH, null, deps);
    } catch (error) {
      _warnTo(_loggerFrom(deps), `[phone-access] grants over ${machine.channel} for ${instanceId}: ${(error && error.message) || error}`);
      results.push({ instanceId, step: 'grant', ok: false, code: 'unreachable' });
      continue;
    }
    if (!existing || existing.status !== 200) {
      results.push({ instanceId, step: 'grant', ok: false, code: _errorCodeFrom(existing, 'unreachable') });
      continue;
    }
    if (readBudget.grantToAnchor(existing, anchorId, at)) {
      results.push({ instanceId, step: 'grant', ok: true, code: 'already_granted' });
      continue;
    }
    // The one-time code is minted ON THE ANCHOR, used here, and never echoed.
    let offer = null;
    try {
      offer = await callOverChannel(anchor, 'POST', REACH_OFFERS_PATH, {}, deps);
    } catch (error) {
      _warnTo(_loggerFrom(deps), `[phone-access] offer over ${anchor.channel}: ${(error && error.message) || error}`);
      offer = null;
    }
    const code = offer && offer.status === 200 && offer.json ? String(offer.json.code || '') : '';
    if (!code) {
      results.push({ instanceId, step: 'grant', ok: false, code: _errorCodeFrom(offer, 'offer_failed') });
      continue;
    }
    const url = publicUrl || String((offer.json && offer.json.url) || '');
    let granted = null;
    try {
      granted = await callOverChannel(machine, 'POST', REACH_GRANTS_PATH, {
        url,
        code,
        scope,
        expiry: 'never',
      }, deps);
    } catch (error) {
      _warnTo(_loggerFrom(deps), `[phone-access] grant over ${machine.channel} for ${instanceId}: ${(error && error.message) || error}`);
      granted = null;
    }
    if (granted && granted.status === 200 && (!granted.json || granted.json.ok !== false)) {
      results.push({ instanceId, step: 'grant', ok: true });
    } else {
      results.push({ instanceId, step: 'grant', ok: false, code: _errorCodeFrom(granted, 'grant_failed') });
    }
  }
  return results;
}

// ---------------------------------------------------------------------------------------------
// Reject
// ---------------------------------------------------------------------------------------------

/**
 * The `POST /api/phone-access/reject` route: the phone's request is declined ON THE MACHINE THAT
 * HOLDS IT, over that machine's admin channel (`callOverChannel`). The hub keeps no copy of the
 * decision and offers no reach code — rejecting is the mirror of the non-anchor approval, and
 * the box stays the only credential authority (RFC 8628's approve-or-deny).
 *
 * The anchor and this machine itself are ordinary targets here: every pairable machine has a queue,
 * and each one has to be answerable where the phone opened it. A PEER holder is declined through
 * `phone_access.decide`, the same op the approval uses.
 *
 * @param {{requestId:string, instanceId:string}} input
 * @returns {Promise<{ok:boolean, status:number, code?:string}>}
 */
async function reject(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const requestId = source.requestId;
  const instanceId = source.instanceId;
  if (typeof requestId !== 'string' || !requestId || requestId.length > MAX_REQUEST_ID_LENGTH) {
    return _failure(400, 'invalid_request');
  }
  if (!_isInstanceId(instanceId)) return _failure(400, 'invalid_request');
  const target = _targetMachine(instanceId);
  if (!target) return _failure(404, 'machine_unknown');

  if (target.channel === 'peer') {
    const decided = await _decideOnPeer(target, { requestId, decision: 'reject' });
    return decided.ok ? { ok: true, status: 200 } : { ok: false, status: decided.status, code: decided.code };
  }

  let response = null;
  try {
    response = await callOverChannel(target, 'POST',
      `${PAIRING_REQUESTS_PATH}/${encodeURIComponent(requestId)}/reject`, {});
  } catch (error) {
    _warn(`[phone-access] reject over ${target.channel} for ${instanceId}: ${(error && error.message) || error}`);
    return _failure(502, 'machine_unreachable');
  }
  if (!response || response.status !== 200 || (response.json && response.json.ok === false)) {
    if (Number((response && response.status) || 0) === 404) return _failure(404, 'request_not_found');
    return _failure(502, _errorCodeFrom(response, 'machine_unreachable'));
  }
  return { ok: true, status: 200 };
}

// ---------------------------------------------------------------------------------------------
// The two bridge ops
// ---------------------------------------------------------------------------------------------

/**
 * THIS machine's own anchor-facts — the ONE computation behind both `GET /api/phone-access/anchor-facts`
 * (lib/api/phone-access.js, which now calls straight into here rather than repeating it) and the
 * `phone_access.pending` op. Every machine answers with its own; nothing is ever copied.
 *
 * Never throws: an unreadable publicUrls or a failed health probe is warned about and the field
 * degrades to its empty value, exactly as the routed handler always behaved.
 *
 * @param {object} [deps] an explicit dep set; omitted, the configured one
 * @returns {Promise<{instanceId:string, name:string, publicUrls:string[], pairable:boolean}>}
 */
async function selfAnchorFacts(deps) {
  const opDeps = _opDeps(deps);
  const logger = _loggerFrom(deps);
  const identity = _selfIdentity(opDeps);
  let publicUrlList = [];
  try {
    publicUrlList = opDeps.publicUrls() || [];
  } catch (error) {
    _warnTo(logger, `[phone-access] publicUrls failed: ${(error && error.message) || error}`);
  }
  let pairable = false;
  try {
    const health = await opDeps.probeMemdaHealth();
    pairable = !!(health && health.pairable === true);
  } catch (error) {
    _warnTo(logger, `[phone-access] health probe failed: ${(error && error.message) || error}`);
  }
  return {
    instanceId: identity.instanceId,
    name: identity.name,
    publicUrls: Array.isArray(publicUrlList) ? publicUrlList.filter((url) => typeof url === 'string' && url) : [],
    pairable,
  };
}

/**
 * The newest rows this machine holds, resolved ones included — the by-id peek the store itself does
 * not offer (lib/mobile-auth-store.js exposes only `listPairingRequests`). Never throws: a store that
 * cannot answer is an empty queue, reported. Read through the store's REQUEST-PATH reader (the
 * declared read-pool op), because this peek answers inside the `/api/hub-bridge/peer` request zone.
 */
async function _peekPairingRows(store, db, deps) {
  try {
    const rows = await store.readPairingRequestsForRequestPath({ db, dbModule: deps && deps.dbModule, limit: PAIRING_PEEK_LIMIT, includeResolved: true, offthreadRead: deps && deps.offthreadRead });
    return Array.isArray(rows) ? rows : [];
  } catch (error) {
    if (_peekWarnAt + 60_000 <= _nowFrom(deps)) { _peekWarnAt = _nowFrom(deps); _warnTo(_loggerFrom(deps), `[phone-access] pairing peek failed: ${(error && error.message) || error}`); }
    return [];
  }
}

/** One row by request id out of the peek, or null. */
async function _peekPairingRow(store, db, requestId, deps) {
  const rows = await _peekPairingRows(store, db, deps);
  return rows.find((row) => row && String(row.id || '') === requestId) || null;
}

/**
 * The "its own pending list" semantics — `_pendingRequestsOn(self)`: this machine's OWN queue, read
 * in process through the one `readBudget.pendingFromRequests` projection every other channel also uses, so a
 * local row and a peer-read row are the same shape down to `isAnchor`.
 *
 * `isAnchor` is always false here: the op answers "what does THIS machine hold", not "where does the
 * phone enter". The caller that merges the lists stamps its own anchor, which is the only machine
 * that can know.
 *
 * @param {object} [deps] an explicit dep set; omitted, the configured one
 * @returns {Promise<object[]>} the public `plan.pendingRequests[]` rows for this machine
 */
async function pendingOnSelf(deps) {
  const opDeps = _opDeps(deps);
  const identity = _selfIdentity(opDeps);
  const rows = await _peekPairingRows(_storeFrom(opDeps), _dbFrom(opDeps), opDeps);
  return readBudget.pendingFromRequests(rows, { instanceId: identity.instanceId, name: identity.name }, '', identity.name, _nowFrom(opDeps));
}

/** The scopes a decide call carries: the caller's own, else the phone's read-only default. */
function _scopesFrom(value) {
  if (!Array.isArray(value) || value.length === 0) return [...PAIRING_SCOPES.read];
  const scopes = value.filter((scope) => typeof scope === 'string' && scope);
  return scopes.length ? scopes : [...PAIRING_SCOPES.read];
}

/**
 * The `phone_access.decide` op body: the SAME store mutation the local approve/reject routes perform
 * (`lib/mobile-auth-api.js` → `lib/mobile-auth-store.js`'s `approvePairingRequest` /
 * `rejectPairingRequest`, on the raw db handle `db.getDb()`), run IN PROCESS against this machine's
 * own queue — the request is never copied off the machine that holds it, and the decision is
 * taken here because here is the only authority.
 *
 * The op's three codes are answered from the row itself, BEFORE the mutation: the store's own throws
 * cannot express them all (`approvePairingRequest` is idempotent on an approved row and
 * `rejectPairingRequest` is a silent no-op on one, so neither would say `already_decided`).
 *
 * On approve with `grantInstanceIds`, the anchor's reach-grant fan-out runs HERE, through the one
 * `_grantFanOut` the loopback anchor path also uses — a caller cannot run it for a peer anchor,
 * because `callOverChannel` is loopback-only.
 *
 * @param {{requestId:string, decision:'approve'|'reject', scopes?:string[], grantInstanceIds?:string[]}} args
 * @param {object} [deps] an explicit dep set; omitted, the configured one
 * @returns {Promise<{ok:true, decision:string, requestId:string, results?:object[]}|{ok:false, code:string}>}
 */
async function decideLocal(args, deps) {
  const source = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const requestId = typeof source.requestId === 'string' ? source.requestId : '';
  const decision = String(source.decision || '');
  if (!requestId || requestId.length > MAX_REQUEST_ID_LENGTH) throw _namedCodeError('invalid_request');
  if (decision !== 'approve' && decision !== 'reject') throw _namedCodeError('invalid_request');

  const opDeps = _opDeps(deps);
  const store = _storeFrom(opDeps);
  const db = _dbFrom(opDeps);
  const at = _nowFrom(opDeps);
  const row = await _peekPairingRow(store, db, requestId, opDeps);
  if (!row) return { ok: false, code: 'request_unknown' };
  if (row.approved_at != null || row.rejected_at != null) return { ok: false, code: 'already_decided' };
  const expiresAt = Number(row.expires_at) || 0;
  if (expiresAt && expiresAt <= at) return { ok: false, code: 'request_expired' };

  const identity = _selfIdentity(opDeps);
  // The decision is attributed to the machine that took it, so the row says which machine handled the decision.
  const decisionBy = `phone-access:${identity.instanceId || 'unknown'}`;
  const scopes = _scopesFrom(source.scopes);
  try {
    if (decision === 'approve') {
      await store.approvePairingRequest(db, requestId, { decisionBy, scopes });
    } else {
      await store.rejectPairingRequest(db, requestId, { decisionBy });
    }
  } catch (error) {
    // The store's own codes, mapped onto the op's: a row that moved between the peek and the write is
    // exactly the race the codes exist to name.
    const code = String((error && error.message) || '');
    if (code === 'pairing_request_not_found') return { ok: false, code: 'request_unknown' };
    if (code === 'pairing_request_expired') return { ok: false, code: 'request_expired' };
    if (code === 'pairing_request_rejected') return { ok: false, code: 'already_decided' };
    throw _namedCodeError('store_unavailable');
  }

  const results = [{ instanceId: identity.instanceId, step: decision, ok: true }];
  const include = Array.isArray(source.grantInstanceIds) ? source.grantInstanceIds.filter((id) => typeof id === 'string' && id) : [];
  if (decision === 'approve' && include.length > 0) {
    const facts = await selfAnchorFacts(deps);
    results.push(...await _grantFanOut({
      anchor: { instanceId: identity.instanceId, name: identity.name, url: '', channel: 'self' },
      anchorId: identity.instanceId,
      publicUrl: facts.publicUrls[0] || '',
      include: include.slice(0, MAX_INCLUDE_IDS),
      scope: scopes.includes('respond') ? 'drive' : 'read',
      machines: _machines(opDeps),
      now: at,
      deps: opDeps,
    }));
  }
  return { ok: true, decision, requestId, results };
}

/**
 * The owner's `never` is a MACHINE-level veto a `tier: 'none'` op must still honour, and
 * the dispatcher owns that half of the policy. Both op bodies call it BEFORE any read or mutation, so a
 * vetoed caller never learns even the queue length. @returns {Error|null} the refusal, or null.
 */
function _callerVeto(callCtx, op, args) {
  // eslint-disable-next-line global-require
  return require('./hub-bridge').callerVetoError(callCtx, op, args);
}

/**
 * The `phone_access.pending` op: this machine's own anchor-facts AND its own pending queue in ONE round
 * trip — which is what makes a peer-lane machine cost exactly one signed call per plan.
 *
 * @param {object} args the op frame's args: nothing is read, an object is all that is accepted
 * @param {object} [deps] an explicit dep set; omitted, the configured one
 * @param {object} [callCtx] the dispatcher's call context (`{machineInstanceId, callerSessionId, ...}`)
 */
async function pendingOp(args, deps, callCtx) {
  if (args !== undefined && args !== null && (typeof args !== 'object' || Array.isArray(args))) {
    throw _namedCodeError('invalid_request');
  }
  // Before ANY read: a vetoed caller learns nothing — not even this machine's facts or queue size.
  const veto = _callerVeto(callCtx, PEER_PENDING_OP, args);
  if (veto) throw veto;
  const facts = await selfAnchorFacts(deps);
  const pending = await pendingOnSelf(deps);
  return { ok: true, ...facts, pending };
}

/**
 * The `phone_access.decide` op. A refusal is thrown with its code, which is the bridge lane's refusal
 * convention (`runLocalOp` turns it into `{ok:false, error:{code}}`).
 *
 * @param {object} args `{requestId, decision, scopes?, grantInstanceIds?}`
 * @param {object} [deps] an explicit dep set; omitted, the configured one
 * @param {object} [callCtx] the dispatcher's call context (`{machineInstanceId, callerSessionId, ...}`)
 */
async function decideOp(args, deps, callCtx) {
  // Before ANY mutation: the owner's veto outranks the decision.
  const veto = _callerVeto(callCtx, PEER_DECIDE_OP, args);
  if (veto) throw veto;
  const outcome = await decideLocal(args, deps);
  if (!outcome.ok) throw _namedCodeError(outcome.code);
  return outcome;
}

/**
 * Put both ops on the bridge — `phone_access.pending` and `phone_access.decide`, both
 * MACHINE-SCOPED and both tier `none`.
 *
 * Why machine-scoped (lib/hub-bridge.js:632-640). A phone-access call is machine-originated: the
 * caller is a sibling box asking for a queue, and there is no owner SESSION on that box to own the
 * answer. `machineScoped: true` is the existing mechanism for exactly that — `handleRequest` skips its
 * caller-session ownership check and requires the link to name the authenticated machine instead, which
 * on this lane is the SIGNATURE-verified keyid (a current pool member, proved by
 * lib/api/hub-bridge-peer.js before any op lookup), PLUS the owner's veto, which the op bodies re-run
 * themselves (`_callerVeto`) because the tier gate below never runs for a `none` op.
 *
 * Why tier `none`, and not `read` / `exec`. The tier gate is a per-(machine, callerSession) GRANT
 * lookup (`_decide` -> lib/hub-bridge-access.js `decide`), and the two ways it can answer for a
 * machine-originated call are both wrong here:
 *   - with the shipped trust default (`ask`), it answers `hub_grant_required` and records a PENDING ask
 *     keyed on the synthetic session id `phone-access:<caller>` — an approval no owner surface can
 *     sensibly give, for a one-shot call that will never be retried by that "session";
 *   - with a pooled machine (`trust: 'pool'` + CTM_POOL_EASY, resolved to `always`) it answers
 *     `via:'trust'`, which is a MACHINE-level decision — the very thing tier `read`/`exec` on this op
 *     would be pretending not to be.
 * So the honest registration is `none`: the caller must be a signed, current pool member (already
 * enforced) and nothing else, exactly like `population.member_read` / `population.interest`
 * (lib/hub-bridge-population-ops.js), the existing machine-scoped precedent. The ops stay
 * NON-relayable (`RELAYABLE_OPS`, lib/hub-bridge.js), so the signed peer route is the only
 * cross-machine path to them; the local lane is this box's own loopback admin. Tier `none` must not
 * cost the owner their veto: each op body re-runs the MACHINE half of that same policy (`_callerVeto`)
 * before it reads or writes anything.
 *
 * `deps` is the caller's own dep bag, forwarded verbatim to `_opDeps`; the dispatcher's call context
 * rides along too — it is the ONLY place the caller's machine identity exists (never the body's).
 */
function registerBridgeOps(hubBridge, deps) {
  if (!hubBridge || typeof hubBridge.registerOp !== 'function') return;
  hubBridge.registerOp(PEER_PENDING_OP, {
    tier: 'none',
    machineScoped: true,
    run: (args, callCtx) => pendingOp(args, deps, callCtx),
  });
  hubBridge.registerOp(PEER_DECIDE_OP, {
    tier: 'none',
    machineScoped: true,
    run: (args, callCtx) => decideOp(args, deps, callCtx),
  });
}

/** Tests only: drop the injected deps, the peer warning ledger and the plan read budget. */
function _resetForTests() {
  _deps = null;
  _readBudget.reset();
  peer._resetForTests();
}

module.exports = {
  configure,
  channelFor,
  callOverChannel,
  buildPlan,
  approve,
  reject,
  // The two bridge ops, their bodies, and the shared anchor-facts computation behind
  // both the routed anchor-facts handler and `phone_access.pending`.
  registerBridgeOps,
  selfAnchorFacts,
  pendingOnSelf,
  decideLocal,
  pendingOp,
  decideOp,
  PEER_PENDING_OP,
  PEER_DECIDE_OP,
  PEER_READ_DEADLINE_MS,
  PLAN_READ_BUDGET_MS,
  PhoneAccessError,
  SCOPES,
  PAIRING_SCOPES,
  MAX_INCLUDE_IDS,
  MAX_REQUEST_ID_LENGTH,
  MAX_INSTANCE_ID_LENGTH,
  _resetForTests,
};
