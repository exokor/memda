'use strict';

// The PRODUCTION transport for `lib/box-replica-source.js#runReplicaPass`.
//
// The box ALWAYS dials out, on the SAME peer-authenticated member channel the pool uplink already
// uses: a pool-bearer POST that lib/peer-sign.js signs over its exact method/path/bytes, sent through the
// PINNED peer transport (`lib/peer-transport.js` `peerFetch`) — the same dial the hub bridge, the
// registry probes and every other member lane make (see lib/hub-bridge-peer.js `_dial`). NOT a plain
// `meshFetch`: the coordinator's LAN origin is a pinned self-signed TLS listener, and a plain fetch to it
// fails `fetch failed`/`DEPTH_ZERO_SELF_SIGNED_CERT` — the box then reports `dial_failed` for a
// coordinator that is perfectly reachable. The pinned dial carries `rejectUnauthorized:false` plus the
// row's certificate pin, so the same origin answers; the four replica routes are
// `/api/pool/replica/v1/{begin,groups,pages,commit}`.
//
// CANDIDATE WALK. One round may carry several dial candidates for the coordinator row
// (LAN pinned first, then the relay/alias — `applicationDialCandidates(row, {bootstrap:true,
// keepRelayWhenPinned:true})`). The transport walks them in order until ONE answers, then LOCKS to that
// candidate for the rest of the round: a pass mints its `pass_id` on one coordinator, so `groups`/
// `pages`/`commit` must reach that same origin. Only a DIAL-level failure (the URL never produced an
// HTTP response — a refused/black-holed/untrusted connect) falls through to the next candidate; a 404 or
// any other HTTP status is a RESPONSE and stops the walk.
//
// LAN ONLY (the relay data-quota incident). Every op dials through `replicaDialCandidates`, which keeps
// the coordinator's PINNED LAN listener (`lan`), a loopback forward (`loopback`), and nothing else: the
// relay/alias legs `applicationDialCandidates` also offers are dropped, and so is any `row`-kind
// candidate whose URL IS a relay origin (H3 — the field it came from proves nothing). A coordinator pass
// moves GIGABYTES, so a box off the LAN (or on a one-way route) that fell through to the metered relay
// pushed ~6 GiB/h and exhausted the relay's 30-day quota in hours, which then refused every new TLS
// connection for the whole pool. So a candidate list with no LAN path left is NOT an error to fall
// through: every op rejects with the named `no_lan_path` code after ZERO dials — and so does a `begin`
// whose every LAN candidate failed at the dial (the box has no LAN path at all; the pass has sent
// nothing yet). Either way the pass is reported as `skipped` (lib/box-replica-client.js), never sent
// over a relay, never retried over one.
//
// The coordinator half may be undeployed, in which case the routes 404 and a 404 surfaces as a thrown
// error with `code: 'route_missing'` — `runReplicaPass` maps any thrown transport error to outcome
// `failed`, so an undeployed receiver is a clean reported failure, never a crash.
//
// The transport returns each route's parsed JSON body unchanged; the box-side pass owns the
// exchange semantics. A non-2xx that is not 404 becomes `http_<status>`; a dial fault or timeout becomes
// `dial_failed` / `timeout`; an unparseable body becomes `bad_body`. Every thrown transport error also
// carries `causeCode` (the innermost `code`/`name` up the error's `cause` chain — e.g.
// `DEPTH_ZERO_SELF_SIGNED_CERT` or `machine_tls_pin_mismatch`) and `origin` (the candidate `kind` the
// dial was walking — `lan`/`relay`/…), so the worker's failure line is diagnosable from logs.
//
// BUDGETS AND RETRY. `commit` mints its own, far longer dial budget (COMMIT_TIMEOUT_MS) than the light
// ops: the coordinator hashes and quick_checks the WHOLE staging file, which is minutes for a multi-GB
// replica. A box-side TIMEOUT is a request that was SENT — it never falls through to the next candidate
// (that would re-send a commit for the same pass to a second origin) and is reported as this pass's
// failure. A transient DIAL failure of a `begin`/`pages` call (no HTTP response at all — the LAN
// connection resets) is retried up to RETRY_ATTEMPTS on a fresh dial with a short backoff; `groups`/
// `commit` are single-attempt. An HTTP answer is never retried (it came from the coordinator itself),
// and the walk it retries is LAN-only. The retry never invents a new error code: a caller sees the same
// closed vocabulary.
//
// A RELAY-POLICY REFUSAL is TERMINAL, never transient. Before `fetch`, lib/peer-transport.js asks the
// relay byte budget (lib/peer-relay-count.js `admitRelayDial`); a refusal comes back as
// `transportError('relay_policy_refused', {feature, reason})` (reason one of `relay_policy_never` /
// `relay_budget_exhausted` / `relay_policy_dev_instance` / `relay_self_dial`). The walk stops AT ONCE —
// no next candidate, no retry — and rethrows the named `relay_policy_refused` code carrying the budget's
// own `feature`/`reason`, so a re-dial could never re-ask a question the budget already answered. It is
// non-transient (see `_isTransient`) and is never rewritten into `no_lan_path` (`_noLanPathIfFirstOp`).

const { peerFetch } = require('./peer-transport');
const { signOutboundPeerHeaders } = require('./peer-sign');
const { classifyDialUrl } = require('./member-dial-candidates');

// The replica route prefix.
const ROUTE_PREFIX = '/api/pool/replica/v1';
// The dial PURPOSE every replica op carries (`init.purpose`, lib/peer-transport `_purposeOf` folds it to
// ≤ 40 chars of [a-z0-9:-]). It is the `stream` key of the persisted relay-traffic ledger
// (lib/peer-traffic-accounting.js `noteBytes({peerId, stream, direction})`), so a byte count can name
// the replica pass as the stream that moved it — the ledger otherwise sees only `unspecified` for a dial
// that never set one. Kept a single literal so the sender and its test can never drift.
const REPLICA_PURPOSE = 'box-replica';
// One LIGHT replica call's own dial budget (`begin`/`groups`/`pages`), in ms. `commit` is NOT bounded
// by this — see COMMIT_TIMEOUT_MS.
const DEFAULT_TIMEOUT_MS = 30_000;
// `commit`'s OWN dial budget. The coordinator's `commit` truncates the staging file, hashes the WHOLE
// file (`scanPages`) and runs `PRAGMA quick_check` over it — minutes for a multi-GB replica — so 30 s
// can never fit and the box would abort a commit the coordinator is still finishing. The coordinator's
// worker budget for commit (lib/box-replica-receiver-client.js) is raised to outlast this one, so the
// box never gives up before the coordinator does.
const COMMIT_TIMEOUT_MS = 15 * 60 * 1000;
// A `begin`/`pages` call that fails at the DIAL (no HTTP response — the transient relay resets:
// ECONNRESET / UND_ERR_SOCKET) is retried on a fresh dial before the pass fails. `commit` is NEVER
// retried — one unretried attempt is why it gets its own long budget.
const RETRY_ATTEMPTS = 3;
// The backoff before attempt 2 and attempt 3 (ms). Longer than this would grow a healthy pass's tail.
const RETRY_BACKOFF_MS = Object.freeze([1_000, 4_000]);
// The ops whose transient dial failure is retried. `groups`/`commit` stay single-attempt.
const RETRYABLE_OPS = Object.freeze(['begin', 'pages']);

/** A transport fault carrying the closed `code` vocabulary runReplicaPass records as `errorCode`. */
class ReplicaTransportError extends Error {
  constructor(code, message, extra = {}) {
    super(message || `replica transport failed: ${code}`);
    this.name = 'ReplicaTransportError';
    this.code = code;
    // The dial detail, kept OUTSIDE `code` so the closed vocabulary runReplicaPass matches on is
    // unchanged. `causeCode` is the innermost failure code (the raw errno / TLS code the dial raised),
    // `origin` is the candidate kind the walk was on. A `relay_policy_refused` refusal (see `walk`) also
    // carries the budget's own `feature`/`reason` verbatim, so the worker's line names WHICH feature and
    // WHY the relay refused — the same two fields lib/peer-relay-count.js `admitRelayDial` returned.
    if (extra && extra.causeCode) this.causeCode = String(extra.causeCode);
    if (extra && extra.origin) this.origin = String(extra.origin);
    if (extra && extra.feature) this.feature = String(extra.feature);
    if (extra && extra.reason) this.reason = String(extra.reason);
  }
}

function _joinUrl(base, op) {
  return `${String(base).replace(/\/+$/, '')}${ROUTE_PREFIX}/${op}`;
}

/** The innermost `code` (then a non-generic `name`) up the error's `cause` chain, or ''. */
function _causeCode(error) {
  for (let node = error, depth = 0; node && typeof node === 'object' && depth < 6; depth += 1) {
    if (typeof node.code === 'string' && node.code) return node.code;
    node = node.cause;
  }
  for (let node = error, depth = 0; node && typeof node === 'object' && depth < 6; depth += 1) {
    const name = node.name;
    if (typeof name === 'string' && name && name !== 'Error') return name;
    node = node.cause;
  }
  return '';
}

/**
 * Normalize the two accepted option shapes into one ordered candidate list of `{ kind, url }`:
 *   * `candidates` — the `applicationDialCandidates` list (preferred; the caller re-resolves it per round);
 *   * `url` — the single dial url (the historical shape; a bare string is one `kind:'row'` candidate).
 * A blank/invalid entry is dropped; an empty list is the caller's error.
 */
function _normalizeCandidates(candidates, url) {
  const list = [];
  for (const entry of Array.isArray(candidates) ? candidates : []) {
    const value = entry && typeof entry === 'object' ? entry : { url: entry };
    const candidateUrl = String(value.url || '').trim();
    if (candidateUrl) list.push({ kind: String(value.kind || 'row'), url: candidateUrl });
  }
  if (!list.length) {
    const single = String(url || '').trim();
    if (single) list.push({ kind: 'row', url: single });
  }
  return list;
}

// The candidate kinds a replica pass may dial: the coordinator's PINNED LAN listener and a loopback
// forward. `applicationDialCandidates` classifies every member url into one of these plus `relay`,
// `alias` and `other`; only these two are a LAN path (lib/member-dial-candidates.js `classifyDialUrl`).
const REPLICA_LAN_KINDS = new Set(['lan', 'loopback']);

/**
 * One url's `scheme://host[:port]` origin, lowercased, or '' when it is not an http(s) dial target —
 * the SAME normalization `classifyDialUrl` uses internally (lib/member-dial-candidates.js
 * `_parseHttpUrl`), spelled here because that helper is module-private and this file must not import a
 * second copy of it.
 */
function _originOf(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return ''; // expected: a malformed url is not a dial target, so it names no origin
  }
}

/**
 * The SELF-TARGET guard: this box's own relay/alias origins (`selfOrigins`), as a Set of normalized
 * origins. A replica pass must never dial its OWN relay origin — a misconfiguration (or a stale row)
 * that hands us our own advertised origin as a "LAN" candidate would otherwise push the box's whole
 * database back to itself through the metered relay, which is the incident this transport exists to
 * prevent. Non-array input is "no known own origins" (nothing is dropped by this rule alone).
 */
function _selfOriginSet(selfOrigins) {
  const out = new Set();
  for (const value of Array.isArray(selfOrigins) ? selfOrigins : []) {
    const origin = _originOf(value);
    if (origin) out.add(origin);
  }
  return out;
}

/**
 * The ONE pure filter every replica op dials through (see the module header): the LAN path only.
 *
 *   * kind `relay` / `alias` — a relay INGRESS — is never dialled, whatever its URL says;
 *   * a URL that classifies `relay` / `alias` is dropped whatever field announced it — H3: the row
 *     field a candidate came from proves nothing, so a `row`-kind candidate that IS one of the row's
 *     relay origins is a relay dial, and so is a candidate LABELLED `lan` whose URL is really one;
 *   * kind `lan` / `loopback` — the pinned LAN listener, and a loopback forward — is kept;
 *   * any other kind (`row`, `other`) is kept ONLY when its URL classifies as one of those two, so a
 *     `row`-kind candidate that IS the row's pinned LAN origin is a LAN path;
 *   * a URL that IS one of THIS box's own relay/alias origins (`opts.selfOrigins`) is dropped whatever
 *     it was labelled — the self-target guard, on top of the LAN-only rule above (see `_selfOriginSet`).
 *
 * Pure: no state, no clock, no I/O (both `classifyDialUrl` and the list walk are pure).
 *
 * @param {Array<{kind?:string,url:string}|string>} candidates the ordered dial list (`applicationDialCandidates`)
 * @param {{row?:object|null, aliasOrigin?:string, selfOrigins?:string[]}} [opts] the coordinator row and
 *   alias anchor `classifyDialUrl` needs to name a URL, exactly as `lib/member-dial-candidates.js` takes
 *   them, plus THIS box's own relay/alias origins (the self-target guard)
 * @returns {Array<{kind:string,url:string}>} the LAN-only candidates, in their original order
 */
function replicaDialCandidates(candidates, { row = null, aliasOrigin = '', selfOrigins = [] } = {}) {
  const own = _selfOriginSet(selfOrigins);
  const out = [];
  for (const entry of Array.isArray(candidates) ? candidates : []) {
    const value = entry && typeof entry === 'object' ? entry : { url: entry };
    const url = String(value.url || '').trim();
    if (!url) continue;
    const kind = String(value.kind || 'row');
    if (kind === 'relay' || kind === 'alias') continue; // a relay ingress is never dialled
    // The self-target guard runs BEFORE the classification: our own advertised origin is never a dial
    // target, however the candidate was labelled and whatever the coordinator row's own domains are.
    if (own.size && own.has(_originOf(url))) continue;
    const classified = classifyDialUrl(url, row, { aliasOrigin });
    // The URL decides first: a relay/alias origin is dropped even when the candidate was announced as
    // `lan`/`loopback` (H3 — the field it came from proves nothing about where the dial would land).
    if (classified === 'relay' || classified === 'alias') continue;
    if (REPLICA_LAN_KINDS.has(kind) || REPLICA_LAN_KINDS.has(classified)) out.push({ kind, url });
  }
  return out;
}

/** A connect-level errno (`ECONNREFUSED`, `EHOSTUNREACH`, `ENOTFOUND`, `EAI_AGAIN`, …). */
const CONNECT_ERRNO = /^E[A-Z]+$/;

/**
 * Whether a `dial_failed` means "nothing on the LAN even accepted the connection". A connect errno (or
 * no cause at all) is that; a TLS/pin refusal (`machine_tls_pin_mismatch`) is NOT — something on the LAN
 * answered, it just was not the coordinator the row pins, and that stays a failure.
 */
function _isNoLanPathCause(error) {
  const cause = String((error && error.causeCode) || '');
  return cause === '' || CONNECT_ERRNO.test(cause);
}

/**
 * `dial_failed` on a pass's FIRST op means something stronger than a flaky dial: the walk consumed every
 * LAN candidate the coordinator offers and not one of them accepted a connection, so this box has no LAN
 * path at all (off the LAN, or a one-way route) — the state the relay fall-through used to serve. The
 * pass has sent nothing yet (`begin` is its first op), so it is reported with the named `no_lan_path`
 * code, which the client records as the non-error `skipped` outcome and logs once (see
 * lib/box-replica-client.js). Any other failure keeps its own code: an HTTP answer, a box-side timeout or
 * a pin refusal is a different story, and a failure AFTER a `begin` leaves a partly-sent pass — a
 * failure, never a skip.
 *
 * The `error.code !== 'dial_failed'` test is also what keeps a `relay_policy_refused` refusal out of this
 * rewrite: it is terminal and already names itself (see `walk`), so it is `error` unchanged — never
 * re-labelled `no_lan_path`.
 *
 * @param {Error} error the walk's own failure (a `ReplicaTransportError`)
 * @param {string} op the op that failed
 * @returns {Error} the error to throw — `no_lan_path`, or `error` unchanged
 */
function _noLanPathIfFirstOp(error, op) {
  if (op !== 'begin' || !error || error.code !== 'dial_failed' || !_isNoLanPathCause(error)) return error;
  return new ReplicaTransportError('no_lan_path', `replica ${op}: no LAN dial candidate answered (${error.message})`, {
    origin: error.origin,
    causeCode: error.causeCode,
  });
}

/** `timeout` for the transport's own aborted dials, `dial_failed` for everything else. */
function _dialCode(error) {
  return error && (error.name === 'TimeoutError' || error.name === 'AbortError') ? 'timeout' : 'dial_failed';
}

/** A box-side abort of its own `AbortSignal.timeout` — i.e. the request WAS sent, it just ran long. */
function _isTimeout(error) {
  return !!error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/**
 * A failure worth a bounded retry: a dial-level fault or a timeout — never an HTTP answer. The gateway
 * codes (502/503/504) used to be retried because a RELAY that could not reach the coordinator answered
 * them (795ff60b8); the replica dials no relay any more (`replicaDialCandidates`), so an HTTP answer can
 * only come from the coordinator itself and re-sending it would just re-send the same request — exactly
 * the amplification the relay incident showed. `no_lan_path` is not transient either: no dial happened.
 * `relay_policy_refused` is deliberately absent too: `walk` throws it at once (it never reaches the fold
 * below), and a retry would only re-ask a policy that already answered — this guard keeps that true even
 * if a refusal ever arrived by another path.
 */
function _isTransient(error) {
  return !!error && (error.code === 'dial_failed' || error.code === 'timeout');
}

/**
 * The default retry backoff. A plain delay armed by ONE `AbortSignal.timeout` — the codebase's
 * sanctioned non-timer deadline — so this module owns no raw `setTimeout` site (the same shape
 * lib/hub-bridge-demand.js and lib/fleet-session-list-routes.js use).
 */
function _defaultSleep(ms) {
  const delay = Math.max(0, Number(ms) || 0);
  return new Promise((resolve) => {
    if (delay === 0) { resolve(); return; }
    AbortSignal.timeout(delay).addEventListener('abort', () => resolve(), { once: true });
  });
}

/** The default per-call deadline: `AbortSignal.timeout` (the codebase's non-timer deadline), or none. */
function _defaultTimeoutSignal(ms) {
  const value = Number(ms);
  return Number.isFinite(value) && value > 0 ? AbortSignal.timeout(value) : undefined;
}

/**
 * Build the replica transport over the coordinator's peer-authenticated member channel.
 *
 * @param {object} options
 * @param {Array<{kind:string,url:string}>} [options.candidates] the ordered dial list for the round
 * @param {string} [options.url] a single dial url (used when `candidates` is absent)
 * @param {string} options.token the pool bearer token this box authenticates with
 * @param {string} options.peerId this box's instance id (`x-ctm-sync-peer`, the signed keyid)
 * @param {object|null} [options.row] the coordinator's machine row — the certificate pin the pinned dial
 *   is verified against (`row.lanTls`), and the row `replicaDialCandidates` classifies each candidate url
 *   against (its `lanTls` pins and its `peer.relayOrigins`)
 * @param {string[]} [options.selfOrigins] THIS box's own relay/alias origins (the self-target guard):
 *   a candidate whose origin is one of them is dropped before any op runs, whatever it was labelled
 *   (lib/box-replica-client.js resolves them on the main thread and carries them on the target)
 * @param {Function} [options.fetchImpl] the dial, PINNED to `peerFetch` under `row` by default (the
 *   name is the house form — see lib/hub-bridge-peer.js, lib/remote-machine-proxy.js — so the global
 *   env-proxy switch stays out of the member channel; tools/egress-proxy-lint.js rules on a bare
 *   `fetch(`)
 * @param {Function} [options.sign] the outbound signer (default lib/peer-sign.js)
 * @param {string} [options.dataDir] the CTM data dir whose `peer-identity/member-ed25519.pem` key signs
 *   the dial (lib/peer-sign.js reads it by this option, else `getDataDir()`). Carried explicitly so the
 *   worker thread signs with the SAME key file the main thread would, never a worker-cwd default.
 * @param {Function} [options.isLanHost] TEST seam threaded to `peerFetch` (which hostnames are "LAN");
 *   production passes none, so `peerFetch`'s own `isPrivateLanHost` decides
 * @param {number} [options.timeoutMs] per-call dial budget for `begin`/`groups`/`pages` (0 disables)
 * @param {number} [options.commitTimeoutMs] `commit`'s own, longer dial budget (0 disables)
 * @param {number} [options.retryAttempts] attempts for a transient `begin`/`pages` failure (default 3)
 * @param {number[]} [options.retryBackoffMs] the backoff before each retry (default [1 s, 4 s])
 * @param {Function} [options.sleepFn] the retry backoff (test seam; default a plain timer)
 * @param {Function} [options.timeoutSignal] `(budgetMs) => AbortSignal|undefined` (test seam; default
 *   `AbortSignal.timeout`)
 * @returns {{begin:Function, groups:Function, pages:Function, commit:Function}}
 */
function createReplicaTransport({
  candidates, url, token, peerId, row = null, fetchImpl, sign = signOutboundPeerHeaders, dataDir,
  isLanHost = null, timeoutMs = DEFAULT_TIMEOUT_MS, commitTimeoutMs = COMMIT_TIMEOUT_MS,
  retryAttempts = RETRY_ATTEMPTS, retryBackoffMs = RETRY_BACKOFF_MS,
  sleepFn = _defaultSleep, timeoutSignal = _defaultTimeoutSignal, selfOrigins = [],
} = {}) {
  const offered = _normalizeCandidates(candidates, url);
  if (!offered.length) throw new TypeError('createReplicaTransport requires a coordinator url');
  // LAN ONLY: the relay/alias legs of the offered list are dropped before any op runs (module header),
  // and so is any candidate that IS this box's own relay origin (the self-target guard).
  const list = replicaDialCandidates(offered, { row, selfOrigins });
  const bearer = String(token || '');
  const id = String(peerId || '');
  const dial = typeof fetchImpl === 'function'
    ? fetchImpl
    // The pinned dial: the SAME `peerFetch` every other member lane uses. Its `row` is what turns a
    // self-signed LAN origin from an untrusted `fetch failed` into an answer.
    : (target, init) => peerFetch(target, init, { row, isLanHost });
  // The candidate that answered `begin` (or the first call) serves the rest of the round.
  let locked = 0;
  // Per-op budgets: `commit` runs a whole-file scan + quick_check on the coordinator, the rest are light.
  const lightBudget = Number.isFinite(Number(timeoutMs)) ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
  const commitBudget = Number.isFinite(Number(commitTimeoutMs)) ? Number(commitTimeoutMs) : COMMIT_TIMEOUT_MS;
  const maxAttempts = Math.max(1, Math.trunc(Number(retryAttempts)) || RETRY_ATTEMPTS);
  const backoff = Array.isArray(retryBackoffMs) && retryBackoffMs.length ? retryBackoffMs : RETRY_BACKOFF_MS;
  const sleep = typeof sleepFn === 'function' ? sleepFn : _defaultSleep;
  const signalFor = typeof timeoutSignal === 'function' ? timeoutSignal : _defaultTimeoutSignal;

  /** ONE walk of the candidate list for `op` — the existing fall-through, with the timeout guard. */
  async function walk(op, payload, budget) {
    // No LAN path at all: refuse the op after ZERO dials. Falling through to a relay is exactly what the
    // incident was, and a retry would amplify the re-sends — so this is a single, non-transient refusal
    // (not a dial fault), which the client records as the non-error `skipped` outcome.
    if (!list.length) throw new ReplicaTransportError('no_lan_path', `replica ${op}: no LAN dial candidate`);
    let lastFailure = null;
    for (let index = locked; index < list.length; index += 1) {
      const candidate = list[index];
      const target = _joinUrl(candidate.url, op);
      // Sign the EXACT bytes sent, over its method/path — the same call lib/pool-uplink.js `_announce`
      // makes. A process with no member identity sends unsigned (an old receiver authenticates on the
      // bearer); the signer never throws.
      const signedHeaders = sign({
        url: target,
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'x-ctm-sync-peer': id },
        body: payload,
      }, dataDir ? { dataDir } : undefined).headers;
      const signal = signalFor(budget);
      let response;
      try {
        response = await dial(target, {
          method: 'POST',
          purpose: REPLICA_PURPOSE,
          headers: { ...signedHeaders, 'content-type': 'application/json' },
          body: payload,
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        // A RELAY-POLICY REFUSAL is TERMINAL. The dial never left the box — lib/peer-transport.js asked
        // lib/peer-relay-count.js `admitRelayDial` BEFORE `fetch` and the budget refused it for a feature
        // that may never relay, an exhausted UTC day, a dev instance, or a self-dial
        // (`transportError('relay_policy_refused', {feature, reason})`). Walking the next candidate or
        // retrying would re-ask the SAME policy and get the SAME refusal, so stop at once and surface it
        // with its own code (NOT `dial_failed`, which `_isTransient` retries) and the budget's own
        // feature/reason intact.
        if (error && error.code === 'relay_policy_refused') {
          throw new ReplicaTransportError('relay_policy_refused',
            `replica ${op}: relay policy refused${error.feature ? ` feature=${error.feature}` : ''}${error.reason ? ` reason=${error.reason}` : ''}`,
            { origin: candidate.kind, causeCode: _causeCode(error), feature: error.feature, reason: error.reason });
        }
        // A box-side COMMIT timeout is a sent commit the coordinator may still be running: falling through
        // would re-send the same pass's commit to a second origin, so it is this pass's failure. A light op
        // that times out (e.g. a LAN address that drops packets) still falls through to the next origin.
        if (op === 'commit' && _isTimeout(error)) {
          throw new ReplicaTransportError('timeout', `replica ${op}: ${error && error.message ? error.message : String(error)}`, { origin: candidate.kind, causeCode: _causeCode(error) });
        }
        // A DIAL-level failure (no HTTP response at all) — try the next candidate.
        lastFailure = { error, candidate };
        continue;
      }
      locked = index; // this candidate answered; the rest of the round dials it
      if (response.status === 404) throw new ReplicaTransportError('route_missing', `replica ${op}: HTTP 404`, { origin: candidate.kind, causeCode: _causeCode(response) });
      if (response.ok !== true) throw new ReplicaTransportError(`http_${response.status}`, `replica ${op}: HTTP ${response.status}`, { origin: candidate.kind });
      try {
        return await response.json();
      } catch (error) {
        throw new ReplicaTransportError('bad_body', `replica ${op}: ${error && error.message ? error.message : String(error)}`, { origin: candidate.kind, causeCode: _causeCode(error) });
      }
    }
    // Every candidate from the lock point failed to produce a response.
    const failure = lastFailure && lastFailure.error;
    const code = _dialCode(failure);
    const detail = failure && failure.message ? failure.message : String(failure);
    throw new ReplicaTransportError(code, `replica ${op}: ${detail}`, {
      origin: lastFailure && lastFailure.candidate ? lastFailure.candidate.kind : '',
      causeCode: _causeCode(failure),
    });
  }

  async function post(op, body) {
    const payload = JSON.stringify(body === undefined || body === null ? {} : body);
    const attempts = RETRYABLE_OPS.includes(op) ? maxAttempts : 1;
    const budget = op === 'commit' ? commitBudget : lightBudget;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await walk(op, payload, budget);
      } catch (error) {
        // A transient begin/pages failure gets a bounded, backed-off retry on a FRESH dial; commit (and
        // every HTTP-answered failure) is rethrown at once.
        if (attempt >= attempts || !_isTransient(error)) throw _noLanPathIfFirstOp(error, op);
        await sleep(backoff[Math.min(attempt - 1, backoff.length - 1)]);
        // A retry walks the LAN candidates from the first again: one dropped LAN connection must not pin
        // the rest of the pass to a later (deader) LAN leg. There is no relay leg to fall back to — the
        // list holds LAN candidates only.
        locked = 0;
      }
    }
  }

  return {
    begin: (body) => post('begin', body),
    groups: (body) => post('groups', body),
    pages: (body) => post('pages', body),
    commit: (body) => post('commit', body),
  };
}

module.exports = { createReplicaTransport, replicaDialCandidates, ReplicaTransportError, ROUTE_PREFIX, REPLICA_PURPOSE, DEFAULT_TIMEOUT_MS, COMMIT_TIMEOUT_MS, RETRY_ATTEMPTS, REPLICA_LAN_KINDS };
