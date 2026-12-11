'use strict';

// The SENDING half of the box-to-box DIRECT peer lane.
//
// A non-coordinator machine that wants `machine=<member>` reaches that member over the member's OWN
// published addresses — its pinned LAN https urls first, then a non-forward registry url, then its
// relay origins — with ONE signed POST /api/hub-bridge/peer (lib/api/hub-bridge-peer.js), and
// only falls back to the hub when every candidate failed BEFORE the request was written.
//
// THREE RULES, and nothing else:
//
//   NEVER REPLAY AFTER THE WIRE. A failure that proves the
//       request never reached the peer — a connect-phase error code, a positive LAN connect deadline
//       abort, or one of the route's own pre-dispatch refusals (401/403/404/409/413) — moves on to
//       the NEXT candidate. Every other failure (ECONNRESET, a socket hang up, a timeout after
//       connect, a 5xx, an unreadable body) is FINAL and answers `outcome_unknown`, because the
//       command may have run on the peer. `peerCall` itself never throws.
//   DIAL ONLY WHAT THE ROW ADVERTISES. Candidates come from the row's own `lanTls.urls`,
//       `url`/`urls` and `peer.relayOrigins`; a copied hub forward (`http://x.localhost:3556`) is
//       never a candidate, and every https LAN dial is pinned by lib/peer-transport.js `peerFetch`
//       against the row's `lanTls.fingerprint`.
//   NEGATIVE CACHE. A candidate that failed before the wire is skipped for
//       NEGATIVE_TTL_MS, then retried — so a dead LAN address costs one pinned-handshake deadline per
//       minute, not one per call.
//
// A row that publishes a LAN pin but no `peer.memberKey` yet (the two-boxes-without-a-hub
// case) learns the key over that same pinned LAN channel from the member's OWN manifest — the one
// channel allowed to pin a key — and persists it through the owner-proxied `upsertMachineRow`
// with `{ peerSource: 'manifest' }`, at most once per target per NEGATIVE_TTL_MS.

const crypto = require('node:crypto');

// The
// ONE dial-list ordering, shared with the probe sweep, the hub control link and the pool uplink.
// `_isLoopbackHostname` MOVED there (it is imported back below) so there is no second copy.
const { memberDialCandidates, applicationDialCandidates, linkOnlyRow, linkedRow, normalizeReachMark, _isLoopbackHostname } = require('./member-dial-candidates');
// Prove an origin is served by the id it claims before trusting a manifest read from it.
const { verifyOriginIdentity, verifyLanKeyProof } = require('./peer-identity');
// The ONE bound for a display-only title, shared with the receiving route
// (`lib/api/hub-bridge-peer.js`). It is a LEAF (lib dependency-lint: no lib cycle), so this edge is safe.
const { boundTitle } = require('./hub-bridge-grant-hygiene');

// The pin block an OBSERVED
// manifest read is allowed to persist. This is the CANONICAL rule, imported — not a copy:
// `lib/population-directory.js` exports `normalizeLanTlsBlock` for exactly this reader, and
// `hub-bridge-peer.js -> population-directory.js` is an acyclic edge the
// dependency lint accepts. The block is a lowercase 64-hex SHA-256 DER digest plus the https dial urls
// it was published for, bounded; `db/parts/14-record-sync.js` `#_normalizeLanTls` re-checks the same
// shape on the way into the store. `null` (never `{}`) is the "no pin" answer, so `observed || row.lanTls`
// can never read to the store as "erase the pin you hold"; the store's CASE guard is the second,
// independent backstop.
//
// The probe sweep (`lib/machine-registry/parts/01-probe-agent.js`) applies the same rule from a local
// copy, because that module CANNOT require `lib/population-directory.js` — it would close the
// `db.js -> lib/machine-registry.js -> lib/population-directory.js -> lib/instance-identity-access.js ->
// db.js` cycle the lint refuses. Its comment names this file back.
const { normalizeLanTlsBlock } = require('./population-directory');
// The machine-successor re-key needs
// the hub-bridge TRUST file renamed with the row. This module already owns that file's reader/writer
// pairing in lib/hub-bridge-access.js (which requires no module that reaches this one), so the one
// rename binding below reads through it — the machine-successor module itself never requires it (a
// `lib/**` cycle the dependency lint refuses).
const { readTrust, writeTrust } = require('./hub-bridge-access');

// The per-candidate negative cache window — a candidate that failed before the wire is
// skipped for this long, then retried.
//
// There is deliberately NO LAN connect deadline of this module's own (lead review): a
// timer here cannot tell "the socket never connected" (pre-wire, safe to fall through) from "the
// request went out and the peer is still working" (post-wire, falling through could run the op
// twice), because lib/peer-transport.js exposes a fetch-shaped promise and nothing else. The pinned
// dial already has its own PRE-secureConnect deadline — `machine_tls_handshake_timeout` (its fixed
// `PIN_HANDSHAKE_TIMEOUT_MS`, 10 s) or, `machine_connect_deadline` when this module hands it
// the remaining budget (`connectBudgetMs`) — either fires before one HTTP byte is written, so a
// black-holed LAN address is bounded there and classified pre-wire below.
const NEGATIVE_TTL_MS = 60000;

// The route the peer lane posts to, and the identity probe reads.
const PEER_PATH = '/api/hub-bridge/peer';
const MANIFEST_PATH = '/api/instance/manifest';
const BRIDGE_VERSION = 1;

// (lib/hub-bridge-box.js MAX_DEADLINE_MS): exec 120 s + the Memda client's 2 s grace. Spelled
// out here rather than required from that module — it requires THIS one for its peer dep, so a
// require back would open a lib cycle (the dependency lint's `cycleScope` ceiling is 0).
const DEFAULT_DEADLINE_MS = 30000;
const BOX_MAX_DEADLINE_MS = 122000;
// The grace added on top of the caller's budget: the peer's own clamp is applied there, and
// a reply that arrives one scheduling tick late must still settle this call.
const DEADLINE_GRACE_MS = 2000;

// The abort reason this module mints for the call's OWN total deadline. It can expire after the
// request was written, so it is always POST-WIRE.
const TOTAL_DEADLINE_ABORT_CODE = 'peer_deadline';

// The connect-phase codes and the route's own pre-dispatch refusals
// are the SHARED dial-outcome table, not a local set. `PRE_WIRE_CODES` is the union of what this
// module used to carry plus the connect(2) errnos `EHOSTDOWN`/`ENETDOWN`/`EADDRNOTAVAIL`, so a
// stale LAN address falls through to the next candidate and the relay on the same call instead of
// ending the walk as `outcome_unknown`. The lib/peer-transport.js codes are its pre-write refusals: a
// missing/mismatching pin and a plaintext dial carrying a credential are refused before one HTTP byte
// is written; `machine_tls_handshake_timeout` is the pinned handshake's own idle
// deadline, which fires before the request is written; `machine_connect_deadline` is the bounded
// connect phase. All are PRE-WIRE by construction: falling through to the next candidate (and then the
// relay) can never run an op twice.
const { dialErrorCode, classifyDialError, classifyDialStatus } = require('./dial-outcome');

// The dial list is bounded like every other peer advertisement in this family (RELAY_ORIGINS_MAX = 4
// in lib/peer-identity.js), so a hostile row can never turn one call into an unbounded fan-out.
const CANDIDATES_MAX = 8;
const MANIFEST_MAX_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------------------------
// module state (candidates' health, the refresh windows) — process state, like every other
// cache in this family: it dies with the process.
// ---------------------------------------------------------------------------------------------

// instanceId -> { instanceId, displayName, keyPinned, candidates: Map<url, {kind,url,lastOkAt,lastError,skipUntil}> }
const _targets = new Map();
// instanceId -> the ms at which this lane last probed this target's manifest.
const _keyRefreshedAt = new Map();

function _resetForTests() {
  _targets.clear();
  _keyRefreshedAt.clear();
}

function _nowMs(d) {
  const value = Number(typeof d.now === 'function' ? d.now() : Date.now());
  return Number.isFinite(value) ? value : Date.now();
}

function _text(value, max = 400) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function _targetState(instanceId, displayName) {
  const id = _text(instanceId, 160);
  let state = _targets.get(id);
  if (!state) {
    state = { instanceId: id, displayName: _text(displayName, 200), keyPinned: false, candidates: new Map() };
    _targets.set(id, state);
  }
  if (displayName) state.displayName = _text(displayName, 200);
  return state;
}

function _candidateState(state, candidate) {
  let entry = state.candidates.get(candidate.url);
  if (!entry) {
    entry = { kind: candidate.kind, url: candidate.url, lastOkAt: 0, lastError: '', skipUntil: 0 };
    state.candidates.set(candidate.url, entry);
  }
  return entry;
}

/** Read-only snapshot for status(): one row per target this process has tried. */
function peerStatus() {
  return [..._targets.values()].map((state) => ({
    instanceId: state.instanceId,
    displayName: state.displayName,
    keyPinned: state.keyPinned === true,
    candidates: [...state.candidates.values()].map((entry) => ({
      kind: entry.kind,
      url: entry.url,
      lastOkAt: Number(entry.lastOkAt) || 0,
      lastError: String(entry.lastError || ''),
      skipUntil: Number(entry.skipUntil) || 0,
    })),
  }));
}

// ---------------------------------------------------------------------------------------------
// The candidate list (pure)
// ---------------------------------------------------------------------------------------------

// A loopback host is never a peer address. The predicate is the ONE spelling in
// lib/member-dial-candidates.js (`_isLoopbackHostname`, imported above) — this module keeps no copy.

function _parseHttpUrl(value) {
  const raw = _text(value, 1000).replace(/\/+$/, '');
  if (!raw) return null;
  let parsed = null;
  try {
    parsed = new URL(raw);
  } catch {
    return null; // expected: a malformed row url is not a dial target
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return { url: raw, hostname: parsed.hostname, origin: `${parsed.protocol}//${parsed.host}`.toLowerCase() };
}

function _block(value) {
  return value && typeof value === 'object' ? value : null;
}

/**
 * The candidates for one target row, in dial order — `lan` (the row's pinned LAN https urls),
 * `row` (its own non-loopback url(s)) then `relay` (its advertised relay origins, and ONLY when the
 * row has no pinned LAN url — a pinned row dials its LAN url, and the relay origin stays a
 * tunnel via; the relay is this self-authenticating route's bootstrap for a pin-less row).
 * Pure: no state, no clock, no I/O. `[]` when the row carries no `peer.memberKey` — a machine with no
 * pinned key has no peer lane at all, and this is what gives it one.
 *
 * @param {object} row a machine row (db shape or roster member shape)
 * @returns {Array<{kind:'lan'|'other'|'relay', url:string}>}
 */
function peerCandidates(row) {
  const target = _block(row);
  const peer = target ? _block(target.peer) : null;
  if (!target || !peer || !_text(peer.memberKey, 200)) return [];
  // The ordering is
  // lib/member-dial-candidates.js's application list — the ONE dial for member traffic. A row with a
  // pinned LAN url dials only that (through `peerFetch`, which races the LAN against the tunnel, so a
  // relay origin is a tunnel VIA, never the application endpoint); a relay origin survives only as the
  // bootstrap for a row with NO pin, on this self-authenticating route — hence the explicit
  // `bootstrap:true` (its default is false). This lane keeps its `peer.memberKey` precondition
  // (above) and its own kinds `lan`|`other`|`relay` — a loopback forward is never a peer address here
  // (the probe sweep and the uplink may still dial one LAST), and an alias is never a peer address.
  return applicationDialCandidates(target, { bootstrap: true })
    .filter((candidate) => candidate.kind === 'lan' || candidate.kind === 'other' || candidate.kind === 'relay')
    .slice(0, CANDIDATES_MAX);
}

// ---------------------------------------------------------------------------------------------
// failure classification
// ---------------------------------------------------------------------------------------------

function _abortError(code) {
  return Object.assign(new Error(code), { code });
}

/**
 * One deadline for one dial, armed by `AbortSignal.timeout` — the same "no setTimeout site of our
 * own" shape lib/hub-bridge-demand.js `_deadlineSignal` uses (a raw timer in a lib module is a
 * registered stabilization surface; this is not). The abort reason is this module's own code, so the
 * rejection below can classify it (the TOTAL deadline is post-wire). The returned release detaches
 * the listener, so a dial that already settled can never be aborted afterwards.
 *
 * @returns {() => void} release
 */
function _armDeadline(controller, ms, code) {
  const timer = AbortSignal.timeout(Math.max(1, Math.floor(Number(ms) || 1)));
  const onAbort = () => {
    try {
      controller.abort(_abortError(code));
    } catch {
      // expected: an already-aborted controller is fine — the first reason wins
    }
  };
  timer.addEventListener('abort', onAbort, { once: true });
  return () => {
    try {
      timer.removeEventListener('abort', onAbort);
    } catch {
      // expected: nothing left to detach
    }
  };
}

/**
 * Does this rejection prove the request never reached the peer's handler? Its code when
 * `classifyDialError` says pre-wire, else '' (post-wire — the walk is final).
 */
function _preWireErrorCode(error) {
  return classifyDialError(error) === 'pre_wire' ? dialErrorCode(error) : '';
}

function _outcomeUnknown(url) {
  return {
    ok: false,
    error: {
      code: 'outcome_unknown',
      message: `the request reached ${url}; the command may have run`,
      preWire: false,
    },
  };
}

/**
 * The
 * lane's PRE-WIRE refusal — the dial never reached the peer's handler. `code` is the caller's own
 * CLASSIFICATION of WHY the walk produced no dial (`peer_no_key` | `peer_no_candidate` |
 * `peer_dial_failed`); the literal `peer_unreachable` is reserved for the one genuinely unclassified
 * refusal (peerCall's own `catch`), so an operator can tell the three cases apart instead of reading
 * one code for every failure. This changes ONLY the reported code string: admission, signature
 * verification, candidate selection and the retry/skip walk are untouched.
 */
function _unreachable(name, attempts, code) {
  const detail = attempts.map((attempt) => `${attempt.kind} ${attempt.url} → ${attempt.code}`).join('; ');
  return {
    ok: false,
    error: {
      code,
      message: `${name} is not reachable directly: ${detail}`,
      candidates: attempts.map((attempt) => ({ kind: attempt.kind, url: attempt.url, code: attempt.code })),
      preWire: true,
    },
  };
}

function _targetName(row) {
  return _text(row.displayName, 200) || _text(row.instanceId, 160) || 'the target machine';
}

// ---------------------------------------------------------------------------------------------
// production deps (every one lazy, so a unit test that injects its own never loads a store)
// ---------------------------------------------------------------------------------------------

const DEFAULT_DEPS = {
  /** The ONE dial helper — it enforces the row's LAN pin (lib/peer-transport.js). */
  peerFetch: (url, init, options) => require('./peer-transport').peerFetch(url, init, options),
  /** The RFC 9421 subset this lane signs with (lib/peer-identity.js). */
  signRequest: (...args) => require('./peer-identity').signRequest(...args),
  /** This machine's own instance id, the signature's `keyid` (the receiver resolves the key from it). */
  selfInstanceId: () => {
    try {
      return String(require('./instance-identity-access').getCachedInstanceId() || '');
    } catch {
      return ''; // expected: an unready identity signs with an empty keyid — refused, never trusted
    }
  },
  /**
   * The pool bearer the peer route admits (lib/api/hub-bridge-peer.js `_refuseNonPeer` accepts exactly
   * the secret this machine is CURRENTLY rotating on): the pool module's own accessor, the same value
   * lib/remote-machine-create.js `buildPeerControlHeaders` sends to a pool member.
   */
  poolBearer: () => {
    try {
      const pool = require('./machine-pool').getMachinePool();
      return pool && typeof pool.hasPool === 'function' && pool.hasPool() ? String(pool.token() || '') : '';
    } catch {
      return ''; // expected: no pool store in this process ⇒ the dial goes out unadmitted (pre-wire 403)
    }
  },
  /**
   * The owner-proxied write that pins a key learned from the member's OWN manifest. The db
   * owner proxy is the handle every serving-thread module uses (lib/api/hub-bridge-peer.js reads its
   * rows the same way) — a bare `require('../db')` would hand this thread the raw writer.
   */
  upsertMachineRow: (row, opts) => require('../db-owner-client').upsertMachineRow(row, opts),
  randomUUID: () => crypto.randomUUID(),
  now: () => Date.now(),
  /**
   * The identity proof a relay origin must pass before this lane reads that
   * member's manifest from it. lib/peer-identity.js `verifyOriginIdentity` in production; injected in a
   * test so the refresh can be driven without a network.
   */
  verifyOriginIdentity: (origin, expectedId, opts) => require('./peer-identity').verifyOriginIdentity(origin, expectedId, opts),
};

function _d(deps) {
  return deps && typeof deps === 'object' ? { ...DEFAULT_DEPS, ...deps } : DEFAULT_DEPS;
}

async function _call(d, name, ...args) {
  const fn = d[name];
  if (typeof fn !== 'function') return null;
  try {
    return await fn(...args);
  } catch {
    return null; // expected: a dep fault is "no value" — every caller below has a safe fallback
  }
}

// ---------------------------------------------------------------------------------------------
// Learn a member's key over its pinned LAN channel
// ---------------------------------------------------------------------------------------------

/** The row's pinned LAN https urls (the only channel a key can be learned on). */
function _lanUrls(row) {
  const lanTls = _block(row.lanTls);
  if (!lanTls || !_text(lanTls.fingerprint, 128)) return [];
  const out = [];
  for (const url of Array.isArray(lanTls.urls) ? lanTls.urls : []) {
    const parsed = _parseHttpUrl(url);
    if (parsed && /^https:\/\//i.test(parsed.url)) out.push(parsed.url);
  }
  return out;
}

function _hasKey(row) {
  const peer = _block(row.peer);
  return !!(peer && _text(peer.memberKey, 200));
}

/** Does this row have a pinned LAN channel but no key yet? Exported for the box lane's guard. */
function peerKeyRefreshable(row) {
  const target = _block(row);
  if (!target || _hasKey(target)) return false;
  return _lanUrls(target).length > 0;
}

/**
 * Read the member's OWN manifest over its pinned LAN url and pin the `peer` block it carries —
 * the one channel allowed to replace a stored key, and the reason two boxes can learn each other's
 * keys with the hub never restarted. At most once per target per NEGATIVE_TTL_MS, and never fatal: an
 * unreadable manifest simply leaves the row without a key (the caller then falls through).
 *
 * The manifest's `instanceId` must be the target's — otherwise the document is not evidence about
 * this machine (the same identity rule lib/hub-bridge-demand.js `verifyTargetIdentity` applies).
 *
 * @returns {Promise<object|null>} the row with its `peer` block, or null
 */
async function _refreshKeyFromManifest(row, d) {
  const instanceId = _text(row.instanceId, 160);
  // The pinned LAN urls are identity-proven by their pin; the row's OWN relay
  // origins may now carry the manifest too, but ONLY after the proof shows each is this member's — an
  // unverified origin could pin a wrong key. A relay origin that fails the proof is skipped.
  const lanUrls = _lanUrls(row);
  const relayUrls = memberDialCandidates(row)
    .filter((candidate) => candidate.kind === 'relay')
    .map((candidate) => candidate.url);
  if (!instanceId || (!lanUrls.length && !relayUrls.length)) return null;
  const now = _nowMs(d);
  const last = Number(_keyRefreshedAt.get(instanceId)) || 0;
  if (last && now - last < NEGATIVE_TTL_MS) return null;
  _keyRefreshedAt.set(instanceId, now);
  const bearer = _text(await _call(d, 'poolBearer'), 1000);
  const urls = [...lanUrls];
  for (const relayUrl of relayUrls) {
    const verdict = await _call(d, 'verifyOriginIdentity', relayUrl, instanceId);
    if (verdict && verdict.ok === true) urls.push(relayUrl);
  }
  for (const url of urls) {
    const res = await _call(d, 'peerFetch', `${url}${MANIFEST_PATH}`, {
      method: 'GET',
      redirect: 'error',
      headers: {
        accept: 'application/json',
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
    }, { row });
    if (!res || res.ok !== true) continue;
    let manifest = null;
    let text = '';
    try {
      text = await res.text();
    } catch {
      continue; // expected: an unreadable manifest is not evidence about this member
    }
    if (Buffer.byteLength(String(text || ''), 'utf8') > MANIFEST_MAX_BYTES) continue;
    try {
      manifest = JSON.parse(text);
    } catch {
      continue; // expected: an unparsable manifest is not evidence about this member
    }
    if (!manifest || typeof manifest !== 'object' || _text(manifest.instanceId, 160) !== instanceId) continue;
    const peer = _block(manifest.peer);
    const memberKey = _text(peer && peer.memberKey, 200);
    if (!memberKey) continue;
    const relayOrigins = (Array.isArray(peer.relayOrigins) ? peer.relayOrigins : [])
      .map((origin) => _text(origin, 200))
      .filter(Boolean)
      .slice(0, 4);
    // The manifest is how the hub
    // learns a member's encryption key, so carry the pair through this field-by-field rebuild — both
    // fields or neither, so a manifest without one stores the earlier two-field block exactly.
    const encKey = _text(peer.encKey, 200);
    const encKeySig = _text(peer.encKeySig, 200);
    // The manifest's link-only mark rides the block too, or this write-back would erase it.
    const reachMark = normalizeReachMark(manifest.executionHost && manifest.executionHost.reach);
    const peerBlock = { memberKey, relayOrigins, ...(encKey && encKeySig ? { encKey, encKeySig } : {}), ...(reachMark ? { reach: reachMark } : {}) };
    // The manifest this read just PROVED is `instanceId`'s (the identity
    // check above) is also the one channel that can hand us the machine's LAN pin. Persist the pin
    // the manifest carries, falling back to the stored row value: `manifest.lanTls` is what today
    // never reached a reader, so a member whose coordinator publishes a pin learns it the
    // first time ANY route reaches its manifest.
    const observedLanTls = normalizeLanTlsBlock(manifest.lanTls);
    // The manifest is the ONE source allowed to (re)pin a stored key — hence `peerSource`.
    // `url` is the row's OWN dial url, never the LAN one: `upsertMachineRow` refuses a url-less write
    // outright, and a stored `url` that a self-signed LAN https address occupied is exactly what the
    // roster's own member projection guards against (lib/api/machine-pool.js).
    await _call(d, 'upsertMachineRow', {
      instanceId,
      displayName: _text(row.displayName, 200),
      url: _text(row.url, 1000),
      urls: (Array.isArray(row.urls) ? row.urls : []).map((entry) => _text(entry, 1000)).filter(Boolean),
      // A VALID observed pin wins; an absent/invalid one leaves the stored value in place
      // (and the store's CASE guard then keeps the stored pin whatever this write says).
      lanTls: observedLanTls || row.lanTls,
      peer: peerBlock,
    }, { peerSource: 'manifest' });
    return { ...row, peer: peerBlock };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// the call
// ---------------------------------------------------------------------------------------------

// One request body, exactly the closed field set the receiving route validates.
//
// `callerSessionTitle` is DISPLAY ONLY — the receiving route bounds it to 120
// characters with control characters stripped (`lib/api/hub-bridge-peer.js` `boundTitle`) and no
// authorization step may read it. ADDITIVE: the key is written only for a non-empty string, so every
// existing frame is byte-identical to before.
//
// `callerAttest` is the mirror's per-frame vouch for a caller CTM did
// not start (`lib/hub-bridge-ext-gate.js`), re-run by the box at send time. It is the SAME additive
// rule — written only when the box set it, so a uuid caller's frame is byte-identical to before.
function _frameFor({ rid, target, callerSessionId, callerSessionTitle, op, args, deadlineMs, callerAttest }) {
  const title = boundTitle(callerSessionTitle);
  return {
    v: BRIDGE_VERSION,
    rid,
    target,
    callerSessionId,
    op,
    args: args === undefined ? {} : args,
    deadlineMs,
    ...(title ? { callerSessionTitle: title } : {}),
    ...(callerAttest ? { callerAttest: String(callerAttest) } : {}),
  };
}

function _clampDeadline(deadlineMs) {
  const value = Number(deadlineMs);
  const requested = Number.isFinite(value) && value > 0 ? value : DEFAULT_DEADLINE_MS;
  return Math.min(Math.max(1, Math.floor(requested)), BOX_MAX_DEADLINE_MS);
}

/**
 * The 200 answer of the peer route: a `hub-bridge-response` frame. A 200 refusal is a BRIDGE refusal
 * (`hub_bridge_denied`, `op_not_relayable`, …) — the route only answers 200 once it read, verified and
 * dispatched the frame, so it is POST-WIRE by construction and never retried.
 */
async function _readReply(res, url) {
  let text = '';
  try {
    text = await res.text();
  } catch {
    return _outcomeUnknown(url); // expected: a lost reply is post-wire — the command may have run
  }
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return _outcomeUnknown(url); // expected: an unparsable body is post-wire, never a retry
  }
  if (!parsed || typeof parsed !== 'object') return _outcomeUnknown(url);
  if (parsed.ok === true) {
    const result = parsed.result === undefined ? null : parsed.result;
    return parsed.truncated ? { ok: true, truncated: true, result } : { ok: true, result };
  }
  const error = _block(parsed.error) || {};
  const code = _text(error.code, 80) || 'op_failed';
  // A serving machine's refusal
  // carries structured fields the caller needs to name the ask — lib/hub-bridge.js builds them in its
  // `extra` (:841-848): `tier, servingMachine, servingName, callerMachine, callerName, callerSessionId,
  // pendingId` (and the `askExpiresAt`). This lane used to flatten the whole refusal to
  // `{code, message}`, so the caller could only recover the ask by parsing the message. Copy every own
  // enumerable string/number/boolean field of the remote `error`.
  //
  // Locally computed lane/transport fields WIN: `code`/`message` keep this module's own bounded/defaulted
  // semantics and `preWire` stays this lane's post-wire marker, so a remote field can never overwrite one.
  // The one today-collision is a remote `preWire`, deliberately ignored (this reply is post-wire by
  // construction — the route only answers 200 after it dispatched the frame). `__proto__` is skipped so a
  // hostile body can never reach the accumulator's prototype; non-scalar fields are not copied.
  const out = { code, message: _text(error.message, 500) || code, preWire: false };
  for (const key of Object.keys(error)) {
    if ((key === 'code' || key === 'message' || key === 'preWire') || key === '__proto__') continue;
    const value = error[key];
    const type = typeof value;
    if (type === 'string') out[key] = _text(value, 500);
    else if (type === 'number' || type === 'boolean') out[key] = value;
  }
  return { ok: false, error: out };
}

/** The code a pre-dispatch HTTP refusal is reported by (its body when it names one). */
async function _errorCodeOf(res, status) {
  try {
    const parsed = JSON.parse(await res.text());
    const named = _text(parsed && (parsed.code || (parsed.error && parsed.error.code)), 80);
    if (named) return named;
  } catch {
    // expected: an unreadable refusal body still names the transport status below
  }
  return `http_${status}`;
}

/**
 * ONE call over the peer lane. Candidates are tried in order; a candidate that failed
 * before the wire is skipped for NEGATIVE_TTL_MS and the next one is tried; a failure after the wire
 * is final (`outcome_unknown`). NEVER throws.
 *
 * @param {{callerSessionId?:string, callerSessionTitle?:string, callerAttest?:string, op:string, args?:any, targetRow:object, deadlineMs?:number}} request
 *        `callerSessionTitle` is display-only (the frame's own field) and never a dial or
 *        authorization input; `callerAttest` is the same — the box's vouch for a
 *        caller CTM did not start, carried in the signed body and written only when one was verified
 * @param {object} [deps] `{peerFetch, signRequest, selfInstanceId, poolBearer, upsertMachineRow, randomUUID, now}`
 * @returns {Promise<{ok:true, result:any, truncated?:boolean}|{ok:false, error:{code:string, message:string, candidates?:Array, preWire:boolean}}>}
 */
async function peerCall({ callerSessionId, callerSessionTitle, callerAttest, op, args, targetRow, deadlineMs } = {}, deps = {}) {
  const d = _d(deps);
  try {
    const row = _block(targetRow);
    const instanceId = _text(row && row.instanceId, 160);
    if (!row || !instanceId) {
      // No row ⇒ no pinned `peer.memberKey` — the lane has no key to dial with.
      return { ok: false, error: { code: 'peer_no_key', message: 'no target row to reach', candidates: [], preWire: true } };
    }
    // A row with a pinned LAN channel but no key learns it from the member's OWN manifest.
    let effectiveRow = row;
    if (peerKeyRefreshable(row)) {
      effectiveRow = (await _refreshKeyFromManifest(row, d)) || row;
    }
    const state = _targetState(instanceId, row.displayName);
    state.keyPinned = _hasKey(effectiveRow);
    const candidates = peerCandidates(effectiveRow);
    const name = _targetName(row);
    // No dial list has ONE of two causes — the row pins no `peer.memberKey` (`peer_no_key`), or
    // it pins one but `applicationDialCandidates` yields no non-loopback lan/other/relay candidate
    // (`peer_no_candidate`). They are distinct and are reported distinctly.
    // A THIRD cause is
    // named too — a LINK-ONLY member (an outbound-only box that advertises no inbound address) whose
    // link to us is not standing. Its empty list is not a missing key and not a missing candidate: the
    // member is reachable only over the links IT opens, and none is up. It fails NAMED, with ZERO
    // network attempts, so an operator reads the real cause instead of a bare "not reachable directly".
    if (!candidates.length) {
      if (linkOnlyRow(effectiveRow) && !linkedRow(effectiveRow)) {
        return _unreachable(name, [], 'member_link_only_unlinked');
      }
      return _unreachable(name, [], _hasKey(effectiveRow) ? 'peer_no_candidate' : 'peer_no_key');
    }

    const selfId = _text(await _call(d, 'selfInstanceId'), 200);
    const bearer = _text(await _call(d, 'poolBearer'), 1000);
    const budget = _clampDeadline(deadlineMs);
    // The walk shares ONE budget. `budgetEndsAt` is the caller's own budget
    // window and bounds each candidate's pinned connect phase (half of what is left of it —
    // lib/peer-transport.js `connectBudgetMs`); `deadlineAt` adds the grace on top and
    // bounds the whole walk, so a hung dial still settles. Previously every candidate restarted the
    // FULL budget + grace, so a first black-holed address spent the walk and the relay was never reached.
    const budgetEndsAt = _nowMs(d) + budget;
    const deadlineAt = budgetEndsAt + DEADLINE_GRACE_MS;
    const rid = _text(await _call(d, 'randomUUID'), 80) || crypto.randomUUID();
    const body = JSON.stringify(_frameFor({
      rid,
      target: instanceId,
      callerSessionId: _text(callerSessionId, 200),
      // Forward the caller's own title verbatim; `_frameFor` bounds it and writes the
      // key only when it is a non-empty string.
      callerSessionTitle,
      // The box's vouch, forwarded verbatim; `_frameFor` writes it only when set.
      callerAttest,
      op: String(op == null ? '' : op),
      args,
      deadlineMs: budget,
    }));
    const signed = await _call(d, 'signRequest', { method: 'POST', path: PEER_PATH, body, keyid: selfId });
    if (!signed || !signed['content-digest'] || !signed['signature-input'] || !signed.signature) {
      // No signature ⇒ nothing this lane may send: a named pre-wire refusal, never an unsigned dial.
      // This lane could produce no usable signature — a KEY the lane requires is unavailable.
      return _unreachable(name, [], 'peer_no_key');
    }
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...signed,
    };

    const attempts = [];
    const now = _nowMs(d);
    // Every candidate is recorded BEFORE the walk, so status()/peerStatus() always names the whole
    // dial list (a reader sees a target's other addresses even when the first one answered).
    for (const candidate of candidates) _candidateState(state, candidate);
    for (const candidate of candidates) {
      const entry = _candidateState(state, candidate);
      if (Number(entry.skipUntil) > now) continue; // Still in the negative cache window
      const url = `${candidate.url}${PEER_PATH}`;
      const controller = new AbortController();
      // Each candidate is dialled with the budget that is LEFT of the walk.
      // The pinned connect phase is bounded by half of it (lib/peer-transport.js `connectBudgetMs`),
      // so a dead first address leaves at least half the budget for the next candidate and the relay.
      // This module still mints no connect deadline of its OWN — the bound is the
      // transport's, which proves a dial was not written (`machine_connect_deadline`, pre-wire below).
      const remainingMs = Math.max(1, budgetEndsAt - _nowMs(d));
      const releaseTotal = _armDeadline(controller, Math.max(1, deadlineAt - _nowMs(d)), TOTAL_DEADLINE_ABORT_CODE);
      let res = null;
      try {
        // Low-connectivity: the pinned transport's [peer-request] line names the op.
        res = await d.peerFetch(url, { method: 'POST', redirect: 'error', headers, body, signal: controller.signal, purpose: `hub-bridge:${String(op == null ? '' : op).slice(0, 28)}` }, { row: effectiveRow, remainingMs });
        releaseTotal();
      } catch (error) {
        releaseTotal();
        const code = _preWireErrorCode(error);
        if (!code) return _outcomeUnknown(candidate.url); // post-wire — final, never retried
        entry.lastError = code;
        entry.skipUntil = _nowMs(d) + NEGATIVE_TTL_MS;
        attempts.push({ kind: candidate.kind, url: candidate.url, code });
        continue;
      }
      const status = Number(res && res.status) || 0;
      if (status === 200 && res.ok) {
        const reply = await _readReply(res, candidate.url);
        if (reply.ok) {
          entry.lastOkAt = _nowMs(d);
          entry.lastError = '';
          entry.skipUntil = 0;
        }
        return reply;
      }
      if (classifyDialStatus(status) === 'pre_wire') {
        // The route refused before dispatching anything (admission, target mismatch, …).
        const code = await _errorCodeOf(res, status);
        entry.lastError = code;
        attempts.push({ kind: candidate.kind, url: candidate.url, code });
        continue;
      }
      // Every other answer — a 5xx, a 3xx, a 200 this lane cannot read — is POST-WIRE.
      return _outcomeUnknown(candidate.url);
    }
    // Candidates existed and every one failed BEFORE the wire — distinct from having no
    // candidate at all (`peer_no_candidate`) and from a target with no pinned key (`peer_no_key`).
    return _unreachable(name, attempts, 'peer_dial_failed');
  } catch (error) {
    // peerCall never throws — an internal fault is a named pre-wire refusal, so the caller's
    // remaining lanes still run (and nothing is ever replayed by this module).
    return {
      ok: false,
      error: { code: 'peer_unreachable', message: `peer lane failed: ${_text(error && error.message, 200) || 'internal_error'}`, candidates: [], preWire: true },
    };
  }
}

// ---------------------------------------------------------------------------------------------
// The probe
// sweep's health proof over the SIGNED peer lane
// ---------------------------------------------------------------------------------------------

// A sweep dials every enabled row, so the probe lane's own budget is deliberately shorter than a
// member fleet leg's 30 s default: a relay-only member that answers slowly is still probed, and a
// silent one costs the sweep this much and no more (the next sweep retries).
const PROBE_DEADLINE_MS = 5000;
// Low-connectivity: the probe's
// budget follows the member's measured RTO (4 RTO, ceiling 20 s); the constant above stays the floor.
const PROBE_BUDGET = Object.freeze({ rtts: 4, ceilingMs: 20_000 });

/**
 * Prove a member row over the signed peer lane, in the shape the probe sweep reads
 * (`lib/machine-registry/parts/01-probe-agent.js` `_probeMachineManifest`). This is the ONE lane a
 * row whose only address is a relay origin can be proved on: the relay terminator drops every
 * `x-ctm-*` header and lib/auth-context.js refuses a peer credential on the relay ingress
 * (`peer-via-phone-ingress`), so the sweep's own `GET /api/sync/manifest` leg is refused there —
 * while `POST /api/hub-bridge/peer` carrying a signature is one of the two exemptions.
 *
 * The op is the lane's own `ping`: it answers `{hubInstanceId}` — the RECEIVER's own instance id —
 * so the identity rule is the probe's for every other leg (`probe.instanceId === machine.instanceId`)
 * and a box that answers for another id is `machine_identity_mismatch`, never a pass. Read-only, and
 * no manifest blocks of its own: the result carries the row's OWN url back (never a relay origin), so
 * the sweep's re-point rule sees "the address already stored" and writes nothing.
 *
 * The failure codes are the probe's own vocabulary, not the lane's: a dial that never reached the
 * wire is `machine_unreachable` (the sweep's miss verdict and its `hubNetworkSuspect` self-suspicion
 * both read that code), and a reply that was lost after the wire is `machine_manifest_invalid`
 * (reachable-but-degraded: the box did not tell us anything we can trust). NEVER throws (peerCall
 * never does): every failure is `{ok:false, code}`.
 *
 * @param {object} row the machine row (must carry `peer.memberKey` — a row without one is not dialable here)
 * @param {{deadlineMs?:number, callerSessionId?:string}} [options]
 * @returns {Promise<{ok:true, instanceId:string, displayName:string, url:string}|{ok:false, code:string, error:string}>}
 */
async function probeMemberOverPeerLane(row, { deadlineMs = undefined, callerSessionId = '' } = {}) {
  const target = _block(row) || {};
  const instanceId = _text(target.instanceId, 160);
  if (!instanceId) return { ok: false, code: 'machine_unknown', error: 'probe_row_has_no_id' };
  if (!_hasKey(target)) return { ok: false, code: 'machine_unreachable', error: 'peer_key_missing' };
  const requested = Number(deadlineMs);
  const reply = await peerCall({
    // The peer frame requires a caller session, and a probe has none: `peer-probe:<this box>` says
    // exactly that, and `ping` is machine-scoped, so no session is ever claimed by it.
    callerSessionId: _text(callerSessionId, 200) || `peer-probe:${_text(DEFAULT_DEPS.selfInstanceId(), 200)}`,
    op: 'ping',
    args: {},
    targetRow: target,
    deadlineMs: Number.isFinite(requested) && requested > 0
      ? requested
      : require('./link-quality-wiring').linkBudgetMs(instanceId, PROBE_DEADLINE_MS, PROBE_BUDGET),
  });
  if (!reply.ok) {
    // The probe's verdict is UNCHANGED by the finer refusal codes — every refusal that
    // never reached the wire (now `peer_unreachable` | `peer_no_key` | `peer_no_candidate` |
    // `peer_dial_failed`, all `preWire: true`) is the sweep's `machine_unreachable`; a reply lost
    // after the wire (`outcome_unknown`, the post-wire 200 refusals) stays `machine_manifest_invalid`.
    if (reply.error && reply.error.preWire === true) {
      return { ok: false, code: 'machine_unreachable', error: 'peer_unreachable' };
    }
    const code = _text(reply.error && reply.error.code, 80) || 'peer_unreachable';
    return { ok: false, code: 'machine_manifest_invalid', error: code };
  }
  const answered = _text((_block(reply.result) || {}).hubInstanceId, 200);
  if (!answered || answered !== instanceId) {
    return { ok: false, code: 'machine_identity_mismatch', observedInstanceId: answered, error: `manifest ${answered || 'unknown'} != pinned ${instanceId}` }; /* machine-id-ok: an identity-mismatch diagnostic compares the two ids; a label would hide which identity answered */
  }
  return { ok: true, instanceId, displayName: _text(target.displayName, 200), url: _text(target.url, 1000) };
}

// Publish the dialer where the probe sweep can read it. The sweep CANNOT require this
// module — hub-bridge-peer → instance-identity-access → db.js → … → machine-registry →
// machine-registry/parts/01-probe-agent.js is a `lib/**` cycle the dependency lint refuses (its cycle
// budget is 0, the same reason 01-probe-agent.js documents for never requiring lib/peer-identity.js) —
// so the dialer is bound onto the machine-registry's own state object (`lib/machine-registry/state.js`,
// a leaf with no requires, which that file already reads as `S`), exactly one line, at load time.
// This module is loaded with the server (lib/api/hub-bridge.js requires it), so the binding is in
// place before the first sweep can run; an unbound slot simply means "no peer-lane probe", which is
// the earlier behaviour on every row that has a LAN or plain url to dial.
require('./machine-registry/state').peerProbe = probeMemberOverPeerLane;
// The member-key LAN proof verifier, bound here for the same cycle reason.
require('./machine-registry/state').verifyLanKeyProof = verifyLanKeyProof;
// The hub-bridge TRUST-entry rename —
// `fromId` -> `toId` — bound onto the same state object for the same cycle reason (the machine-successor
// orchestrator reads it late-bound, and an unbound slot simply means "rename no trust entry"). Async
// because `writeTrust` is; it answers false when the row held no trust entry, so the caller logs nothing
// for a row the owner never set a policy on.
require('./machine-registry/state').renameTrustEntry = async (fromId, toId) => {
  const trust = readTrust();
  const value = trust && trust.machines ? trust.machines[fromId] : undefined;
  if (value === undefined || value === null || value === '') return false;
  await writeTrust({ machines: { [fromId]: null, [toId]: value } });
  return true;
};

module.exports = {
  PEER_PATH,
  MANIFEST_PATH,
  NEGATIVE_TTL_MS,
  // The probe dialer is deliberately NOT exported: its one production consumer is the binding
  // below, and tests/hub-bridge-peer.test.js pins this module's surface ("this module mints no
  // LAN connect deadline of its own"), so a new name here would be a second, unowned change.
  peerCandidates,
  peerKeyRefreshable,
  peerCall,
  peerStatus,
  _resetForTests,
};
