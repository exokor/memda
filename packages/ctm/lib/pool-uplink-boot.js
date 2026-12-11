'use strict';

// The pool
// uplink's BOOT WIRING, moved out of server/init/13.js so that file stays under the 1500-line cap.
// The behaviour is EXACTLY what 13.js did inline; only the dense one-liners are unwrapped.
//
// The readers are REAL — a stub reader would silently never dial:
//   * `_poolPlan()` is this box's APPLIED assignment (its own pool, as `_hubRoleEffectsSnapshot`
//     reads it) + the coordinator's row, urls LAN-first; a throw is `null`.
// * probeReader = this box's OWN hub map with a boot grace: `null` (UNKNOWN) while the
//     bridge is disabled or inside `2 * hub-bridge-mesh MESH_INTERVAL_MS` after this call.
//   * lanReader = the coordinator row's cached LAN reachability (`health === 'reachable'` &&
//     `lastProbePath.kind === 'local_network'`).
// The dialer is the ONE production implementation (`lib/pool-uplink.js`'s `createPoolDialer`).
//
// Everything is injected (`S`, `refreshSession`, `reachApi`, `now`), and the three modules this needs
// are required LAZILY inside the call, so requiring this file closes no boot-order edge and no reader
// runs before the boot ladder's machine-pool read has settled.

// the coordinator dial list is the shared ordering, and the alias anchor is what breaks the
// deadlock — a member with no LAN path finds the coordinator by its relay alias, identity-proven
// before use. Both are required lazily/cached here, and the identity proof runs in the BACKGROUND
// (the plan read stays synchronous; a verdict is simply not available on the first tick).
const { memberDialCandidates, applicationDialCandidates, coordinatorAliasOrigin } = require('./member-dial-candidates');

// the relay-EDGE refusal verdict (a pure leaf) — see lib/relay-edge-refusal.js. Required at load: it is
// a leaf with no requires of its own, so this opens no boot-order edge.
const { relayEdgeState } = require('./relay-edge-refusal');

// the alias base domain is derived from a relay origin this box already knows. The reader
// is `lib/peer-identity.js`'s `ownRelayOrigins()` (sync, never throws) — returns the last cached
// array and, before the first refresh lands, the on-disk LKG (read once, memoised), so it is never `[]`
// while a non-empty LKG exists; the refresh itself is asynchronous. Read LAZILY here, never required by
// lib/member-dial-candidates.js itself, which is a LEAF (a require of peer-identity from that file closed
// a 43-node lib/** cycle: peer-identity → member-dial-candidates → 01-probe-agent → machine-registry →
// db.js → …).
function _ownRelayOrigins() {
  try {
    const origins = require('./peer-identity').ownRelayOrigins();
    return Array.isArray(origins) ? origins : [];
  } catch {
    return []; // expected: no identity wiring in this tree ⇒ no own origin to derive a base domain from
  }
}

// one verdict per `coordinatorId|url`, cached for the same window lib/hub-bridge-peer.js uses — a
// PASS holds it flat. A FAILURE holds the helper's own escalating window (2,4,8,…60 s) instead, while
// this box's loop has NO live link (`_originProofTtlMs`): off-LAN on boot the loop dials a dead LAN
// candidate and has no second lane, so a transient first failure must cost seconds, not a full minute.
const ORIGIN_VERDICT_TTL_MS = 60000;
// while a key keeps failing IDENTICALLY (same ok/code/cause), the one-line-per-change log
// would otherwise be silent for the whole outage — one line at the start and nothing after it. A
// repeated identical FAILURE is re-printed at most this often, so a long failure stays visible (with
// the running `fails` count and the first-failure `since`) without becoming a log storm.
const ORIGIN_LOG_REPEAT_MS = 600_000;
// the ONE verdict code that demotes a remembered
// origin — a different instance answered. The spelling mirrors `lib/peer-identity.js`'s own
// `ORIGIN_FOREIGN_CODE` (`:703`, not exported), which `verifyOriginIdentity` returns (`:899`).
const ORIGIN_FOREIGN_CODE = 'origin_foreign';
// A wake and the network change that follows it are one
// event to the uplink; two link changes inside this window re-prove once, never twice.
const LINK_CHANGE_DEBOUNCE_MS = 1000;
const _originVerdicts = new Map(); // `${coordinatorId}|${url}` -> { ok, at, ttlMs, fails, code, remembered }
const _originProbes = new Set();   // keys with a proof in flight
// the LAST verdict LINE logged per key (`{stamp, lastPrintedAt}`), so the instrumentation
// writes one line per CHANGE — never one per tick, and never a url. `lastPrintedAt` also
// paces the repeated-failure line (`ORIGIN_LOG_REPEAT_MS`).
const _originLogged = new Map();
// THE RELAY-EDGE REFUSAL, kept between reads. `_relayEdge` is the current verdict (null = accepting, or
// nothing proven yet) and `_relayEdgeSinceAt` the moment the current refusal began, so the ONE exit line
// can name how long it lasted. Refreshed by the status reader below, so it names every proof that has
// landed and the entry/exit line prints exactly once per transition (never once per proof cycle).
let _relayEdge = null;
let _relayEdgeSinceAt = 0;
let _relayEdgeCoordinatorId = '';

function _resetOriginVerdictsForTests() {
  _originVerdicts.clear();
  _originProbes.clear();
  _originLogged.clear();
  // the kept relay-edge verdict is derived from those verdicts, so "prove it again" clears it too — and
  // silently: a test wants a clean slate, not an exit line for a refusal it is deliberately forgetting.
  _relayEdge = null;
  _relayEdgeSinceAt = 0;
  _relayEdgeCoordinatorId = '';
  // the shared helper keeps its OWN 60 s verdict cache; a test that resets this module's
  // verdicts means "prove it again", so the helper's cache is dropped with it.
  try { require('./verified-origin-identity')._resetForTests(); } catch { /* expected: no helper in this tree */ }
}

/** log one relay-edge transition line. Guarded so a logging fault never breaks a status read.
 *
 * It goes to `console.warn`, NOT `console.log` like the per-cycle origin-proof instrumentation
 * (`_logOriginVerdictChange`): this line is an ANOMALY the owner should see — the relay edge is
 * refusing new connections — and it is written at most twice per outage, so it belongs beside the
 * uplink's own `logger.warn` dial failures rather than in the high-frequency proof channel. */
function _logRelayEdge(line) {
  try { console.warn(line); } catch { /* expected: a logging fault never breaks the proof */ }
}

/** The per-KIND proof verdicts for `coordinatorId`, in the shape lib/relay-edge-refusal.js reads. Only
 * relay-class kinds (`relay`/`alias`) are offered: a `lan`/`row`/`loopback` failure is a direct path and
 * says nothing about the relay edge. Never throws. */
function _relayVerdictsByKind(coordinatorId) {
  const byKind = {};
  const prefix = `${String(coordinatorId || '')}|`;
  if (prefix === '|') return byKind;
  for (const [key, verdict] of _originVerdicts) {
    if (!key.startsWith(prefix)) continue;
    const kind = String((verdict && verdict.kind) || '');
    if (kind !== 'relay' && kind !== 'alias') continue;
    byKind[kind] = {
      ok: !!(verdict && verdict.proofOk === true),
      cause: String((verdict && verdict.cause) || ''),
      since: Number(verdict && verdict.since) || 0,
    };
  }
  return byKind;
}

/** The relay-edge refusal verdict for the current coordinator, or null. Recomputed from the proof
 * verdicts on every read and kept in `_relayEdge`, with the ONE entry/exit line printed on a transition.
 * Never throws: an unreadable verdict store reads "accepting". */
function _readRelayEdge(nowMs) {
  const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  let next = null;
  try {
    next = relayEdgeState(_relayVerdictsByKind(_relayEdgeCoordinatorId), at);
  } catch {
    next = null; // expected: a malformed verdict store never breaks a status read — the edge reads "accepting"
  }
  if (next) {
    if (!_relayEdge) {
      _relayEdgeSinceAt = Number(next.since) || at;
      _logRelayEdge(`[pool-uplink] relay edge refusing new connections kinds=${next.kinds.join(',')} since=${new Date(_relayEdgeSinceAt).toISOString()}`);
    }
    _relayEdge = next;
    return _relayEdge;
  }
  if (_relayEdge) {
    _logRelayEdge(`[pool-uplink] relay edge accepting connections again after=${Math.max(0, at - _relayEdgeSinceAt)}ms`);
  }
  _relayEdge = null;
  _relayEdgeSinceAt = 0;
  return null;
}

/** Does `coordinatorId` have at least
 * one candidate with a live PASSING verdict right now? The reach dialer's `maxBackoffMs` reader consults
 * this (through the pool dialer) so a proven origin's reconnect ladder is capped at
 * PROVEN_BACKOFF_MAX_MS — a few seconds — instead of the 60 s ceiling. Never throws; a blank id is false.
 * @param {string} coordinatorId
 * @returns {boolean}
 */
function hasProvenCandidate(coordinatorId) {
  const prefix = `${String(coordinatorId || '')}|`;
  if (prefix === '|') return false;
  for (const [key, verdict] of _originVerdicts) {
    if (key.startsWith(prefix) && verdict && verdict.ok === true) return true;
  }
  return false;
}

/** a network/link change invalidates every
 * TRANSPORT-CLASS proof failure for `coordinatorId`, so a proof runs within one tick. It drops each cached
 * FAIL verdict whose code is NOT `origin_foreign` — a probe_failed, an http_4xx/5xx or a timeout is what a
 * coordinator restart or a relay hiccup looks like, and the changed network is exactly why it may
 * now succeed. An `origin_foreign` verdict and every ok verdict are KEPT: identity is not a transport fact.
 * Returns the number of verdicts dropped. Never throws.
 * @param {string} coordinatorId
 * @returns {number}
 */
function clearTransportFailVerdicts(coordinatorId) {
  const id = String(coordinatorId == null ? '' : coordinatorId).trim();
  if (!id) return 0;
  const prefix = `${id}|`;
  let dropped = 0;
  for (const [key, verdict] of [..._originVerdicts]) {
    if (!key.startsWith(prefix)) continue;
    if (verdict && verdict.ok === true) continue;
    if (String((verdict && verdict.code) || '') === ORIGIN_FOREIGN_CODE) continue;
    _originVerdicts.delete(key);
    dropped += 1;
  }
  // the ONE shared proof helper (`lib/verified-origin-identity.js`) keeps its OWN verdict cache,
  // keyed the same `${id}|${origin}` way, and a verdict dropped above would still be answered from THAT
  // cache (up to its 60 s failure backoff) — so without this the re-proof this clear exists to trigger
  // would never run. The helper's own documented network-change hook forgets every FAILED verdict (a
  // pass costs nothing to keep) — exactly what a changed network calls for, and the same call
  // lib/peer-path.js makes on a wake. Guarded: no helper in this tree is simply nothing cached.
  if (dropped > 0) {
    try { require('./verified-origin-identity').forgetFailedVerdicts(); } catch { /* expected: no helper in this tree ⇒ nothing cached to forget */ }
  }
  return dropped;
}

/** one line PER CHANGE of a key's verdict — `kind` is the dial
 * candidate kind ('alias'|'relay'), `ok`/`code` are the proof's verdict. No URL, no token: a kind is a
 * literal and a code/cause is a name. Guarded so a logging fault never breaks the proof.
 *
 * the stamp now folds in `cause`, so a failure whose reason CHANGED (a timeout becoming a
 * DNS refusal) prints again, and a failure carries `cause`/`fails`/`since` — the run of consecutive
 * failures and the time the run started — so a long outage is legible from one line. An IDENTICAL
 * failure is re-printed at most once per `ORIGIN_LOG_REPEAT_MS`, and a pass resets the run.
 *
 * @param {string} key  `${coordinatorId}|${url}`
 * @param {string} kind the dial candidate kind (a literal, never a url)
 * @param {boolean} ok  the RAW proof result (a remembered origin kept dialled is still `ok=false` here)
 * @param {string} code the proving verdict's code
 * @param {{cause?:string, fails?:number, since?:number, now?:number}} [meta] the run's cause/count/start
 *        and the clock to stamp the line with
 */
function _logOriginVerdictChange(key, kind, ok, code, { cause = '', fails = 0, since = 0, now = Date.now() } = {}) {
  const stamp = `${ok}|${code}|${cause}`;
  // `Number.isFinite` and not `|| Date.now()`: a hand-driven clock legitimately reads 0, and a clock that
  // reads 0 must still stamp 0 rather than silently switching to the wall clock mid-run.
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const prev = _originLogged.get(key);
  // Print on a CHANGE, or on a repeated identical FAILURE once the repeat window has passed (a pass is
  // flat: once printed, it stays printed until something about it changes).
  const repeatDue = ok !== true && prev && at - (Number(prev.lastPrintedAt) || 0) >= ORIGIN_LOG_REPEAT_MS;
  if (prev && prev.stamp === stamp && !repeatDue) return;
  _originLogged.set(key, { stamp, lastPrintedAt: at });
  try {
    // A failure names its cause, how many identical failures in a row, and when the run began — all
    // names/numbers, never a url, a header or a body.
    const tail = ok === true ? '' : ` cause=${cause} fails=${fails} since=${new Date(since).toISOString()}`;
    console.log(`[pool-uplink] origin proof kind=${kind} ok=${ok} code=${code}${tail}`);
  } catch { /* expected: a logging fault never breaks the proof */ }
}

/**
 * forget the logged verdict LINE for `coordinatorId`'s keys, so the FIRST proof after
 * a network change always prints even when it fails exactly as the last one did. Called beside
 * `clearTransportFailVerdicts` in `_onLinkChange`: a wake is exactly when the operator wants to see the
 * fresh proof. Guarded so a fault never breaks the dialer's probe.
 *
 * @param {string} coordinatorId
 */
function _resetOriginLogStamps(coordinatorId) {
  const id = String(coordinatorId == null ? '' : coordinatorId).trim();
  if (!id) return;
  const prefix = `${id}|`;
  for (const key of [..._originLogged.keys()]) {
    if (key.startsWith(prefix)) _originLogged.delete(key);
  }
}

/** the clock a proof verdict is stamped with — the boot's injected `now`, else the wall clock. */
function _originNow(opts) {
  try {
    return typeof opts.now === 'function' ? (Number(opts.now()) || 0) : Date.now();
  } catch {
    return Date.now(); // expected: a throwing clock never breaks the proof — fall back to the wall clock
  }
}

/** (this change): the TTL a proof verdict is cached for.
 * A PASS holds the flat `ORIGIN_VERDICT_TTL_MS` (60 s). A FAILURE normally holds the SAME flat window —
 * but the helper (`lib/verified-origin-identity.js`) already owns the "a failed proof must not hold the
 * tunnel shut for the whole window" rule (`PROOF_RETRY` 2,4,8,…60 s), and off-LAN on boot this box has
 * no second lane: the loop is dialling a dead LAN candidate while the relay proof is what unblocks it.
 * So a failed verdict is held for that escalating window — but ONLY while the loop has no live link
 * (`opts.linked()`). Once a link stands the flat window is kept, so re-proving never becomes a storm.
 */
function _originProofTtlMs(opts, fails) {
  try {
    if (typeof opts.linked === 'function' && opts.linked() === true) return ORIGIN_VERDICT_TTL_MS;
  } catch { /* expected: an unreadable link is "unlinked" — the shorter window only proves sooner */ }
  try {
    return require('./verified-origin-identity').proofVerdictTtlMs(false, fails);
  } catch {
    return ORIGIN_VERDICT_TTL_MS; // expected: no helper in this tree ⇒ the flat window
  }
}

/** tell the boot wiring a verdict landed (it re-reads the plan, and bounds a failure's retry). */
function _notifyOriginVerdict(opts, ok, ttlMs, proven) {
  try {
    // P0: the third argument is the RAW proof result, distinct from the EFFECTIVE ok — a remembered
    // origin that FAILS `probe_failed` keeps ok=true but did not "become proven", so it must not
    // trigger the proof-driven redial.
    if (typeof opts.onVerdict === 'function') opts.onVerdict(ok === true, Number(ttlMs) || 0, proven === true);
  } catch { /* expected: a nudge fault never breaks the proof */ }
}

/**

 * a proof PASSED for a `relay`/`alias` candidate — REMEMBER the origin OUTSIDE the row, so a row that
 * has since lost it (`peer:{}`, `lanTls:null`, own relay off ⇒ no alias anchor) can be offered it again
 * (`_rememberedCandidates` below). Relay/alias only: a `lan`/`row` url is the row's own current pin, and
 * the whole point is the OFF-LAN origin the row no longer names.
 * Best-effort in every direction — `lib/pool-uplink-origin-memory.js` guards its own I/O, and an absent
 * module is simply "nothing remembered". A write fault must NEVER break the proof that triggered it.
 */
function _rememberProvenOrigin(opts, coordinatorId, url, ok) {
  const kind = String(opts.kind || '');
  if (ok !== true || (kind !== 'relay' && kind !== 'alias')) return;
  try {
    require('./pool-uplink-origin-memory').rememberOrigin(coordinatorId, url, { now: _originNow(opts) });
  } catch { /* expected: no memory module in this tree ⇒ remembering is best-effort, never a proof failure */ }
}

/** a proof returned `origin_foreign` — a DIFFERENT
 * instance answered at this origin. That is the ONE demotion: the origin is marked `foreignAt` on disk
 * (`forgetOrigin`, kept for audit) so it is never offered again. Best-effort — a write fault never breaks
 * the proof.
 */
function _forgetForeignOrigin(opts, coordinatorId, url) {
  try {
    require('./pool-uplink-origin-memory').forgetOrigin(coordinatorId, url, { now: _originNow(opts) });
  } catch { /* expected: no memory module in this tree ⇒ nothing to forget, never a proof failure */ }
}

/** The
 * origins a PAST proof passed for this coordinator — the ROW relay/alias candidate that carries one too.
 * Returns `{ set, remembered }`:
 * * `set` is every remembered origin url (the id unioned with its alias-graph predecessors), so
 *     the caller can TAG an EXISTING relay/alias candidate whose url is in it `remembered:true` (a
 * row relay or the alias anchor whose url ALSO has a passing proof on disk must get the seed and
 *     keep-ok rules — a `probe_failed` / `http_*` / timeout must not demote it);
 *   * `remembered` are the ones NOT already among `existing`, offered as EXTRA `relay` candidates ALWAYS
 * (whether or not the row names a relay of its own), shaped exactly like an
 *     `applicationDialCandidates` relay candidate and tagged `remembered:true`.
 * `aliases` is the coordinator's alias-graph id list (see `_coordinatorAliases`).
 */
function _rememberedState(coordinatorId, existing, aliases) {
  let origins = [];
  try {
    origins = require('./pool-uplink-origin-memory').readRememberedOrigins(coordinatorId, { aliases });
  } catch {
    return { set: new Set(), remembered: [] }; // expected: no memory module in this tree ⇒ nothing remembered
  }
  const list = Array.isArray(origins) ? origins : [];
  const set = new Set(list);
  const seen = new Set((Array.isArray(existing) ? existing : []).map((candidate) => candidate.url));
  const remembered = [];
  for (const url of list) {
    if (seen.has(url)) continue;
    seen.add(url);
    remembered.push({ kind: 'relay', url, remembered: true });
  }
  return { set, remembered };
}

/** every id that canonicalizes to the coordinator's id — its alias-graph predecessors plus itself.
 * Read from `lib/machine-identity-continuity.js`'s synchronous `aliasesOf` (a LEAF over `./env-flags` and
 * `./instance-id-shape`), resolved LAZILY so requiring this file closes no boot-order edge. A tree with
 * no alias graph (or an unknown id) is `[]` — the honest no-alias answer.
 */
function _coordinatorAliases(coordinatorId) {
  try {
    const continuity = require('./machine-identity-continuity');
    const ids = typeof continuity.aliasesOf === 'function' ? continuity.aliasesOf(coordinatorId) : [];
    return Array.isArray(ids) ? ids : [];
  } catch {
    return []; // expected: no alias graph in this tree ⇒ no predecessor ids to union
  }
}

/** + is `url` proven to be served by `coordinatorId`? Synchronous read of the
 * cached verdict; a miss kicks ONE background proof (never awaited — the plan read must not block on
 * the network) and answers `false` until the verdict lands.
 * The proof runs through the ONE shared "learn from a verified origin" helper
 * (`lib/verified-origin-identity.js`), so a pass persists the manifest's `peer.{memberKey,relayOrigins}`
 * (with `{peerSource:'manifest'}`, the same call shape lib/hub-bridge-peer.js uses) AND — fill-in only,
 * never replacing an existing pin — the manifest's `lanTls`, so the NEXT plan has a `lan` candidate.
 * A REMEMBERED origin
 * (`opts.remembered`, tagged by `_rememberedState`) is DIALLED AT ONCE — a cache miss seeds an ok
 * verdict for the flat window and STILL kicks the fresh proof alongside, so identity is re-checked
 * off the tick. The proof's own verdict then reconciles: a PASS re-remembers (as today); `origin_foreign`
 * FORGETS the origin and drops it; ANY OTHER failure (probe_failed, http_*, a timeout) keeps the ok
 * verdict — those are what a coordinator restart or a relay hiccup look like. A non-remembered
 * `relay`/`alias` candidate keeps the proof-first behaviour exactly.
 * Opts (all optional, all injected by `startPoolUplinkAtBoot`): `now` (the verdict clock),
 * `linked()` ("the loop has a live link" — keeps a failure's window flat once linked) and
 * `onVerdict(ok, ttlMs)` (the off-tick nudge + retry hook; a cache miss's kick stays synchronous).
 */
function _originVerified(url, coordinatorId, opts = {}) {
  const key = `${coordinatorId}|${url}`;
  const now = _originNow(opts);
  const remembered = opts.remembered === true;
  const cached = _originVerdicts.get(key);
  if (cached && now - cached.at < (Number(cached.ttlMs) || ORIGIN_VERDICT_TTL_MS)) return cached.ok === true;
  // a remembered origin with no live ok verdict is seeded ok and dialled on this very read,
  // while the fresh proof below runs alongside. An `origin_foreign` verdict is not re-seeded (identity
  // is not a transport fact): it is kept until the origin is re-proven or forgotten.
  let seeded = cached;
  if (remembered && !(cached && cached.ok === true)) {
    seeded = { ok: true, at: now, ttlMs: ORIGIN_VERDICT_TTL_MS, fails: 0, code: 'seeded', remembered: true, seeded: true, kind: String(opts.kind || ''), cause: '', proofOk: true };
    _originVerdicts.set(key, seeded);
  }
  if (!_originProbes.has(key)) {
    _originProbes.add(key);
    Promise.resolve()
      .then(async () => {
        const learn = typeof opts.learnIdentity === 'function'
          ? opts.learnIdentity
          : require('./verified-origin-identity').learnIdentityFromVerifiedOrigin;
        const verdict = await learn(coordinatorId, [url], {
          verifyOriginIdentity: opts.verifyOriginIdentity,
          upsertMachineRow: opts.upsertMachineRow,
          rowFor: () => opts.row || null,
        });
        const ok = !!(verdict && verdict.ok === true);
        const code = String((verdict && verdict.code) || 'probe_failed');
        // reconcile the proof against the memory. Only `origin_foreign` demotes a remembered origin;
        // every other failure keeps it dialled (a coordinator restart / relay hiccup is not a demotion).
        let effectiveOk = ok;
        if (!ok && code === ORIGIN_FOREIGN_CODE) {
          _forgetForeignOrigin(opts, coordinatorId, url);
        } else if (!ok && remembered) {
          effectiveOk = true;
        }
        // the failure count is CONSECUTIVE — a pass resets it, so the escalating window restarts
        // the moment the relay proves again. A kept-ok remembered origin holds the flat window.
        const prev = _originVerdicts.get(key);
        const fails = ok ? 0 : (prev && prev.fails ? prev.fails : 0) + 1;
        // the run's FIRST-failure time, kept across the run and reset by a pass — what the
        // one-line log's `since=` names.
        const since = ok ? 0 : ((prev && prev.since) || _originNow(opts));
        const ttlMs = effectiveOk ? ORIGIN_VERDICT_TTL_MS : _originProofTtlMs(opts, fails);
        // `kind`/`cause`/`proofOk` ride the verdict so the relay-EDGE reader (`_readRelayEdge`) can tell
        // a relay-class RESET failure from any other outcome. `proofOk` is the RAW result: a remembered
        // origin kept dialled (`ok`) still PROVED failure, and the edge refusing is about the proof.
        _originVerdicts.set(key, { ok: effectiveOk, at: _originNow(opts), ttlMs, fails, since, code, remembered, kind: String(opts.kind || ''), cause: String((verdict && verdict.cause) || ''), proofOk: ok });
        _logOriginVerdictChange(key, String(opts.kind || ''), ok, code, {
          cause: String((verdict && verdict.cause) || ''),
          fails,
          since,
          now: _originNow(opts),
        });
        // A PASS on a relay/alias candidate writes the origin to
        // the memory file, so a row that later loses it can be offered it again. A FAILURE writes nothing.
        _rememberProvenOrigin(opts, coordinatorId, url, ok);
        _notifyOriginVerdict(opts, effectiveOk, ttlMs, ok);
      })
      .catch(() => { /* expected: the helper never rejects — a failed proof just leaves no verdict */ })
      .finally(() => { _originProbes.delete(key); });
  }
  // a remembered origin with no live verdict was just SEEDED ok, so it is dialled on THIS read
  // (its proof runs alongside); every other path answers from the cache it read (a miss is `false`).
  return seeded ? seeded.ok === true : false;
}

/** does THIS box hold
 * a READY control link to `coordinatorId` as one of its OWN boxes? This is the MEMBER → COORDINATOR
 * direction: this box dialled the coordinator, so the link says nothing about whether the coordinator
 * can dial this box back. It is therefore only ever CORROBORATION (see `probeReader`, which pairs it
 * with the uplink being linked) — never proof of reachability on its own. `box.hubLinkKinds` reads the
 * opposite direction (this box's map of hubs that dialled IT) and is the signal the probe actually
 * rests on. `lib/remote-machine-link.js` is resolved LAZILY inside the reader (no new boot-order
 * edge): the require is caught, and a tree with no link module (or a `linkFor` that throws) is simply
 * "no ready control link". A test injects `machineLink` instead (see `startPoolUplinkAtBoot`'s options).
 * @param {string} coordinatorId
 * @param {object} [machineLink] lib/remote-machine-link, or a test double with `linkFor`
 * @returns {boolean} `true` only for a link whose `ready === true`
 */
function _hubSideLinkReady(coordinatorId, machineLink) {
  try {
    const linkModule = machineLink || require('./remote-machine-link');
    if (!linkModule || typeof linkModule.linkFor !== 'function') return false;
    const link = linkModule.linkFor(coordinatorId);
    return !!(link && link.ready === true);
  } catch {
    return false; // expected: no link module (or a throw inside it) ⇒ no ready control link to the coordinator
  }
}

/**
 * does an off-LAN member keep a relay/alias candidate whose proof FAILED?
 *
 * An outbound-only member was suspended and every relay proof then failed `probe_failed`, and because the
 * relay candidate was not `remembered` the old "prove it or drop it" filter
 * removed it — so every subsequent dial named only the coordinator's LAN url, which the member cannot
 * reach off the coordinator's LAN. An outbound-only member has NO LAN route, so a TRANSPORT-class
 * failure is not a reason to forget its only lane: only `origin_foreign` demotes it (a different
 * instance answered — identity is not a transport fact).
 *
 * A candidate with NO verdict yet is NOT kept: it stays proof-first until its first proof lands, exactly
 * as before, so a cold boot still dials only what it has proven (the caller's plan is unchanged until a
 * verdict exists).
 *
 * @param {string} coordinatorId
 * @param {string} url
 * @returns {boolean} true when a cached FAILURE for this key is transport-class (not `origin_foreign`)
 */
function _keepsFailedOffLanCandidate(coordinatorId, url) {
  const verdict = _originVerdicts.get(`${coordinatorId}|${url}`);
  if (!verdict || verdict.ok === true) return false; // no verdict yet, or a pass — not this rule
  const code = String(verdict.code || '');
  return code !== '' && code !== ORIGIN_FOREIGN_CODE;
}

/** the pool uplink's PRODUCTION logger. `lib/pool-uplink.js` only ever logs through
 * an injected `logger`, and this wiring must pass one or a member's dial activity leaves no
 * `[pool-uplink]` lines on its own log. One line per state change, on the box's
 * own console, matching the neighbouring modules' `console.warn('[machine-registry] …')` style. Every
 * call is guarded: a logging fault must never break the dial loop.
 * Exported (and used below) so the boot test can assert the production wiring really passes it.
 * @returns {{info: Function, warn: Function}}
 */
function poolUplinkLogger() {
  const guarded = (sink) => (message, meta) => {
    try { sink(message, meta); } catch { /* expected: a logging fault never breaks the loop */ }
  };
  return {
    info: guarded((message, meta) => console.log(message, meta)),
    warn: guarded((message, meta) => console.warn(message, meta)),
  };
}

/** Start the pool uplink beside the population runtime, after the boot ladder's machine-pool read has
 * settled. Keeps the MODULE on `S.poolUplink` (so shutdown can stop it) and returns it.
 * @param {object} S                 the boot state: populationConfiguration / machineRegistry / dbModule /
 *                                   populationSelfInstanceId / _listenerServers / _ctmStartTime
 * @param {object} [deps]
 * @param {object} [deps.refreshSession] server/parts/47-refresh-session — the canonical manifest build
 * @param {object} [deps.reachApi]       lib/api/reach — its `_defaultSelfIdentity()` is the name fallback
 * @param {() => number} [deps.now]      the clock (injected so a test can drive the boot grace)
 * @param {string|((row:object|null) => string)} [deps.aliasOrigin] the coordinator alias anchor, else
 *                                   `coordinatorAliasOrigin({relayOrigins: row.peer.relayOrigins})` — a
 *                                   harness seam so a test can point the anchor at a local stub;
 *                                   production never passes it
 * @param {{info: Function, warn: Function}|null} [deps.logger] the logger. DEFAULTS to
 *                                   `poolUplinkLogger()` (the production console logger) — the seam a
 *                                   test uses to assert (or silence) the wiring; `null` silences it.
 * @param {object} [deps.machineLink] lib/remote-machine-link: the probe reads its READY control
 *                                   link to the coordinator as a second reachability fact. DEFAULTS to
 *                                   `require('./remote-machine-link')` (resolved LAZILY inside the
 *                                   probe reader); a test injects a `{linkFor}` double.
 * @param {object} [deps.mesh]: the link mesh (lib/pool-link-mesh.js). DEFAULTS to a
 *                                   real one built here from THIS boot's readers; a test injects a double
 *                                   (or `null` to skip the mesh entirely).
 * @param {Function} [deps.meshDialerFactory] the mesh's per-peer dialer factory (test seam). DEFAULTS to
 *                                   a bound `uplink.createPoolDialer` (bearer + the same loopback ingress
 *                                   the uplink uses); production never passes it.
 * @param {Function} [deps.outboundOnly] is the outbound-only policy in force
 *                                   (`lib/outbound-only.js` by default)? Passed straight to `uplink.start`.
 * @param {Function} [deps.setTimeout] [deps.clearTimeout] the off-tick verdict-retry timers (the
 *                                   real ones by default); a test drives them by hand.
 * @returns {object} the pool-uplink module (`lib/pool-uplink.js`)
 */
function startPoolUplinkAtBoot(S, { refreshSession, reachApi, now = Date.now, verifyOriginIdentity: verifyOriginIdentityDep, upsertMachineRow: upsertMachineRowDep, dialer: dialerDep, aliasOrigin: aliasOriginDep, logger: loggerDep, machineLink: machineLinkDep, mesh: meshDep, meshDialerFactory: meshDialerFactoryDep, outboundOnly: outboundOnlyDep, setTimeout: setTimeoutDep, clearTimeout: clearTimeoutDep } = {}) {
  // test seams (otherwise the real modules below). Kept as one object so `_poolPlan` passes exactly
  // the proof deps and never a partially-injected set. `dialer` replaces the built pool dialer in a
  // test (a fake transport); `aliasOrigin` replaces the coordinator alias anchor this process would
  // derive from the relay wiring — production never passes either.
  const deps_ = { verifyOriginIdentity: verifyOriginIdentityDep, upsertMachineRow: upsertMachineRowDep };
  // the ONE outbound-only reader — the same value `uplink.start` gets, so the plan
  // filter and the dial rule can never disagree. `outboundOnlyDep` is the test seam; production passes
  // nothing and reads lib/outbound-only.js. Never throws: an unreadable policy is "not in force", the
  // safe direction (the earlier plan behaviour).
  const outboundOnlyReader = outboundOnlyDep || (() => require('./outbound-only').outboundOnlyInForce());
  const _outboundOnlyNow = () => {
    try { return outboundOnlyReader() === true; } catch { return false; /* expected: unreadable policy ⇒ not in force */ }
  };
  const aliasOriginOf = typeof aliasOriginDep === 'function'
    ? aliasOriginDep
    : (row) => (typeof aliasOriginDep === 'string'
      ? aliasOriginDep
      // the alias base domain is derived from a relay origin this box already knows — its
      // OWN advertised origin first (`_ownRelayOrigins`, read lazily), the coordinator row's own
      // `peer.relayOrigins` as the fallback the roster handed over.
      : coordinatorAliasOrigin({
        relayOrigins: row && row.peer && row.peer.relayOrigins,
        ownRelayOrigins: _ownRelayOrigins(),
      }));
  // `_poolPlan()`: this box's APPLIED assignment (its own pool) + the coordinator's row, urls
  // LAN-first; a throw is `null`.
  const _poolPlan = () => {
    const population = S.populationConfiguration.currentPopulationConfiguration();
    const assignment = population && population.configured === true ? population.assignment : null;
    if (!assignment || String(assignment.poolId) !== String(S.populationConfiguration.activePoolId() || '')) return null;
    const coordinatorId = String(assignment.coordinatorIds[0] || '');
    if (!coordinatorId) return null;
    const row = ((S.machineRegistry.listMachines({ db: S.dbModule }) || {}).machines || [])
      .find((r) => String(r && r.instanceId) === coordinatorId) || null;
    // + the shared
    // APPLICATION dial list plus the coordinator alias anchor. A coordinator row WITH a pinned LAN url
    // dials that (and the reach dial rides the tunnel off-LAN); the `relay`/`alias` bridge candidates
    // survive only as the bootstrap for a row with no pin — and then only once has proven them
    // (verdicts cached 60 s; the proof runs off the tick).
    // `bootstrap:true` is explicit (defaults it to false): this uplink is a self-authenticating
    // route, so a row with NO pin may still dial its relay origin / the alias — proves each one
    // below before it is dialled.
    const candidates = applicationDialCandidates(row, { aliasOrigin: aliasOriginOf(row), bootstrap: true, keepRelayWhenPinned: true });
    // the origin a PAST proof
    // passed for this coordinator is offered as a `relay` candidate on EVERY plan read — a row that
    // has since lost it (`peer:{}`, `lanTls:null`, own relay off) is not the only case, and a row whose
    // own relay is now DEAD must not HIDE the remembered one. The id is unioned with its alias-graph
    // predecessors (`_coordinatorAliases`) and tagged `remembered:true`, which `_originVerified`
    // reads to dial it at once and re-prove it alongside. Still a CANDIDATE, not an unproven dial:
    // the proof runs on this same read.
    const memory = _rememberedState(coordinatorId, candidates, _coordinatorAliases(coordinatorId));
    // A ROW relay or the ALIAS candidate whose url ALSO has a passing
    // proof on disk is remembered too — tag it in place so the seed and keep-ok rules apply (an alias
    // proof that fails `probe_failed`, e.g. when the network changes, must not collapse the plan to
    // LAN-only). The existing candidate keeps its own position and kind; only `memory.remembered` is appended.
    const tagged = memory.set.size
      ? candidates.map((candidate) => (
        (candidate.kind === 'relay' || candidate.kind === 'alias') && memory.set.has(candidate.url)
          ? { ...candidate, remembered: true }
          : candidate))
      : candidates;
    // (e): the loopback-forward candidates stay LAST — a remembered relay is a REAL address, so it
    // is inserted before them (never after: lib/reach-dialer.js walks the list strictly in order, so a
    // dead `*.localhost` forward first would spend the cycle before the working origin —).
    const loopbackAt = tagged.findIndex((candidate) => candidate.kind === 'loopback');
    const insertAt = loopbackAt === -1 ? tagged.length : loopbackAt;
    const dialCandidates = memory.remembered.length
      ? [...tagged.slice(0, insertAt), ...memory.remembered, ...tagged.slice(insertAt)]
      : tagged;
    const proofOpts = {
      row,
      // (this change): the verdict clock, the "is a link standing?" reader (keeps a FAILURE's window flat
      // once linked) and the verdict hook (re-reads the plan off the tick, and bounds a failure's retry).
      // All three are boot-closure functions below; production and a harness get the same ones.
      now,
      linked: _isLinked,
      onVerdict: _onVerdict,
      verifyOriginIdentity: deps_.verifyOriginIdentity,
      upsertMachineRow: deps_.upsertMachineRow || ((r, o) => require('../db-owner-client').upsertMachineRow(r, o)),
    };
    // a relay/alias candidate is admitted on a PASSING proof; an off-LAN (outbound-only)
    // member ALSO keeps one whose proof failed for a transport reason (`_keepsFailedOffLanCandidate`) —
    // only `origin_foreign` demotes it. `_originVerified` MUST still be called for every relay/alias
    // candidate whatever the verdict, so the proof keeps running (and logging) off the tick and a fresh
    // proof is what re-admits a candidate. A kept failure goes AFTER every candidate with a passing
    // proof and BEFORE the loopback forwards (a dead `*.localhost` forward stays last).
    const offLan = _outboundOnlyNow();
    const kept = [];
    const keptFailed = [];
    for (const candidate of dialCandidates) {
      if (candidate.kind !== 'relay' && candidate.kind !== 'alias') { kept.push(candidate); continue; }
      const proven = _originVerified(candidate.url, coordinatorId, { ...proofOpts, kind: candidate.kind, remembered: candidate.remembered === true });
      if (proven) { kept.push(candidate); continue; }
      if (offLan && _keepsFailedOffLanCandidate(coordinatorId, candidate.url)) keptFailed.push(candidate);
    }
    const lastLoopbackAt = kept.findIndex((candidate) => candidate.kind === 'loopback');
    const keptFailedAt = lastLoopbackAt === -1 ? kept.length : lastLoopbackAt;
    const keptOrdered = keptFailed.length
      ? [...kept.slice(0, keptFailedAt), ...keptFailed, ...kept.slice(keptFailedAt)]
      : kept;
    // the candidate KINDS ride beside the urls so the uplink's one-line-per-change
    // log can name them. A kind is a literal ('lan'|'other'|'relay'|'alias'|'loopback') — never a url,
    // a header or a credential — so it is safe to log where a url is not.
    // the relay-EDGE reader keys its proof verdicts by THIS coordinator, so remember it here
    // (cheaply, on the plan read) rather than re-reading the plan from a status call.
    _relayEdgeCoordinatorId = coordinatorId;
    return {
      coordinatorId,
      row,
      urls: keptOrdered.map((candidate) => candidate.url),
      candidateKinds: keptOrdered.map((candidate) => candidate.kind),
    };
  };
  const box = require('./hub-bridge-box');
  const uplink = S.poolUplink = require('./pool-uplink');
  _bootUplink = uplink; // the module-level handle `outboundLinkStatus()` reads (beside `_bootMesh`)
  const startedAt = now();
  const graceMs = 2 * require('./hub-bridge-mesh').MESH_INTERVAL_MS;
  const read = () => { try { return _poolPlan(); } catch { return null; } };
  // (off-LAN boot walk): the two
  // off-tick hooks that keep an off-LAN member from waiting a whole 30 s tick per proof attempt. The
  // relay/alias candidates are gated on a proof that runs OFF the tick (`_originVerified`), so without
  // these the FIRST plan names only the dead LAN candidate and the loop re-aims onto relay no sooner
  // than the second tick. Neither hook reads the outbound-only fact:
  //   * `_onVerdict` re-reads the plan the moment a proof LANDS — a candidate the proof just admitted is
  //     dialled at once, not on the next tick. A PROVEN candidate goes through `uplink.redial()` (ONE
  //     fresh dial, no churn); every other verdict goes through the gentle `_nudgeTick()` below;
  //   * while the loop has NO live link, a FAILED proof is retried on the helper's own window
  //     (`PROOF_RETRY` 2,4,8,…60 s, `lib/verified-origin-identity.js`), so a transient failure costs
  //     seconds rather than up to 60 s.
  let _verdictRetryTimer = null;
  let _bootStarted = false;
  // The gentle nudge, not a second dial loop: ONE `uplink.tick()` per landed verdict (or per retry),
  // and only while the uplink is armed. `tick()` runs this box's own rules unchanged — the 30 s tick
  // remains the pacing; this only makes visible at once a plan a proof just changed.
  function _nudgeTick() {
    if (!_bootStarted) return;
    try {
      const st = uplink.status();
      if (!st || st.armed !== true) return; // pre-boot / stopped ⇒ nothing to re-decide
      uplink.tick();
    } catch { /* expected: a nudge fault never breaks the proof */ }
  }
  function _clearVerdictRetry() {
    if (_verdictRetryTimer === null) return;
    try { (clearTimeoutDep || clearTimeout)(_verdictRetryTimer); } catch { /* expected: an already-fired timer */ }
    _verdictRetryTimer = null;
  }
  function _onVerdict(ok, ttlMs, proven) {
    _clearVerdictRetry();
    if (ok === true) {
      // `proven` is the RAW result: a remembered origin that FAILS probe_failed keeps ok=true but
      // did not become proven, so it must not churn the loop (see `_notifyOriginVerdict`).
      if (proven === true) {
        // A candidate that BECOMES
        // PROVEN while the uplink is NOT linked forces a fresh dial NOW. `_startDial`'s `dialing` latch
        // plus a reach dialer backing off on a standing loop swallow the ordinary rules when the plan's
        // url LIST did not change, so proofs can pass with no dial until a boot. `redial` itself
        // re-reads the plan (so a candidate the proof just admitted is picked up), stops the stale loop
        // and starts ONE fresh one; it is a no-op when
        // already linked, and never fights the owner's drop.
        //
        // `redial` runs BEFORE the nudge: the nudge's own tick would stop and restart the loop a SECOND
        // time on a plan whose LIST just changed (the boot-walk churn — two stops, three starts).
        // After `redial` has re-dialled on the current plan the nudge is a no-op, but it still runs the
        // rule machine the way every other verdict does (the tick is idempotent on an unchanged list).
        try {
          uplink.redial('proof_proven');
        } catch { /* expected: a redial fault never breaks the proof */ }
        _nudgeTick();
        return; // a pass re-dials the loop now; nothing left to retry
      }
      _nudgeTick(); // ok but not proven (a remembered origin kept dialled): re-read the plan, keep it visible
      return;
    }
    _nudgeTick();
    const delay = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : ORIGIN_VERDICT_TTL_MS;
    try {
      _verdictRetryTimer = (setTimeoutDep || setTimeout)(() => { _verdictRetryTimer = null; _nudgeTick(); }, delay);
      if (_verdictRetryTimer && typeof _verdictRetryTimer.unref === 'function') _verdictRetryTimer.unref();
    } catch { /* expected: a timer fault never breaks the proof */ }
  }
  function _isLinked() {
    try {
      const st = uplink.status();
      const rows = st && Array.isArray(st.dialer) ? st.dialer : [];
      return rows.some((row) => row && row.state === 'connected');
    } catch {
      return false; // expected: an unreadable uplink is "not linked" — a failed proof may then retry sooner
    }
  }
  // a wake / network change invalidates
  // the coordinator's TRANSPORT-class proof failures (a relay hiccup, a coordinator restart — exactly
  // what a changed network may have healed) and re-reads the plan at once, so a failed origin is
  // re-proven within one tick instead of waiting out its verdict window. Handed to the reach dialer
  // (`lib/pool-uplink.js` forwards it), which calls it off its own link watch. Every part is guarded:
  // a fault here must never break the dialer's probe or redial.
  let _lastLinkChangeAt = -Infinity;
  function _onLinkChange() {
    let plan = null;
    try {
      plan = read();
      if (plan && plan.coordinatorId) {
        clearTransportFailVerdicts(plan.coordinatorId);
        // a network change is exactly when a fresh proof must be READ, even when it
        // fails identically to the last one — drop this coordinator's logged lines so it prints.
        _resetOriginLogStamps(plan.coordinatorId);
      }
    } catch { /* expected: an unreadable plan clears nothing, never a fault in the dialer */ }
    // A wake clears transport-failure verdicts, resets the proof
    // backoff, and re-proves at once. `clearTransportFailVerdicts` only forgets the shared helper's own
    // cache when it dropped a verdict, and an OK verdict for a remembered origin is deliberately kept
    // so a wake with nothing to drop could not re-prove: the relay
    // proof would be answered from the helper's 2,4,8,…60 s retry cache and never reach the network.
    // `forgetFailedVerdicts` is the helper's OWN documented network-change hook
    // (`lib/verified-origin-identity.js:66-71`: "a NETWORK CHANGE … forgets every FAILED verdict");
    // a PASS is kept, so this only un-sticks a failing origin.
    try {
      require('./verified-origin-identity').forgetFailedVerdicts();
    } catch { /* expected: no helper in this tree ⇒ nothing cached to forget */ }
    // A wake is usually reported once and the interface map then moves a moment later, so
    // the two events would each re-prove (and each re-dial). Coalesce them: the verdicts are cleared
    // unconditionally, but the re-prove/tick/redial below fires at most once per window.
    const at = Number(now()) || 0;
    if (at - _lastLinkChangeAt < LINK_CHANGE_DEBOUNCE_MS) return;
    _lastLinkChangeAt = at;
    // A wake means the link is SUSPECT — dial now rather than
    // waiting out the 30 s tick. `redial` refuses on its own for an armed-but-unusable plan, for a
    // dropped uplink, and for a loop that already reports a connected row, so this never tears down a
    // healthy attach: a wake over a live link is a no-op.
    //
    // `redial` runs BEFORE the nudge, exactly as in `_onVerdict`: redial re-reads the plan itself, so if
    // the changed network just made a candidate provable the ONE fresh dial it starts is on that plan.
    // Running the nudge first would instead let its own re-aim start a loop on the new list and then have
    // redial start a SECOND one — the same churn the P0 fix removes from `_onVerdict`.
    try {
      if (plan) uplink.redial('link_change');
    } catch { /* expected: a redial fault never breaks the dialer's probe */ }
    _nudgeTick();
  }
  // first listener, as lib/api/reach.js: emit('connection') needs no listening state
  const listening = (Array.isArray(S._listenerServers) && S._listenerServers[0]) || null;
  // the ingress target is
  // the process-wide UNBOUND app server (server/init/06.js `S._reachAppServer`), never a TCP
  // listener. A reach CONNECT stream carries PLAIN HTTP — the coordinator's egress is
  // `http://127.0.0.1:<port>` by construction — so on a member whose CTM listens over TLS
  // (`listening.server` is then an https.Server) handing it the stream would make every tunnelled
  // request die as an empty reply, leaving the coordinator unable to reach or replicate to that
  // member. The listener stays only as the FALLBACK for a caller that has no app server wired.
  const ingressTarget = S._reachAppServer || (listening ? listening.server : null);
  // the ONE self-name reader the uplink's dialer AND every mesh dialer share, so a link
  // filed by either announces the same display name (the canonical manifest's, else the default).
  const selfNameOf = () => {
    let name = '';
    try {
      const m = refreshSession._buildInstanceManifest(null, Math.floor((now() - S._ctmStartTime) / 1000));
      name = String((m && m.executionHost && m.executionHost.displayName) || '');
    } catch { /* expected: the canonical manifest build's fallback name */ }
    return name || reachApi._defaultSelfIdentity().displayName;
  };
  // kick the identity proofs OFF the first tick. The plan read kicks a proof synchronously and the
  // proof runs in the background (the read never waits on it), so pre-warming here starts the relay/alias
  // proofs at boot rather than only from the first dial — and the nudge above admits them the instant
  // they land. `read()` never throws (it catches its own plan faults).
  read();
  uplink.start({
    assignment: () => {
      const p = read();
      return p && { coordinatorId: p.coordinatorId, selfId: S.populationSelfInstanceId(), urls: p.urls };
    },
    // the candidate KINDS the one-line-per-change log names, on their OWN reader —
    // `assignment()`'s exact shape is a contract other tests pin (tests/machines-reach.test.js), and a
    // kind is a literal ('lan'|'other'|'relay'|'alias'|'loopback') where a url is not loggable.
    candidateKinds: () => {
      const p = read();
      return p ? p.candidateKinds : null;
    },
    probeReader: () => {
      if (!box.isEnabled() || now() - startedAt < graceMs) return null; // bridge off / boot grace = UNKNOWN
      const p = read();
      if (!p) return { reachable: false, lan: false };
      const kinds = box.hubLinkKinds(p.coordinatorId);
      // ALSO reachable when THIS box holds a READY control link to the coordinator as its own box (the
      // hub side of the same socket) — but ONLY while this member's own uplink is LINKED. `kinds` is
      // this box's map of hubs that dialled IT, i.e. links the COORDINATOR opened to reach this box, so
      // it is the genuine "the coordinator can reach me" signal (empty on a hub). The hub-side link is
      // the OPPOSITE direction: this box dialled IT, so on its own it proves only member → coordinator —
      // the coordinator reaches a member over the member's own url (lib/remote-machine-link-retarget.js
      // dials the member's persisted url, or its uplink egress), never over a link the member dialled.
      // Counting it alone held the probe at `reachable` for a one-way member (its control link ready, the
      // coordinator unable to dial it), so `unreachableTicks` never reached CONSECUTIVE_TICKS and its
      // uplink — its only way in — never started. A LINKED uplink already proves the coordinator reaches
      // this box over it, so the hub-side link is only ever corroboration of that, never reachability on
      // its own.
      // `linked` (uplinkSummary) is NOT changed: it still means "linked over this member's uplink".
      const hubSide = _hubSideLinkReady(p.coordinatorId, machineLinkDep) && _isLinked();
      return { reachable: kinds.direct === true || kinds.uplink === true || hubSide === true, lan: false };
    },
    lanReader: () => {
      const row = (read() || {}).row;
      return !!(row && row.health === 'reachable' && row.lastProbePath && row.lastProbePath.kind === 'local_network');
    },
    // when the owner-set
    // machine_self.outbound_only fact (and the CTM_OUTBOUND_ONLY_POLICY kill switch) is in force, the
    // uplink dials on the first tick and is never stopped by LAN reach — it is this member's only reach
    // path. The one accessor resolves the fact lazily (lib/machine-self.js is configured at init/13).
    // `outboundOnlyDep` is the test seam; production passes nothing.
    outboundOnly: outboundOnlyReader,
    dialer: dialerDep || uplink.createPoolDialer({
      // the pool dialer dials member rows, whose LAN https url is self-signed —
      // dial through the process row-pinned fetch, resolved lazily per dial.
      fetchImpl: (u, i) => require('./peer-row-fetch').peerRowFetch(u, i),
      httpServer: ingressTarget,
      // the SAME id the `assignment()` reader
      // above reports as `selfId` — the one population identity. `createPoolDialer` has no
      // env-derived default any more, so this is what keeps the announce and the attach under
      // the member's real id instead of the `ctm-unknown-host-3456` placeholder.
      selfId: () => S.populationSelfInstanceId(),
      selfName: selfNameOf,
      // the reach dialer calls this off its own link watch; the closure clears the
      // coordinator's transport-class proof failures and re-reads the plan at once. Injected, never
      // required (lib/pool-uplink.js must not require this module — that would close a cycle).
      onLinkChange: _onLinkChange,
      // Cap the reconnect ladder while a candidate for THIS coordinator is proven.
      provenBackoff: () => {
        try {
          const p = read();
          return p ? hasProvenCandidate(p.coordinatorId) : false;
        } catch {
          return false; // expected: an unreadable plan caps nothing — the 60 s ceiling stands
        }
      },
    }),
    // the wiring the incident found MISSING — `uplink.start` was passed no logger,
    // so `lib/pool-uplink.js` wrote nothing and a member dialled a dead loopback forward for days with
    // ZERO `[pool-uplink]` lines on its own log. One line per state change, on the box's own console.
    // `loggerDep` is the test seam; production passes nothing and gets the console logger.
    logger: loggerDep === undefined ? poolUplinkLogger() : loggerDep,
    // the relay EDGE's own verdict (see `_readRelayEdge`): the uplink's `status()` exposes it, so the
    // Machines page can say the relay is refusing new connections instead of only "this computer can't
    // reach the coordinator". The reader is also where the ONE entry/exit line is printed, because a
    // status read is what has the whole set of landed verdicts in hand.
    relayEdge: () => _readRelayEdge(now()),
  });
  _bootStarted = true; // verdicts may nudge the loop only once it is armed
  // stop the off-tick verdict retry with the uplink — a later `uplink.stop()` clears any pending
  // timer. (A stray timer is harmless anyway: `_nudgeTick` no-ops unless the uplink is armed.)
  _chainStopCleanup(uplink, _clearVerdictRetry);

  // start the LINK MESH
  // beside the uplink — ONE outbound link per enabled POOL peer ≠ self ≠ coordinator, reconciled every
  // 30 s, started only while `outboundOnlyInForce()`. A normal member dials nothing (the fact is off),
  // so this is inert until the owner sets the fact. Kept on `S.poolLinkMesh` beside `S.poolUplink`.
  const meshDialerFactory = typeof meshDialerFactoryDep === 'function' ? meshDialerFactoryDep
    : () => uplink.createPoolDialer({
      // The SAME fetch and loopback ingress the uplink dials with — a mesh link serves its peer's
      // requests into that loopback target, so the mesh opens no listener of its own.
      fetchImpl: (u, i) => require('./peer-row-fetch').peerRowFetch(u, i),
      httpServer: ingressTarget,
      selfId: () => S.populationSelfInstanceId(),
      selfName: selfNameOf,
    });
  const mesh = meshDep === null ? null : (meshDep || require('./pool-link-mesh').createPoolLinkMesh({
    // the roster is the POOL membership — keyed by instance id, never by url. A machine the
    // registry knows but the pool does not is not a peer and gets no link.
    roster: () => {
      const pool = require('./machine-pool').getMachinePool();
      const rows = ((S.machineRegistry.listMachines({ db: S.dbModule }) || {}).machines) || [];
      return rows.filter((row) => row && pool && typeof pool.isMember === 'function' && pool.isMember(String(row.instanceId || '')));
    },
    selfId: () => S.populationSelfInstanceId(),
    coordinatorId: () => { const p = read(); return p ? p.coordinatorId : ''; },
    // the SAME policy reader the uplink uses — one accessor, so the two can never disagree.
    outboundOnly: () => require('./outbound-only').outboundOnlyInForce(),
    // reconcile on the fact's OWN change as well as on the 30 s tick, so an owner flip is applied at
    // once (the mesh's `stop()` drops the subscription).
    onOutboundOnlyChange: require('./outbound-only').onOutboundOnlyChange,
    dialerFactory: meshDialerFactory,
    logger: loggerDep === undefined ? poolUplinkLogger() : loggerDep,
  }));
  if (mesh && typeof mesh.start === 'function') {
    S.poolLinkMesh = mesh;
    _bootMesh = mesh;
    mesh.start();
    _chainMeshStopOnUplink(uplink);
  }
  return uplink;
}

/** "stop on shutdown": the shutdown path — server/parts/47-refresh-session.js — stops only
 * `S.poolUplink`, and that file is outside this change's scope. Rather than leave the mesh's 30 s timer
 * and its links un-stopped, the module that owns BOTH chains the mesh's stop onto the uplink module's
 * `stop`, ONCE per process (guarded by a non-enumerable marker). The wrapper reads the module-level
 * `_bootMesh`, so a later `startPoolUplinkAtBoot` in the same process chains the LATEST mesh.
 */
let _bootMesh = null;
// ("Status "): the module-level
// UPLINK handle, set once per process by `startPoolUplinkAtBoot` beside `_bootMesh`. The machine-self
// status route (lib/api/machine-pool/parts/01-refuse-non.js `handleMachineSelfGet`) runs on a
// DIFFERENT boot-state object than this one, so it cannot read `S.poolUplink`; this handle is how the
// one status read reaches the two chains that own the links. Read-only.
let _bootUplink = null;

/** The shipped link mesh for this process, or null (before boot, or in a harness that passed one). */
function currentPoolLinkMesh() {
  return _bootMesh;
}

/** The shipped pool-uplink module for this process, or null before boot. */
function currentPoolUplink() {
  return _bootUplink;
}

/** Normalize a dial url's origin so an attach url and the plan base that produced it compare equal:
 * `ws://h:p/api/reach/attach` and `http://h:p` name the SAME origin, as do `wss:`/`https:` (the plan
 * holds `http(s)` origins; lib/reach-dialer.js turns each into its `ws(s)` attach url). '' for an
 * unparsable url. */
function _dialOrigin(url) {
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    return parsed.origin;
  } catch {
    return ''; // expected: an unparsable url names no origin
  }
}

/** The KIND of the url the LIVE socket is connected on, or '' — the parallel-array derivation
 * `_uplinkLinkRow` uses (the plan's `urls`/`candidateKinds` name the kind of the origin the dialer
 * actually attached on), read here as the one fact the restart warning needs. The dialer row carries the
 * `ws(s)` attach url and the plan carries its `http(s)` base, so both sides are origin-normalized
 * (`_dialOrigin`) before they are compared. Never throws. */
function _liveLinkKind(status) {
  const dialerRows = Array.isArray(status && status.dialer) ? status.dialer : [];
  const liveRow = dialerRows.find((row) => row && row.state === 'connected');
  if (!liveRow || !liveRow.url) return '';
  const origin = _dialOrigin(liveRow.url);
  if (!origin) return '';
  const planKinds = Array.isArray(status.candidateKinds) ? status.candidateKinds : [];
  const planUrls = Array.isArray(status.urls) ? status.urls : [];
  const at = planUrls.findIndex((candidate) => _dialOrigin(candidate) === origin);
  return at >= 0 && planKinds[at] ? String(planKinds[at]) : '';
}

/**
 * The three facts the restart warning reads off this box's pool uplink — `{member, relayEdge,
 * liveKind}` — or `null` when there is no armed uplink to read. `member` is the uplink's own
 * `hasCoordinator` (this box dials a coordinator that is not itself); `relayEdge` is the edge verdict
 * (`{state,since,kinds}` while it refuses new connections, else null); `liveKind` is the KIND of the url
 * the live socket connected on. Read-only and never throws. `uplink` is injected so a caller (and a test)
 * can pin it; unset reads the process's own handle.
 * @param {object} [uplink] lib/pool-uplink module (defaults to `currentPoolUplink()`)
 * @returns {{member:boolean, relayEdge:object|null, liveKind:string}|null}
 */
function relayLastLinkFacts(uplink = currentPoolUplink()) {
  try {
    if (!uplink || typeof uplink.status !== 'function') return null;
    const status = uplink.status();
    if (!status || typeof status !== 'object') return null;
    return {
      member: status.hasCoordinator === true,
      relayEdge: status.relayEdge || null,
      liveKind: _liveLinkKind(status),
    };
  } catch {
    return null; // expected: an unreadable uplink is "no warning", never a failed restart read
  }
}

/** Map the uplink module's own status onto the mesh's link vocabulary (one link state word). */
function _uplinkLinkRow(status) {
  if (!status || status.armed !== true) return null;
  const dialerRows = Array.isArray(status.dialer) ? status.dialer : [];
  const live = dialerRows.some((row) => row && row.state === 'connected');
  let state = 'no_url';
  if (live) state = 'linked';
  else if (String(status.state) === 'dialing') state = 'dialing';
  else if (status.lastError || String(status.state) === 'dial_failed' || String(status.state) === 'no_dialer') state = 'dial_failed';
  const liveRow = dialerRows.find((row) => row && row.state === 'connected');
  let via = '';
  try { via = liveRow && liveRow.url ? new URL(String(liveRow.url)).origin : ''; } catch { via = ''; } // expected: an unparsable url names no origin
  // `kinds` names the KIND of the url the socket actually CONNECTED on (the plan's kinds
  // and urls are parallel arrays), never the plan head — a link that failed over LAN and came up on the
  // relay must read `relay`, not `lan`.
  const planKinds = Array.isArray(status.candidateKinds) ? status.candidateKinds : null;
  const planUrls = Array.isArray(status.urls) ? status.urls : [];
  let viaKind = '';
  if (liveRow && liveRow.url) {
    // The plan holds ORIGINS; the dialer row holds the ws attach url (`wss://host/api/reach/attach`).
    // Match on the origin so the relay row is found and named `relay`.
    const at = planUrls.findIndex((candidate) => {
      try {
        return new URL(String(candidate)).origin === via;
      } catch {
        return false; // expected: an unparsable plan url names no kind
      }
    });
    if (at >= 0 && planKinds && planKinds[at]) viaKind = String(planKinds[at]);
  }
  return {
    peerId: String(status.coordinatorId || ''),
    kind: 'uplink',
    kinds: viaKind ? [viaKind] : planKinds, // the connected url's kind, else the last plan's kinds
    remote: liveRow && liveRow.remote ? String(liveRow.remote) : '', // the REAL peer address:port of the attached socket (the physical path)
    via, // the ORIGIN the live attach went through (a relay origin vs the LAN address); never a credential
    state,
    // The CONNECTED socket's own connect time, so a reconnect the dialer reports
    // moves `since`; with no connected row, the uplink's own last-dial time is the honest fallback.
    since: liveRow ? Number(liveRow.since) || 0 : Number(status.since) || 0,
    lastError: String(status.lastError || ''),
  };
}

/** ("Status "): the machine-self status block — `{ inForce, links, isolated }`.
 * `links` is the mesh's own rows plus the coordinator UPLINK's row (mapped into the same state
 * vocabulary); `isolated` is `inForce && no row reads 'linked'` — the named, never-healed state
 * (no code path opens a listener, tunnel or relay in response).
 * PURE and never throwing: an unreadable chain is simply no row. Fact off ⇒ `inForce:false, links:[],
 * isolated:false`, exactly the shape.
 * @param {object} [deps]
 * @param {boolean} [deps.inForce]  `outbound-only is in force` (lib/outbound-only.js's answer)
 * @param {object}  [deps.uplink]   the pool-uplink module (defaults to `currentPoolUplink()`)
 * @param {object}  [deps.mesh]     the link mesh (defaults to `currentPoolLinkMesh()`)
 * @returns {{inForce:boolean, links:Array<object>, isolated:boolean, uplinkSuspendedUntil:number|null}}
 */
function outboundLinkStatus({ inForce = false, uplink, mesh } = {}) {
  const on = inForce === true;
  const links = [];
  const meshModule = mesh === undefined ? currentPoolLinkMesh() : mesh;
  const uplinkModule = uplink === undefined ? currentPoolUplink() : uplink;
  // ("Owner drops the uplink"): the owner's drop state, read from the ONE uplink module and
  // reported whether or not the outbound-only fact is in force — a `drop` is applicable to any member
  // with an uplink, so the read must not hide behind the fact. The wall time re-dialling resumes at, or
  // null while nothing is suspended. The whole read is guarded: a fault is "no suspension", never a throw.
  let uplinkSuspendedUntil = null;
  try {
    const suspended = uplinkModule && typeof uplinkModule.status === 'function' ? uplinkModule.status() : null;
    if (suspended && suspended.suspended === true && Number(suspended.suspendedUntil) > 0) {
      uplinkSuspendedUntil = Number(suspended.suspendedUntil);
    }
  } catch {
    uplinkSuspendedUntil = null; // expected: an unreadable uplink is "no suspension", never a throw
  }
  if (on) {
    let meshRows = [];
    try {
      meshRows = meshModule && typeof meshModule.status === 'function' ? meshModule.status() : [];
    } catch {
      meshRows = []; // expected: an unreadable mesh is no row, never a throw on the status path
    }
    for (const row of Array.isArray(meshRows) ? meshRows : []) {
      if (!row) continue;
      links.push({
        peerId: String(row.peerId || ''),
        kind: 'mesh',
        state: String(row.state || 'no_url'),
        since: Number(row.since) || 0,
        lastError: String(row.lastError || ''),
      });
    }
    let uplinkStatus = null;
    try {
      uplinkStatus = uplinkModule && typeof uplinkModule.status === 'function' ? uplinkModule.status() : null;
    } catch {
      uplinkStatus = null; // expected: an unreadable uplink is no row, never a throw on the status path
    }
    const row = _uplinkLinkRow(uplinkStatus);
    if (row) links.push(row);
  }
  return { inForce: on, links, isolated: on && !links.some((link) => link.state === 'linked'), uplinkSuspendedUntil };
}

/** run `fn` when the uplink module is stopped, chained ONCE per process onto its `stop`. Cleanup
 * only — the wrapper never changes what `stop()` does; a cleanup fault is swallowed.
 */
function _chainStopCleanup(uplink, fn) {
  if (!uplink || typeof uplink.stop !== 'function' || typeof fn !== 'function') return;
  if (!Array.isArray(uplink.__stopCleanups)) {
    const uplinkStop = uplink.stop;
    Object.defineProperty(uplink, '__stopCleanups', { value: [], enumerable: false, configurable: true });
    uplink.stop = function stopUplinkWithCleanups(...args) {
      for (const cb of uplink.__stopCleanups.slice()) {
        try { cb(); } catch { /* expected: a cleanup fault never blocks the stop */ }
      }
      return uplinkStop.apply(this, args);
    };
  }
  uplink.__stopCleanups.push(fn);
}

function _chainMeshStopOnUplink(uplink) {
  if (!uplink || typeof uplink.stop !== 'function' || uplink.__meshStopChained === true) return;
  const uplinkStop = uplink.stop;
  Object.defineProperty(uplink, '__meshStopChained', { value: true, enumerable: false, configurable: true });
  uplink.stop = function stopUplinkAndMesh(...args) {
    try {
      if (_bootMesh && typeof _bootMesh.stop === 'function') _bootMesh.stop();
    } catch { /* expected: a mesh stop fault never blocks the uplink's own stop */ }
    return uplinkStop.apply(this, args);
  };
}

/** the ONE bounded projection
 * of this box's pool uplink that `GET /api/machines` carries under `selfHub.uplink`, so the Machines
 * page fleet bar can be honest about an away hub without a second route and without a WS frame.
 * Needs THREE facts in one read, all from sources the boot wiring above already reads:
 *   * `state` / `coordinatorId` — the live dial loop's own status;
 * * `linked` — signal: does the coordinator really hold a link over THIS member's uplink
 *     (this box's OWN hub map, the same `hubLinkKinds` the probe reader above consults);
 *   * `openUrl` — the coordinator registry row's dial list, LAST non-LAN entry first, because
 *     `lib/api/machine-pool.js`'s `selfUrls()` keeps the bound addresses/forward first and the public
 *     origin LAST. A row with only LAN urls (or no row at all) reads `''` — never a LAN url.
 * `null` means "nothing to say": no uplink module on `S` at all, or one whose tick loop is not armed.
 * The whole body is guarded: a fault here must never fail `/api/machines`.
 * @param {object} deps
 * @param {object} [deps.S]             the boot state — its `poolUplink` / `machineRegistry` / `dbModule`
 * @param {object} [deps.uplinkModule]  lib/pool-uplink (defaults to `S.poolUplink`)
 * @param {object} [deps.hubBridgeBox]  lib/hub-bridge-box (defaulted lazily, like every require here)
 * @param {Function} [deps.classifyProbePath] lib/machine-access-status' `(url, ctx?)` classifier —
 *                                      `kind === 'local_network'` is the one answer that disqualifies
 * @returns {{state: string, coordinatorId: string, coordinatorName: string, linked: boolean, openUrl: string}|null}
 */
function uplinkSummary({ S, uplinkModule, hubBridgeBox, classifyProbePath } = {}) {
  try {
    const uplink = uplinkModule || (S && S.poolUplink);
    if (!uplink || typeof uplink.status !== 'function') return null;
    const status = uplink.status() || {};
    if (status.armed !== true) return null;
    const coordinatorId = String(status.coordinatorId || '');
    const box = hubBridgeBox || require('./hub-bridge-box');
    const classify = classifyProbePath || require('./machine-access-status').classifyProbePath;
    const registry = S && S.machineRegistry;
    const listed = registry && typeof registry.listMachines === 'function'
      ? (registry.listMachines({ db: S.dbModule }) || {}).machines
      : null;
    const row = (Array.isArray(listed) ? listed : [])
      .find((entry) => entry && String(entry.instanceId) === coordinatorId) || null;
    const urls = row && Array.isArray(row.urls) && row.urls.length ? row.urls : (row && row.url ? [row.url] : []);
    // report the url the LIVE dial loop is actually on, and the candidate KIND that url is.
    // A dead loopback forward the old rule picked is therefore never named "open" while the loop stands
    // on a relay/alias origin. When no loop status is available (an unarmed/absent dialer) fall back to
    // the rule — last non-LAN entry — so every existing reader keeps its answer.
    const dialerRows = Array.isArray(status.dialer) ? status.dialer : [];
    const liveUrl = dialerRows.length && typeof dialerRows[0].url === 'string' ? dialerRows[0].url : '';
    let openUrl = '';
    let via = '';
    if (liveUrl) {
      openUrl = liveUrl;
      const match = memberDialCandidates(row, {
        aliasOrigin: coordinatorAliasOrigin({
          relayOrigins: row && row.peer && row.peer.relayOrigins,
          ownRelayOrigins: _ownRelayOrigins(),
        }),
      }).find((candidate) => candidate.url === liveUrl);
      via = match ? match.kind : '';
    } else {
      for (let i = urls.length - 1; i >= 0; i -= 1) {
        const url = String(urls[i] == null ? '' : urls[i]);
        if (!url) continue;
        if ((classify(url) || {}).kind === 'local_network') continue; // LAN first: keep looking
        openUrl = url;
        break;
      }
    }
    return {
      state: String(status.state || ''),
      coordinatorId,
      coordinatorName: String((row && row.displayName) || ''),
      linked: typeof box.hubLinkKinds === 'function' && box.hubLinkKinds(coordinatorId).uplink === true,
      openUrl,
      // Only present when the live loop names a kind: absent = "unknown", never a fabricated 'row'.
      ...(via ? { via } : {}),
      // the relay EDGE's own verdict, present ONLY while it is refusing new connections —
      // `{state, since, kinds}`. Absent = "no refusal known", so a reader can tell the two apart.
      ...(status.relayEdge ? { relayEdge: status.relayEdge } : {}),
    };
  } catch {
    return null; // expected: any fault here is "no uplink fact", never a failed machines list
  }
}

module.exports = {
  startPoolUplinkAtBoot,
  uplinkSummary,
  poolUplinkLogger,
  // ("Status "): the machine-self status block and the two module-level
  // handles it reads (the route's boot state is not this module's).
  outboundLinkStatus,
  currentPoolLinkMesh,
  currentPoolUplink,
  // The three uplink facts the restart warning reads (member / relayEdge / liveKind).
  relayLastLinkFacts,
  // the transport-class verdict clear the link-change wiring calls. Exported so
  // the boot test (and any other observer) can drive it directly.
  clearTransportFailVerdicts,
  // the logged-line reset the link-change wiring calls (and an observer may drive
  // directly, exactly like `clearTransportFailVerdicts`).
  _resetOriginLogStamps,
  // The "a candidate is proven" reader the reach dialer's backoff cap consults.
  hasProvenCandidate,
  _resetOriginVerdictsForTests,
};
