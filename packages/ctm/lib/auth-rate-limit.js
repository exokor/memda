'use strict';

// A dependency-free leaf: the one spelling of the relay-peer source names.
const { MACHINE_POOL_SOURCE } = require('./relay-peer-sources');

// The one capability that selects the wide `peer` bucket below. Spelled as a literal on
// purpose: lib/auth-rules.js owns the constant, and requiring that module here would put this
// low-level limiter behind the rule tables (and their consumers) for a one-string comparison.
const PEER_CONTROL_SCOPE = 'peer-control';

// the one
// rate kind that is NOT a bucket. A rule row carrying `rateKind: 'credit'` declares a message that
// is the sender's PERMISSION to keep sending (an SSH-style window/ack credit, RFC 4254), so
// charging it to a token bucket stalls the sender instead of protecting the box. Only the WS `ack` and
// `frame-superseded` rows carry it. `_rateLimitDecision` short-circuits this kind to `{ ok: true }`, so this
// module deliberately HAS NO `credit` bucket and `AuthRateLimiter.check('credit', …)` is never
// reached (see server.js `_rateLimitDecision`).
const RATE_KIND_CREDIT = 'credit';

// the LOSSY-TELEMETRY kind.
// `frame-receipt` is the only row that carries it (see the `receipt` bucket below). Refusing one
// costs telemetry only, and the refusal reply is pure tunnel cost — the page has no `auth-error`
// handler and the hub only routes the frame back down to the page — so the WS refusal path drops
// this kind silently (server/parts/11-authorize-ws.js) while still auditing and counting it. Spelled
// as a constant here (not a literal at the call site) so the drop branch and the bucket selector
// cannot drift apart. Like `credit`, this is a rule-level declaration, never an HTTP one.
const RATE_KIND_RECEIPT = 'receipt';
// an explicit request for the `default` bucket (see rateKindForRule).
const RATE_KIND_DEFAULT = 'default';

// the RELAYED
// PER-SESSION sync control messages — `attach`, `keyframe-req`, `terminal-bootstrap` and
// `terminal-bootstrap-ack` — get their own bucket, keyed per SESSION (see rateKeyFor below) instead of
// the hub-wide `default` one keyed by the single hub principal. A hub reconnect burst sends these four
// types for many sessions in one `default` bucket, and a refused `terminal-bootstrap` leaves the browser
// in a state that never acks, so the session then has to re-bootstrap. Only these four rows declare it.
const RATE_KIND_SESSION_SYNC = 'session-sync';

// The RELAYED KEYSTROKE kind. A hub
// browser types into a box MIRROR session as one `input` frame per character (xterm `onData`), and
// every one of them is relayed through the SINGLE peer-control bearer of the whole hub. The `peer`
// bucket is a read-shaped budget, so it can throttle a fast typist's prompt before the box ever sees
// it. A dedicated bucket sized far above automated typing clears a whole prompt with no refill, and a
// human typing is orders of magnitude below it. Keyed per (principal, session) like session-sync
// (rateKeyFor below), so one session's typing can never starve another's. Only the `input` row
// declares it.
const RATE_KIND_TERMINAL_INPUT = 'terminal-input';

// The `kind` an owner-principal decision reports when NO bucket was consulted. It is deliberately NOT
// a key in DEFAULT_LIMITS: nothing is ever charged to it, so `AuthRateLimiter.check(kind, …)` is never
// reached for one (see `isOwnerPrincipal` and `_rateLimitDecision`). Named so a refusal-path reader can
// tell "exempt because this is the owner" apart from "exempt because loopback" apart from a real
// bucket (`mutation`, `peer`, …).
const RATE_EXEMPT_OWNER_PRINCIPAL = 'owner-principal';

const DEFAULT_LIMITS = Object.freeze({
  // These buckets apply ONLY to principals that are NOT the owner or one of the owner's own enrolled
  // devices/machines (see `isOwnerPrincipal` below). An owner principal is short-circuited BEFORE any
  // bucket lookup (`server/parts/11-authorize-ws.js` `_rateLimitDecision`), so every bucket here is
  // reached only by a third-party / delegated / unauthenticated caller.
  // Remote/mobile page bootstrap fans out across settings, sessions, standup,
  // auth state, WebSocket setup, and cached refresh probes. Keep read traffic
  // comfortably above that burst while leaving mutation/admin buckets tight.
  //
  // On a paired-device desktop page the first paint issues many `/api/*` reads,
  // most of them the private-scope identity sandwich (auth/me + instance/manifest
  // per verification; the scope re-verifies on every private cache read and write),
  // so a burst below one page boot throttles the boot's own identity reads. That
  // matters beyond a slow first paint: a 429 on an identity read blocks the private
  // scope, and the runtime answers that by retiring the whole private state and
  // re-running the entire bootstrap — whose fan-out is throttled again, so the page
  // can livelock. 300 keeps a full boot plus the recovery boot that follows it inside
  // the burst; the refill is unchanged, so sustained reads are throttled as before.
  default: { refillPerMinute: 600, burst: 300 },
  mutation: { refillPerMinute: 30, burst: 5 },
  admin: { refillPerMinute: 10, burst: 2 },
  step_up: { refillPerMinute: 10, burst: 3 },
  // peer: a remote machine HUB
  // relays the keystrokes, prompts, approvals and lifecycle frames of every session it views on
  // this box through ONE peer-control bearer — so the whole hub is one rate-limit key here and the
  // `admin`/`mutation` buckets (10/min burst 2, 30/min burst 5) would throttle a hub that is simply
  // relaying several sessions. Sized like `default` (600/min, burst 120) because a relay is
  // read-shaped traffic that happens to be carried by mutating message types. Selected ONLY for an
  // authenticated `peer-control` principal (see rateKindForRule below); every other caller keeps
  // the exact bucket it had before.
  peer: { refillPerMinute: 600, burst: 120 },
  // receipt: the
  // diagnostic frame receipts (`frame-receipt`). They are NOT credit — each one can persist a
  // `maybePersistFrameApplyReceipt` row — but refusing one loses telemetry ONLY, so they get their
  // own bucket instead of sharing the hub-wide `default` one, which is what let relayed receipts
  // compete with the acks of the same principal. 3× the `default` refill because a frame carries up
  // to 2 receipts versus 1 ack; burst 300 ≈ 5 s of 60 fps output.
  receipt: { refillPerMinute: 1800, burst: 300 },
  // machine_pair: the
  // PRE-AUTH POST /api/machine-pairing/join. `sync`'s own bucket. It is the ONLY bucket selected by
  // route rather than by principal: the join has no authenticated caller yet (the request carries the
  // pool secret it is trying to prove), so it is keyed by REMOTE ADDRESS and sized for a human typing
  // a code plus a retry or two — 5/min, burst 5 — never for a script. A code is 20^8; this bucket
  // plus lib/machine-pairing.js's 5-wrong-redeem burn is what keeps the search space out of reach.
  machine_pair: { refillPerMinute: 5, burst: 5 },
  // session-sync: the
  // four relayed per-session sync control messages above. ONE hub relays one session's
  // attach/keyframe/bootstrap traffic through one bearer, so the hub-wide `default` bucket made a
  // reconnect burst of many sessions look like one greedy client: 120/min is ~2/s of
  // per-session sync traffic, and burst 30 covers a reconnect's own fan-in (the four types for one
  // session) with room to spare. Overflow is CONTAINED per session — it can never starve another
  // session, and the `default`/`peer` buckets keep their existing size.
  'session-sync': { refillPerMinute: 120, burst: 30 },
  // terminal-input: relayed KEYSTROKES typed
  // into ONE mirror session. The old `peer` bucket could lose bytes at fast typing rates; this one is
  // byte-exact. 100 keys/s sustained sits far above automated typing and a human's ~5-10 keys/s;
  // burst 600 admits a whole prompt with no refill at all (a paste is ONE frame). Keyed per
  // (principal, session) so it is per session, never the hub-wide bucket.
  'terminal-input': { refillPerMinute: 6000, burst: 600 },
});

const DEFAULT_FAILED_AUTH = Object.freeze({
  maxFailures: 20,
  windowMs: 60 * 60 * 1000,
  cooldownMs: 60 * 60 * 1000,
});

function nowMs() {
  return Date.now();
}

function normalizeIpLockKey(ip) {
  let key = String(ip || '').trim();
  if (!key) return '';
  if (key.startsWith('[') && key.endsWith(']')) key = key.slice(1, -1);
  const mappedIpv4 = key.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  return mappedIpv4 ? mappedIpv4[1] : key;
}

// the failure codes that count toward the per-IP lockout. Entries are the
// NORMALIZED spelling produced by normalizeAuthFailureCode() (underscores become hyphens), which
// is what shouldRecordIpAuthFailure() compares — so `claim_not_found` is spelled `claim-not-found`
// here and `pairing_secret_invalid` is `pairing-secret-invalid`. Both were silent before this change:
// a scraped pairing/claim secret could be retried forever from one IP without ever locking it out.
const IP_LOCK_AUTH_FAILURE_CODES = Object.freeze(new Set([
  'invalid-token',
  'claim-not-found',
  'pairing-secret-invalid',
]));

function normalizeAuthFailureCode(code) {
  return String(code || '').trim().replace(/_/g, '-');
}

function shouldRecordIpAuthFailure(auth, decision = {}) {
  if (!auth || auth.isLoopback || auth.authenticated) return false;
  const codes = [
    auth.source,
    decision.code,
  ].map(normalizeAuthFailureCode).filter(Boolean);
  return codes.some((code) => IP_LOCK_AUTH_FAILURE_CODES.has(code));
}

// The `source` values (lib/auth-context.js, lib/microsoft-owner-runtime.js) that name the owner or a
// principal the owner personally enrolled. This is an EXPLICIT allowlist on purpose: "authenticated
// and not a reach grant" would silently exempt a future (or forgotten) authenticated principal, which
// is exactly the class of bug this change fixes. Anything not listed here is rate limited as before.
const OWNER_PRINCIPAL_SOURCES = Object.freeze(new Set([
  'microsoft-owner-session', // the owner's own signed-in session (principal.kind === 'owner')
  'device-token',           // a phone/laptop the owner paired with a device code
  MACHINE_POOL_SOURCE,      // an owner-enrolled machine holding the pool secret
  'pool-uplink',            // the same pool machine over its own uplink dial
  'env-scoped-token',       // the configured env/admin bearer (CTM_AUTH_TEST_TOKENS)
]));

/**
 * Is this authenticated caller the OWNER, or one of the owner's own enrolled devices/machines?
 *
 * When true, `_rateLimitDecision` returns `{ ok: true, kind: RATE_EXEMPT_OWNER_PRINCIPAL }` before any
 * bucket lookup: the owner's own phone/laptop/box is never throttled by CTM's token buckets. Third-
 * party, delegated and unauthenticated callers keep every bucket they had.
 *
 * `source` classification — EVERY value resolvable from `lib/auth-context.js` and
 * `lib/microsoft-owner-runtime.js` (grep `source:` in both):
 *
 * | source                                    | authenticated | allowlisted | why |
 * |-------------------------------------------|---------------|-------------|-----|
 * | `microsoft-owner-session`                 | true          | YES (owner) | the owner's own session; also requires `principal.kind === 'owner'` |
 * | `microsoft-owner-session` (failedAuth)    | false         | no          | a failed session is unauthenticated; never reaches here anyway |
 * | `device-token`                            | true          | YES         | a phone/laptop paired by the owner (lib/mobile-auth-store `resolveDeviceToken`) |
 * | `machine-pool`                            | true          | YES         | owner-enrolled pool machine, verified synchronously against the in-memory pool |
 * | `pool-uplink`                             | true          | YES         | the same pool credential over the owner machine's own uplink dial |
 * | `env-scoped-token`                        | true          | YES         | the configured env/admin bearer (CTM_AUTH_TEST_TOKENS) — "if one exists" |
 * | `sync-peer-token`                         | true          | no          | legacy env-leg peer (CTM_SYNC_PEER_TOKEN[S]); kept limited, like today |
 * | `reach-grant`                             | true          | no          | DELEGATED third-party scoped access — stays limited on purpose |
 * | `loopback`                                | true          | no          | exempt earlier by the `isLoopback` short-circuit, never by this list |
 * | `legacy-remote-disabled`                  | false         | no          | the disabled legacy remote token |
 * | `peer-via-phone-ingress`                  | false         | no          | a peer credential on the relay ingress is refused before auth |
 * | `machine-pool-invalid`                    | false         | no          | bad pool secret |
 * | `pool_uplink_invalid`                     | false         | no          | bad pool secret on an uplink |
 * | `sync-peer-id-required`                   | false         | no          | env peer token presented without its peer id |
 * | `sync-peer-not-allowed`                   | false         | no          | env peer token outside CTM_SYNC_PEER_ALLOWLIST |
 * | `machine-pool-peer-id-mismatch`           | false         | no          | signed id contradicts the presented header |
 * | `sync-peer-peer-id-mismatch`              | false         | no          | same, on the env-leg branch |
 * | `reach_no_forward`                        | false         | no          | a reach request asked to be forwarded |
 * | `reach_grant_required`                    | false         | no          | a reach link without the grant credential |
 * | `reach_grant_link_mismatch`               | false         | no          | grant id does not match the link |
 * | `reach_grant_invalid`                     | false         | no          | grant revoked/expired/orphaned |
 * | `reach_grant_wrong_ingress`               | false         | no          | a grant replayed off its own ingress |
 * | `invalid-token`                           | false         | no          | no credential matched |
 * | `missing-token`                           | false         | no          | no credential presented |
 * | `resolved.code` (device-token failures)   | false         | no          | `token_revoked`, `token_expired`, `device_token_lookup_failed`, … |
 *
 * @param {object|null|undefined} auth a resolved auth context (lib/auth-context.js `publicAuthContext`)
 * @returns {boolean}
 */
function isOwnerPrincipal(auth) {
  if (!auth || auth.authenticated !== true) return false;
  const source = String(auth.source || '');
  if (!OWNER_PRINCIPAL_SOURCES.has(source)) return false;
  // The owner session carries `principal.kind === 'owner'`; require it so a future non-owner session
  // reusing the same `source` string is not silently exempted.
  if (source === 'microsoft-owner-session') return auth.principal?.kind === 'owner';
  return true;
}

class AuthRateLimiter {
  constructor(options = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
    this.failedAuth = { ...DEFAULT_FAILED_AUTH, ...(options.failedAuth || {}) };
    this.ipLockoutExemptions = new Set((options.ipLockoutExemptions || [])
      .map(normalizeIpLockKey)
      .filter(Boolean));
    this.buckets = new Map();
    this.failures = new Map();
  }

  _bucketKey(kind, key) {
    return `${kind}:${key || 'anonymous'}`;
  }

  check(kind, key, atMs = nowMs()) {
    const limit = this.limits[kind] || this.limits.default;
    const bucketKey = this._bucketKey(kind, key);
    const refillPerMs = limit.refillPerMinute / 60 / 1000;
    const current = this.buckets.get(bucketKey) || {
      tokens: limit.burst,
      updatedAt: atMs,
    };
    const elapsed = Math.max(0, atMs - current.updatedAt);
    current.tokens = Math.min(limit.burst, current.tokens + elapsed * refillPerMs);
    current.updatedAt = atMs;
    if (current.tokens < 1) {
      current.fullAt = atMs + (limit.burst - current.tokens) / refillPerMs;
      this.buckets.set(bucketKey, current);
      this._maybePruneFull(atMs);
      const retryAfterMs = Math.ceil((1 - current.tokens) / refillPerMs);
      return { ok: false, code: 'rate_limited', retryAfterMs };
    }
    current.tokens -= 1;
    current.fullAt = atMs + (limit.burst - current.tokens) / refillPerMs;
    this.buckets.set(bucketKey, current);
    this._maybePruneFull(atMs);
    return { ok: true };
  }

  // `session-sync` keys are per (principal, session), so without eviction the Map would keep one bucket per session
  // ever relayed. A bucket whose refill has reached `burst` (`fullAt <= now`) is indistinguishable from
  // a missing one (check() recreates it full), so deleting it changes no decision. Amortized: one pass
  // per 512 checks, and only once the Map holds more than 256 buckets.
  _maybePruneFull(atMs) {
    this._checksSincePrune = (this._checksSincePrune || 0) + 1;
    if (this._checksSincePrune < 512 || this.buckets.size <= 256) return;
    this._checksSincePrune = 0;
    for (const [key, bucket] of this.buckets) {
      if (Number(bucket.fullAt) <= atMs) this.buckets.delete(key);
    }
  }

  isIpLockoutExempt(ip) {
    const key = normalizeIpLockKey(ip);
    return !!key && this.ipLockoutExemptions.has(key);
  }

  isIpLocked(ip, atMs = nowMs()) {
    const key = normalizeIpLockKey(ip);
    if (!key) return { ok: true };
    if (this.ipLockoutExemptions.has(key)) return { ok: true, exempt: true };
    const state = this.failures.get(key);
    if (!state || !state.lockedUntil || state.lockedUntil <= atMs) {
      if (state && state.lockedUntil && state.lockedUntil <= atMs) this.failures.delete(key);
      return { ok: true };
    }
    return {
      ok: false,
      code: 'ip_locked',
      retryAfterMs: state.lockedUntil - atMs,
    };
  }

  recordAuthFailure(ip, atMs = nowMs()) {
    const key = normalizeIpLockKey(ip);
    if (!key) return { locked: false };
    if (this.ipLockoutExemptions.has(key)) return { locked: false, count: 0, lockedUntil: null, exempt: true };
    const existing = this.failures.get(key);
    const windowStart = existing && atMs - existing.windowStart < this.failedAuth.windowMs
      ? existing.windowStart
      : atMs;
    const count = existing && windowStart === existing.windowStart ? existing.count + 1 : 1;
    const state = { windowStart, count, lockedUntil: existing?.lockedUntil || 0 };
    if (count >= this.failedAuth.maxFailures) {
      state.lockedUntil = atMs + this.failedAuth.cooldownMs;
    }
    this.failures.set(key, state);
    return { locked: !!state.lockedUntil, count, lockedUntil: state.lockedUntil || null };
  }

  recordAuthSuccess(ip) {
    const key = normalizeIpLockKey(ip);
    if (this.ipLockoutExemptions.has(key)) return;
    if (key) this.failures.delete(key);
  }

  reset() {
    this.buckets.clear();
    this.failures.clear();
  }
}

/** Which bucket a rule is charged to.
 * The optional third argument is the AUTH CONTEXT the decision is being made for. It exists for
 * exactly one case: a `peer-control` principal is a machine hub relaying many sessions
 * through one bearer, so its mutations are charged to the wide `peer` bucket instead of
 * `admin`/`mutation`. Callers that pass no auth (or an auth with no `peer-control` scope) get
 * byte-identical behaviour to before this argument existed — it can only ever WIDEN a bucket for a
 * peer-control principal, never narrow one.
 * @param {{mutation?: boolean, scope?: string}} rule
 * @param {string} [pathname]
 * @param {{scopes?: Set<string>|string[]}} [auth]
 */
function rateKindForRule(rule, pathname = '', auth = null) {
  if (pathname === '/api/auth/begin-step-up') return 'step_up';
  // a rule that declares its own kind wins over the mutation-scope
  // cascade below — `credit` (never charged; the caller short-circuits) and `receipt` (its own
  // bucket). Checked BEFORE the `!rule.mutation → 'default'` line so a relayed read-shaped message
  // is no longer dumped into the hub-wide `default` bucket keyed by the single hub principal (which
  // caused relayed acks to be refused under load). No HTTP rule carries `rateKind`, so HTTP is unchanged.
  // `session-sync` joins them — the four relayed per-session sync rows declare it
  // (lib/auth-rules/init/01.js) so the caller can key them per session (rateKeyFor) instead of by the
  // hub principal. `terminal-input` joins them too — the relayed `input` row declares
  // it, so a hub's keystrokes are keyed per session instead of the shared `peer` bucket. Checked
  // HERE, before the mutation cascade, so a row's own declaration always wins.
  if (rule?.rateKind === RATE_KIND_CREDIT || rule?.rateKind === RATE_KIND_RECEIPT
    || rule?.rateKind === RATE_KIND_SESSION_SYNC || rule?.rateKind === RATE_KIND_TERMINAL_INPUT) return rule.rateKind;
  // a state-changing row is marked `mutation: true` so the browser-origin gate applies to
  // it, which must not by itself move a frequent caller (WS ticket, client-health, path-status) into
  // the tight `mutation`/`admin` buckets. Such a row declares `rateKind: 'default'` and keeps the
  // bucket it was charged to before; the origin decision is the only behaviour that changes.
  if (rule?.rateKind === RATE_KIND_DEFAULT) return RATE_KIND_DEFAULT;
  if (!rule?.mutation) return 'default';
  const scopes = auth && auth.scopes;
  const isPeerControl = scopes instanceof Set
    ? scopes.has(PEER_CONTROL_SCOPE)
    : Array.isArray(scopes) && scopes.includes(PEER_CONTROL_SCOPE);
  if (isPeerControl) return 'peer';
  if (rule.scope === 'admin' || rule.scope === 'create') return 'admin';
  return 'mutation';
}

/** The bucket KEY a decision is charged to, given the kind it resolved to.
 * A `session-sync`
 * message is relayed BY SESSION, so its bucket must be per session — `<principal key>\0<sessionId>` —
 * and never the single hub principal's bucket, which is what made one hub's reconnect burst of many
 * sessions share one `default` bucket.
 * `terminal-input` is keyed the same way — keystrokes into one mirror session are that
 * session's, never the hub-wide `peer` bucket the whole hub shared.
 * The `\0` separator cannot appear in a device id or a session id, so the composite key can never
 * collide with a bare principal key. Every other kind — and a `session-sync`/`terminal-input`
 * message that names NO session — keeps the bare principal key it had before, so a caller that
 * passes no session id is never MOVED to an unbounded bucket (the caller charges that case to
 * `default`; see server/parts/11-authorize-ws.js `_rateLimitDecision`).
 * @param {string} kind
 * @param {string} principalKey
 * @param {string} [sessionId]
 */
function rateKeyFor(kind, principalKey, sessionId) {
  const perSession = kind === RATE_KIND_SESSION_SYNC || kind === RATE_KIND_TERMINAL_INPUT;
  return perSession && sessionId ? `${principalKey}\0${sessionId}` : principalKey;
}

module.exports = {
  AuthRateLimiter,
  DEFAULT_FAILED_AUTH,
  DEFAULT_LIMITS,
  IP_LOCK_AUTH_FAILURE_CODES,
  RATE_KIND_CREDIT,
  RATE_KIND_RECEIPT,
  RATE_KIND_DEFAULT,
  RATE_KIND_SESSION_SYNC,
  RATE_KIND_TERMINAL_INPUT,
  RATE_EXEMPT_OWNER_PRINCIPAL,
  isOwnerPrincipal,
  normalizeAuthFailureCode,
  normalizeIpLockKey,
  rateKeyFor,
  rateKindForRule,
  shouldRecordIpAuthFailure,
};
