'use strict';

// The ONE place
// that turns a plugin's own access answer into the whitelisted SafeAccessSnapshot the Machines page,
// GET /api/access/status and a peer hub are allowed to see — and the one place that decides what a
// successful probe's URL proves about HOW a machine was reached.
//
// Three rules drive every decision below:
//   A snapshot is a WHITELIST, never a spread. `{...pluginStatus}` (or `{...config}`) evaluates
//        every own enumerable getter the plugin registered, so a hostile/buggy producer could run
//        arbitrary code on the Machines request path. Every field here is read by NAME through
//        `_get`, which swallows a throwing getter and reports "unknown" instead of a 500.
//   "Unknown" is never spelled `false` (`enabled: boolean|null`). A missing, malformed or
//        unreachable answer reads `null`/`unknown` — never an OFF claim the hub cannot support, which
//        is exactly the failure the rules forbid ("old/offline peer becomes unknown/stale,
//        not Off").
//   One producer per method per 60 s window, joined by concurrent readers. The Machines page
//        polls, so a snapshot must never spawn a service probe per card render: the cache
//        below is the coalescer, and a hung producer is cut loose by a bounded deadline rather than
//        retried in a loop.
//
// The registry (lib/machine-registry.js) owns the PEER half: it calls `noteProbe` once per
// successful identity-pinned probe, which records the actual dial URL and, at most once per TTL,
// reads the peer's own `/api/access/status` through the registry's existing `_getJsonBox` (same
// target credential, same hang guard). `viewFields` is what the machine view spreads in.

// The ONE predicate that says "this hostname is a PRIVATE LAN IPv4" —
// lib/peer-transport.js's, read (never copied) so the LAN clock below can never disagree with the
// dial path about what a LAN address is. peer-transport is a leaf (no require-time I/O, no state).
const { isPrivateLanHost } = require('./peer-transport');
// The ONE machine-name resolver's relay-label helper — the origin's first DNS label.
// The dependency runs machine-access-status -> machine-labels (never the reverse), so machine-labels
// stays pure.
const { relayLabelsOf } = require('./machine-labels');
// The ONE spelling
// of "this row is a LINK-ONLY member", so the reach report, the dial lists and the peer lane can never
// disagree about which rows are outbound-only. member-dial-candidates is a leaf (pure helpers + one lazy
// env read), so this adds no cycle. See `_reachMembers`.
const { linkOnlyRow, linkedRow } = require('./member-dial-candidates');

const ACCESS_STATUS_SCHEMA = 1;
// "Core caches/coalesces per-instance producer calls for 60000 ms (Machines poll)". The SAME
// value bounds the peer read — a hub must not ask a box more often than the box would re-probe.
const ACCESS_STATUS_TTL_MS = 60_000;
// "Bound status read by the existing registry deadline rather than a second retry layer." ONE
// bounded wait per producer call, no retry loop, no per-card spawn. (The peer read is bounded by
// lib/machine-registry.js's own `_getJsonBox` timeout — the same deadline convention.)
const ACCESS_STATUS_DEADLINE_MS = 5_000;
// Low-connectivity: a producer
// call for a machine this process measures follows its RTO (4 RTO, ceiling 20 s); the constant above
// stays the floor (this machine's own producers are never measured, so they keep it).
const ACCESS_STATUS_BUDGET = Object.freeze({ rtts: 4, ceilingMs: 20_000 });
const lqWiring = require('./link-quality-wiring');
const PEER_STATUS_PATH = '/api/access/status';

const AVAILABILITY_VALUES = Object.freeze(['available', 'missing', 'unsupported', 'unknown']);
const CONNECTOR_VALUES = Object.freeze(['connected', 'connecting', 'stopped', 'stale', 'unknown']);
// `stale_path` — the installed
// job exists but the program it runs is gone (a checkout that moved), so it crash-loops.
const SERVICE_VALUES = Object.freeze(['running', 'stopped', 'unsupported', 'other_instance', 'stale_path', 'unknown']);
// The reason enum, verbatim. A value outside it reads `null` — never raw stderr, never a plugin
// sentence, both of which would leak producer text into a peer-visible payload.
const REASON_VALUES = Object.freeze([
  'not_enrolled', 'disabled_by_user', 'outbound_only_machine', 'relay_client_unavailable',
  'service_missing', 'service_other_instance', 'service_stale_path', 'certificate_pending', 'connector_stale',
  'provider_disabled', 'quota_exceeded', 'migration_required', 'enrollment_outcome_unknown',
  'probe_failed',
  // A LINK-ONLY pool member
  // this hub holds no live link to reads unreachable with this reason — the named down state. It is a
  // REACHTRANSPORT observation, distinct from `outbound_only_machine` (which names the machine CLASS).
  'member_link_down',
]);
// The probe-path kinds. `unknown` is for a URL this hub cannot parse; `other` is a parseable URL
// that matches none of the named transports (never a guess at the transport behind it).
const PROBE_PATH_KINDS = Object.freeze(['local_network', 'configured_forward', 'relay', 'reach', 'other', 'unknown']);

const PRODUCER_TIMEOUT = Symbol('access-status-producer-timeout');

// `${pluginId}:${methodId}` -> { at, snapshot: Promise, status: Promise }. Module state, like every
// other cache in this family (lib/machine-registry.js): it is a coalescer with a freshness stamp, it
// dies with the process, and a restart simply re-reads the plugin.
const _cache = new Map();
// instanceId -> the last peer read: { state, methods, checkedAt, unknown, attemptedAt, url, probeAt }.
// `state` is 'never' | 'ok' | 'unknown' (the peer answered 404 — no such route) | 'unavailable' (the
// read failed; the last GOOD answer is kept, with its own timestamp) | 'mismatch' (the body was
// another box's, so nothing was stored).
const _peerStatus = new Map();
// instanceId -> the in-flight peer safe-status read. ONE dial per instance at a time: two overlapping
// sweeps (or a sweep and a manual read) join the same request instead of doubling the box's load.
const _peerReads = new Map();
// Bumped whenever a producer window opens and on every explicit invalidation, so a client can tell
// "the owner just changed something locally" from "this is the same read".
let _revision = 0;

function _str(value, max = 200) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value).slice(0, max);
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function _token(value, max = 80) {
  const token = _str(value, max);
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(token) ? token : '';
}

function _num(value, fallback = 0) {
  const n = typeof value === 'function' ? Number(value()) : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Read one whitelisted field, by name, from a producer's answer. OWN DATA properties only — an
 * accessor is never invoked, so a malicious `get enabled()` cannot run on the Machines request path
 * (the same rule packages/shared/plugin-host/index.js `readOwnValue` applies at the seam). Anything else —
 * an absent key, a getter, a hostile Proxy — reads `undefined`, which every caller below turns into
 * `null`/`unknown`, never into an exception.
 */
function _get(source, key) {
  if (!source || (typeof source !== 'object' && typeof source !== 'function')) return undefined;
  let descriptor = null;
  try {
    descriptor = Object.getOwnPropertyDescriptor(source, key);
  } catch {
    return undefined; // expected: a hostile Proxy throws on introspection ⇒ "unknown", never a failed read
  }
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

/** `true`/`false`/`null` — an absent or non-boolean answer is unknown, never OFF. */
function _bool(source, key) {
  const value = _get(source, key);
  return typeof value === 'boolean' ? value : null;
}

function _enum(source, key, allowed, fallback = 'unknown') {
  const value = _str(_get(source, key), 60);
  return allowed.includes(value) ? value : fallback;
}

/** `checkedAt`/`certificateNotAfter` are epoch ms or null — a non-finite or negative one is null. */
function _epoch(value) {
  const n = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

// Mirrors the numeric forms lib/machine-registry.js already calls local-only in `_isLocalOnlyHost`.
// Kept separate on purpose: that one answers "could another network reach this?", this pair
// classifies a probe path, and the two must be free to diverge.
function _isLoopbackHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1') return true;
  return /^127\./.test(h);
}

function _isPrivateOrTailnetHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  // mDNS and the Tailscale MagicDNS suffix are names only this machine's network resolves; a bare
  // `*.ts.net` name is reached over the tailnet, i.e. the same class as the 100.64/10 address under it.
  if (h.endsWith('.local') || h.endsWith('.ts.net')) return true;
  if (h.includes(':')) {
    const first = parseInt(h.split(':')[0] || '', 16);
    if (!Number.isInteger(first)) return false;
    return (first >= 0xfc00 && first <= 0xfdff) || (first >= 0xfe80 && first <= 0xfebf);
  }
  const octets = h.split('.');
  if (octets.length !== 4) return false;
  const nums = octets.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n > 255)) return false;
  if (nums[0] === 10 || (nums[0] === 172 && nums[1] >= 16 && nums[1] <= 31) || (nums[0] === 192 && nums[1] === 168)) return true;
  if (nums[0] === 169 && nums[1] === 254) return true; // link-local
  return nums[0] === 100 && nums[1] >= 64 && nums[1] <= 127; // CGNAT (100.64/10) — the tailnet range
}

/**
 * `origin`/`providerOrigin` are PUBLIC HTTPS origins or null. A non-HTTPS scheme, embedded
 * credentials, a path, a query/hash fragment, or a loopback/private host is refused outright — a
 * private address is not a provider-assigned public origin, and a path/query would be producer text
 * smuggled into a peer-visible field.
 *
 * `providerSuffix` (when the caller knows it) is ENFORCED: an origin whose host is not inside the
 * configured provider domain is dropped rather than served as the machine's public origin.
 */
function normalizeOrigin(value, providerSuffix = '') {
  const raw = _str(value, 500);
  if (!raw) return null;
  let url = null;
  try {
    url = new URL(raw);
  } catch {
    return null; // expected: a non-URL origin string is "no origin", never a thrown status read
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.pathname !== '/' || url.search || url.hash) return null;
  const host = url.hostname.toLowerCase();
  if (!host || _isLoopbackHost(host) || _isPrivateOrTailnetHost(host)) return null;
  // A bare `endsWith(suffix)` is a SUFFIX STRING match, not a domain-boundary match: with
  // `r.example.test` it would accept `evilr.example.test`. The provider domain is matched on a LABEL
  // boundary — the host IS the suffix, or is a subdomain of it — and a leading dot on the configured
  // value (`.r.example.test`) is accepted as the same thing rather than as a literal character.
  const suffix = _str(providerSuffix, 200).toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
  if (suffix && host !== suffix && !host.endsWith(`.${suffix}`)) return null;
  return url.origin;
}

/**
 * `quota` is the five named fields or null — never the producer's own usage object. The byte
 * counters are SAFE non-negative integers or null: no `Math.floor`, no numeric-string coercion, and an
 * integer above 2^53 - 1 is not a byte count this core can compare, so it reads null (the same reading
 * packages/shared/plugin-host's projector applies, which is what keeps the two copies from disagreeing).
 */
function _quota(value) {
  if (!value || typeof value !== 'object') return null;
  const stale = _get(value, 'stale');
  return Object.freeze({
    usedBytes: _countValue(_get(value, 'usedBytes')),
    limitBytes: _countValue(_get(value, 'limitBytes')),
    resetAt: _epoch(_get(value, 'resetAt')),
    checkedAt: _epoch(_get(value, 'checkedAt')),
    stale: typeof stale === 'boolean' ? stale : null,
  });
}

/** A non-negative SAFE integer, or null. 2^53 is not a count this core can compare (see _quota). */
function _countValue(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * The SafeAccessSnapshot, whitelist only. Returns null when the answer cannot be trusted at
 * all: no plugin/instance id, a foreign instance id (the caller's `instanceId` disagrees), or a
 * declared schema this core does not know.
 */
function normalizeSnapshot(raw, ctx = {}) {
  const pluginId = _token(ctx.pluginId, 80) || _token(_get(raw, 'pluginId'), 80);
  const expectedInstance = _token(ctx.instanceId, 160);
  const declaredInstance = _token(_get(raw, 'instanceId'), 160);
  if (expectedInstance && declaredInstance && declaredInstance !== expectedInstance) return null;
  const instanceId = declaredInstance || expectedInstance;
  if (!pluginId || !instanceId) return null;
  // `schema` must be the NUMBER 1 when it is declared at all: `Number('1') === 1` would let a string
  // through, and a snapshot whose schema this core only "sort of" understands is not one it may serve.
  const declaredSchema = _get(raw, 'schema');
  if (declaredSchema !== undefined && declaredSchema !== null && declaredSchema !== ACCESS_STATUS_SCHEMA) return null;
  const reason = _str(_get(raw, 'reason'), 60);
  return Object.freeze({
    schema: ACCESS_STATUS_SCHEMA,
    pluginId,
    instanceId,
    availability: _enum(raw, 'availability', AVAILABILITY_VALUES),
    enabled: _bool(raw, 'enabled'),
    enrolled: _bool(raw, 'enrolled'),
    connector: _enum(raw, 'connector', CONNECTOR_VALUES),
    reason: REASON_VALUES.includes(reason) ? reason : null,
    origin: normalizeOrigin(_get(raw, 'origin'), ctx.providerSuffix),
    providerOrigin: normalizeOrigin(_get(raw, 'providerOrigin'), ctx.providerSuffix),
    service: _enum(raw, 'service', SERVICE_VALUES),
    checkedAt: _epoch(_get(raw, 'checkedAt')),
    certificateNotAfter: _epoch(_get(raw, 'certificateNotAfter')),
    quota: _quota(_get(raw, 'quota')),
    // The METHOD's own policy revision (its settings generation), preserved so a presenter can
    // tell "the plugin's policy changed" from the SUMMARY's cache revision above. A non-integer,
    // negative or non-numeric value reads null — never a coerced 0, which would look like a real
    // revision. Zero is a legitimate revision and is preserved.
    revision: _revisionValue(_get(raw, 'revision')),
  });
}

/**
 * A non-negative SAFE integer revision, or null. Deliberately NOT `Number(v) || null` — '3' and 3.5 are
 * both "not a revision" (a string is not a number here), and 0 must survive as 0. `Number.isInteger`
 * alone would admit 2^53 and above, where `+1` no longer changes the value: a revision this core
 * cannot count with is not a revision. Same reading as `_countValue`, and the same one
 * packages/shared/plugin-host's projector applies.
 */
function _revisionValue(value) {
  return _countValue(value);
}

/** The summary's own cache generation, guaranteed to be a safe non-negative integer on the wire. */
function _summaryRevision() {
  return Number.isSafeInteger(_revision) && _revision >= 0 ? _revision : 0;
}

/** An unsupported/missing/failed producer still contributes a placeholder row (never suppress
 *  a method, and never let one plugin's fault hide the machine's other methods). */
function _placeholderSnapshot(method, ctx, availability, reason) {
  return normalizeSnapshot(
    { pluginId: _token(_get(method, 'pluginId'), 80), instanceId: _token(ctx.instanceId, 160), availability, reason },
    { pluginId: _token(_get(method, 'pluginId'), 80), instanceId: _token(ctx.instanceId, 160) },
  );
}

/** One bounded producer call: never rejects, never retries, never leaves a timer armed. */
function _boundedInvoke(fn, ctx) {
  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(PRODUCER_TIMEOUT), lqWiring.linkBudgetMs(ctx && ctx.instanceId, ACCESS_STATUS_DEADLINE_MS, ACCESS_STATUS_BUDGET));
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  let call = null;
  try {
    call = Promise.resolve(fn({ dataDir: ctx.dataDir, now: ctx.now }));
  } catch {
    call = Promise.resolve(PRODUCER_TIMEOUT); // expected: a throwing producer reads probe_failed
  }
  return Promise.race([call, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function _hasSnapshotProducer(method) {
  return typeof _get(method, 'snapshot') === 'function';
}

/** The producer half of one method's snapshot: exactly one call per TTL window. */
function _snapshotProducerPromise(method, ctx) {
  const producer = _get(method, 'snapshot');
  return _boundedInvoke(producer, ctx).then(
    (raw) => {
      if (raw === PRODUCER_TIMEOUT) return _placeholderSnapshot(method, ctx, 'unknown', 'probe_failed');
      const snapshot = normalizeSnapshot(raw, {
        pluginId: _token(_get(method, 'pluginId'), 80),
        instanceId: _token(ctx.instanceId, 160),
        providerSuffix: ctx.providerSuffix,
      });
      // A malformed, foreign-instance or unknown-schema answer is the same class as a throw.
      return snapshot || _placeholderSnapshot(method, ctx, 'unknown', 'probe_failed');
    },
    () => _placeholderSnapshot(method, ctx, 'unknown', 'probe_failed'),
  );
}

/** The status half, in the exact shape lib/api/setup-network.js already renders (its own catch). */
function _statusProducerPromise(method, ctx) {
  const producer = _get(method, 'status');
  if (typeof producer !== 'function') return Promise.resolve({ state: 'error', message: 'status_unavailable' });
  return _boundedInvoke(producer, ctx).then(
    (value) => (value === PRODUCER_TIMEOUT ? { state: 'error', message: 'status_deadline' } : value),
    (err) => ({ state: 'error', message: String((err && (err.code || err.message)) || err) }),
  );
}

/**
 * One method's cache entry, or a fresh window. The key is the AUTHORITATIVE context — instance id +
 * data dir + `pluginId:id` — never `pluginId:id` alone, so a process serving two instances (or a test
 * with two data dirs) can never read another instance's plugin answer out of this cache.
 *
 * A window is stale when it is older than the TTL **or** when the clock moved backwards (`now < at` —
 * a resumed process, a corrected host clock). A rolled-back clock must expire the window rather than
 * pin its value forever.
 */
function _entry(method, ctx) {
  const key = _cacheKey(method, ctx);
  const now = _num(ctx.now, Date.now());
  let entry = _cache.get(key) || null;
  if (!entry || now < entry.at || now - entry.at >= ACCESS_STATUS_TTL_MS) {
    entry = { at: now, snapshot: null, status: null };
    _cache.set(key, entry);
    _revision += 1;
  }
  return entry;
}

/** `instanceId\0dataDir\0pluginId:id` — the isolated cache identity (see `_entry`). */
function _cacheKey(method, ctx) {
  return [
    _token(ctx.instanceId, 160) || '-',
    _str(ctx.dataDir, 300),
    `${_token(_get(method, 'pluginId'), 80)}:${_token(_get(method, 'id'), 80)}`,
  ].join('\u0000');
}

/** The `pluginId:id` tail of a cache key, whatever context it was written under. */
function _methodKeyOf(key) {
  const parts = String(key);
  return parts.slice(parts.lastIndexOf('\u0000') + 1);
}

function _snapshotForCached(method, ctx) {
  // A method with no safe producer has nothing to coalesce: its row is a placeholder, and core never
  // calls into the plugin for it (the Machines path reads no plugin object beyond the seam).
  if (!_hasSnapshotProducer(method)) return Promise.resolve(_placeholderSnapshot(method, ctx, 'unsupported', null));
  const entry = _entry(method, ctx);
  if (!entry.snapshot) entry.snapshot = _snapshotProducerPromise(method, ctx);
  return entry.snapshot;
}

/**
 * The Access page's row read (lib/api/setup-network.js). A method that ships the safe-snapshot seam
 * shares this cache — the page and the Machines poll cost ONE producer window per 60 s, and the
 * service/certificate probes behind the plugin's own snapshot are never re-run per render. A method
 * without the seam keeps today's direct call, byte for byte.
 */
function readMethodStatus(method, ctx = {}) {
  if (!_hasSnapshotProducer(method)) return _statusProducerPromise(method, ctx);
  const entry = _entry(method, ctx);
  if (!entry.status) entry.status = _statusProducerPromise(method, ctx);
  return entry.status;
}

function _methodList(ctx) {
  if (Array.isArray(ctx.methods)) return ctx.methods;
  if (typeof ctx.listMethods === 'function') {
    try {
      return ctx.listMethods() || [];
    } catch {
      return []; // expected: an unreadable registry is "no methods", never a failed status read
    }
  }
  try {
    const host = require('@memda/shared/plugin-host');
    return typeof host.listAccessMethods === 'function' ? (host.listAccessMethods() || []) : [];
  } catch {
    return []; // expected: no plugin host in this process ⇒ no access methods
  }
}

/**
 * The GET /api/access/status payload. `ctx` = { instanceId, dataDir, now, providerSuffix,
 * methods | listMethods }. Concurrent readers join the same producer windows, and no
 * producer is called twice inside ACCESS_STATUS_TTL_MS.
 */
async function collectStatus(ctx = {}) {
  const now = _num(ctx.now, Date.now());
  const methods = _methodList(ctx);
  const snapshots = await Promise.all(methods.map((method) => _snapshotForCached(method, { ...ctx, now })));
  const newest = snapshots.reduce((max, snapshot) => Math.max(max, snapshot.checkedAt || 0), 0);
  return {
    schema: ACCESS_STATUS_SCHEMA,
    instanceId: _token(ctx.instanceId, 160),
    checkedAt: newest || null,
    revision: _summaryRevision(),
    methods: snapshots,
  };
}

/**
 * "Explicit local mutation invalidates its entry": called by the owner-mutation path after a
 * local write that changes what a method would report. `filter` = { pluginId?, id? } narrows it;
 * omitting both drops every window. The peer cache is deliberately untouched — a LOCAL write says
 * nothing about another box.
 */
function invalidateAccessStatus(filter = {}) {
  const pluginId = _token(filter.pluginId, 80);
  const id = _token(filter.id, 80);
  let removed = 0;
  for (const key of [..._cache.keys()]) {
    // A plugin-wide invalidation clears that plugin's entry in EVERY instance context, not only the
    // one the caller happened to name — the mutation happened in the plugin, not in one cache row.
    const methodKey = _methodKeyOf(key);
    if (pluginId && !methodKey.startsWith(`${pluginId}:`)) continue;
    if (id && methodKey !== `${pluginId}:${id}`) continue;
    _cache.delete(key);
    removed += 1;
  }
  _revision += 1;
  return removed;
}

// ---------------------------------------------------------------------------------------------
// The PEER half: what one successful probe proves, and the peer's own safe summary.

/**
 * Classify the probe URL that ACTUALLY answered.
 *   relay              the plugin-declared (normalized) origin this peer's own snapshot names — a
 *                      plugin-owned hostname match, the only thing that may be called relay
 *   configured_forward a loopback address (127/8, ::1, localhost) — a forward SOMEONE configured;
 *                      NOT proof of SSH, and not a statement about any open session socket
 *   local_network      a private / link-local / tailnet address (10/8, 172.16/12, 192.168/16,
 *                      169.254/16, 100.64/10, fc00::/7, fe80::/10, *.local, *.ts.net)
 *   reach              the probe ran over a live box-to-box reach link (its address is an ephemeral
 *                      loopback egress port, so it can never be classified from the URL alone)
 *   other / unknown    parseable but unnamed / unparseable
 */
function classifyProbePath(url, ctx = {}) {
  const raw = _str(url, 1000);
  const checkedAt = _epoch(ctx.checkedAt);
  if (!raw) return null;
  if (ctx.reachOverlay) return { kind: 'reach', url: raw, checkedAt };
  let parsed = null;
  try {
    parsed = new URL(raw);
  } catch {
    return { kind: 'unknown', url: raw, checkedAt }; // expected: an unparsable dial URL is unknown
  }
  const origins = Array.isArray(ctx.relayOrigins) ? ctx.relayOrigins : [];
  if (origins.includes(parsed.origin)) return { kind: 'relay', url: raw, checkedAt };
  if (_isLoopbackHost(parsed.hostname)) return { kind: 'configured_forward', url: raw, checkedAt };
  if (_isPrivateOrTailnetHost(parsed.hostname)) return { kind: 'local_network', url: raw, checkedAt };
  return { kind: 'other', url: raw, checkedAt };
}

/**
 * Is this dial url a PRIVATE-LAN **https** address — the only address that may
 * start (or keep) the per-instance `lanSince` clock? https AND the `isPrivateLanHost` predicate
 * (RFC1918 IPv4 only: not loopback, not the tailnet's 100.64/10, not link-local, never a name), so a
 * plaintext LAN answer, a tailnet name and a public origin all read false.
 */
function _isLanHttpsUrl(raw) {
  const value = _str(raw, 1000);
  if (!value) return false;
  let parsed = null;
  try {
    parsed = new URL(value);
  } catch {
    return false; // expected: an unparsable dial url starts no LAN clock
  }
  return parsed.protocol === 'https:' && isPrivateLanHost(parsed.hostname);
}

/**
 * The next `lanSince` for one probe observation.
 *   * a LAN https answer KEEPS the previous clock when the PREVIOUS recorded url was also such a url
 *     (the LAN path has been the answering one continuously), else the clock starts NOW;
 *   * ANY other answering url — a loopback forward, a tailnet name, a public origin, a plaintext LAN
 *     address — RESETS it to 0 (the LAN path is not what is answering);
 *   * a probe that recorded NO answering url changes nothing: it observed no URL, so it says nothing
 *     about which address answers, and the previous clock is carried over untouched.
 */
function _nextLanSince(probeUrl, previous, now) {
  const prior = previous || null;
  const prevUrl = prior ? _str(prior.url, 1000) : '';
  const prevClock = prior ? _num(prior.lanSince, 0) : 0;
  if (!probeUrl) return prevClock;
  if (!_isLanHttpsUrl(probeUrl)) return 0;
  if (_isLanHttpsUrl(prevUrl) && prevClock > 0) return prevClock;
  return now;
}

/**
 * The peer's OWN tenant origins, normalized — the addresses it can actually be dialled at.
 *
 * ONLY `origin`. The union with
 * `providerOrigin` (`https://r.memda.sh`, the relay's CONTROL PLANE) is retired here exactly as
 * it was retired in lib/peer-identity.js `ownRelayOrigins()`: the control plane is the relay operator's
 * name, not a box, so classifying a probe URL against it would name a transport no peer ever dialled.
 * The name is kept (`_relayOrigins`, exported) so callers read "the relay origins of this peer" and
 * one rule covers both sides; `classifyProbePath`'s ctx is the only consumer.
 */
function _relayOrigins(methods) {
  const origins = [];
  for (const snapshot of Array.isArray(methods) ? methods : []) {
    const origin = _str(_get(snapshot, 'origin'), 500);
    if (origin && !origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

/**
 * The live reach link, read the same way lib/machine-registry-reach.js reads it — so
 * `lastProbePath.kind === 'reach'` exactly when the machine view's own `transport` reads 'reach'.
 * A missing link store (every plain install, every unit test) is "no overlay". Required lazily for
 * the same reason that module requires it lazily: a broken store must never fail a registry read.
 */
function _reachOverlay(instanceId) {
  const id = _token(instanceId, 160);
  if (!id) return false;
  try {
    return !!require('./reach-links').getLinkStore().live(id);
  } catch {
    return false; // expected: no reach-link store ⇒ the probe path is not a reach overlay
  }
}

function _peerEntry(instanceId) {
  return _peerStatus.get(_token(instanceId, 160)) || null;
}

/** The peer-body reader: re-normalizes a peer's methods array through the SAME whitelist. */
function _normalizePeerMethods(body, expectedInstance) {
  const methods = Array.isArray(_get(body, 'methods')) ? _get(body, 'methods') : [];
  const out = [];
  for (const method of methods) {
    const snapshot = normalizeSnapshot(method, { instanceId: expectedInstance });
    if (snapshot) out.push(snapshot);
  }
  return out;
}

/**
 * The registry calls this once per successful, identity-pinned probe. It ALWAYS records the
 * URL that answered (cheap, no I/O) and reads the peer's safe status at most once per TTL, through
 * the caller's `readJson` (lib/machine-registry.js `_getJsonBox`: the existing hang guard and the
 * SAME target credential).
 *
 * The two stamps are INDEPENDENT, and that is load-bearing: `probeAt` moves on every manifest answer
 * (how this hub last proved it could reach the box), while `attemptedAt` moves only when a safe-status
 * READ was actually attempted — the TTL gate reads `attemptedAt` alone. Stamping both on every
 * manifest is the regression this shape exists to prevent: a hub polling manifests every 10 s would
 * push `attemptedAt` forward forever and the peer's safe status would never refresh after the first
 * read.
 *
 * A 404 is `unknown` — the peer's core has no such route, which is not "relay off". Any other failure
 * (including a `readJson` that throws) is `unavailable`: the last GOOD answer is kept and served as
 * stale, so an offline box never reads as OFF and one box's fault never aborts the sweep. A
 * body whose `instanceId` is not this machine's is NOT stored (the identity-pin rule). Concurrent
 * callers join ONE in-flight read per instance.
 */
async function noteProbe(instanceId, url, ctx = {}) {
  const id = _token(instanceId, 160);
  const probeUrl = _str(url, 1000);
  if (!id) return null;
  const now = _num(ctx.now, Date.now());
  const previous = _peerEntry(id);
  // The observation: this probe answered, at hub time `now`. `attemptedAt` is carried over untouched.
  const observed = {
    state: previous ? previous.state : 'never',
    methods: previous ? previous.methods : [],
    checkedAt: previous ? previous.checkedAt : null,
    unknown: previous ? previous.unknown : false,
    reach: previous ? previous.reach === true : false,
    attemptedAt: previous ? previous.attemptedAt : 0,
    url: probeUrl || (previous ? previous.url : ''),
    probeAt: probeUrl ? now : (previous ? previous.probeAt : 0),
    // Since when has the LAN https address been the one that ANSWERS (0 = not
    // now). Module state only, so a restart simply restarts the clock — never a removal, never a write.
    lanSince: _nextLanSince(probeUrl, previous, now),
  };
  _peerStatus.set(id, observed);
  if (!probeUrl || typeof ctx.readJson !== 'function') return observed;
  // Due = never read, TTL elapsed since the last ATTEMPT, or the clock moved backwards (see _entry).
  const attemptedAt = previous ? previous.attemptedAt : 0;
  // Low-connectivity: the 60 s TTL is stretched ×2/×4 for a box on a fair/poor link.
  if (attemptedAt && now >= attemptedAt && !lqWiring.refreshDue(id, attemptedAt, now, ACCESS_STATUS_TTL_MS)) return observed;
  // One read per instance in flight: a second caller joins it instead of dialling the box again.
  const inFlight = _peerReads.get(id);
  if (inFlight) return inFlight;
  const read = _readPeerStatus(id, probeUrl, ctx, now);
  _peerReads.set(id, read);
  try {
    return await read;
  } finally {
    _peerReads.delete(id);
  }
}

/**
 * One bounded peer read, merged onto whatever the entry says by the time it resolves (so a probe
 * observation recorded while this was in flight is not lost). Never rejects: a throwing `readJson`
 * is the same "unavailable" answer as a non-2xx, because one box's fault must not abort the sweep.
 */
async function _readPeerStatus(id, probeUrl, ctx, startedAt) {
  let read = null;
  try {
    read = await ctx.readJson(probeUrl, PEER_STATUS_PATH, {
      fetchImpl: ctx.fetchImpl,
      timeoutMs: ctx.timeoutMs,
      peerHeaders: ctx.peerHeaders,
      // The machine row rides the rebuilt options, so a private-LAN `https` url is read
      // through `peerFetch` UNDER its pin instead of being refused `machine_tls_pin_missing` before a
      // socket opens (the row is otherwise dropped here — only the three probe fields survive).
      row: ctx.row,
    });
  } catch {
    read = { ok: false, status: null, body: null }; // expected: a throwing dial reads "unavailable"
  }
  const base = _peerEntry(id) || {};
  const entry = { ...base, attemptedAt: startedAt };
  if (!read || read.ok !== true) {
    if (read && read.status === 404) {
      // The peer answered, and it has no safe-status route: unknown, and nothing to preserve as OFF.
      _peerStatus.set(id, { ...entry, state: 'unknown', unknown: true, methods: [] });
      return _peerStatus.get(id);
    }
    _peerStatus.set(id, { ...entry, state: 'unavailable' });
    return _peerStatus.get(id);
  }
  const declared = _token(_get(read.body, 'instanceId'), 160);
  if (declared !== id) {
    _peerStatus.set(id, { ...entry, state: 'mismatch' }); // another box's body: never stored
    return _peerStatus.get(id);
  }
  const methods = _normalizePeerMethods(read.body, id);
  _peerStatus.set(id, {
    ...entry,
    state: 'ok',
    unknown: false,
    methods,
    // The HUB clock, never the peer's `checkedAt`: TTL math must not be steerable by a box whose clock
    // runs fast (a future stamp would park this entry "fresh" forever). The peer's own per-method
    // stamps are preserved inside `methods[]`, which is where a presenter reads the peer's own age.
    checkedAt: startedAt,
  });
  return _peerStatus.get(id);
}

/**
 * The machine view's additive projection: `{ access, lastProbePath }`.
 *   access          null when this hub never READ the peer, else { checkedAt, stale, unknown, methods }
 *   lastProbePath   null when this hub never probed it, else { kind, url, checkedAt }
 * `stale` is `true` whenever the last read was not a good one, or the good one is older than the TTL
 * (a backwards clock counts as older — never as fresh) — the presenter says "stale", never "off".
 * A reach-only row has `access: null` on purpose: this hub never asked it, and "not read" must not be
 * dressed up as an OFF verdict. Called by lib/machine-registry.js `_machineView`.
 *
 * The caller ALSO passes the
 * row (`ctx.row`) and whether this hub holds a live link to it (`ctx.live`). A LINK-ONLY row with no
 * live link additionally reads `health:'unreachable'` with `reason:'member_link_down'` and `since`
 * (`linkOnlyDownState`) — the named down state, spread onto the view AFTER `health` is set from the
 * row. A linked link-only row (or a non-link-only row) is untouched: the reach overlay already reports
 * it reachable with `transport:'uplink'`.
 */
function viewFields(instanceId, ctx = {}) {
  const down = linkOnlyDownState({
    linkOnly: linkOnlyRow(ctx.row) && !linkedRow(ctx.row),
    live: ctx.live === true,
    since: _num(ctx.row && (ctx.row.lastSeenAt ?? ctx.row.last_seen_at), 0),
  });
  const linkDown = down ? { health: down.health, reason: down.reason, since: down.since } : {};
  const entry = _peerEntry(instanceId);
  if (!entry) return { access: null, lastProbePath: null, ...linkDown };
  const now = _num(ctx.now, Date.now());
  const age = entry.checkedAt ? now - entry.checkedAt : Number.POSITIVE_INFINITY;
  return {
    access: entry.state === 'never' ? null : {
      checkedAt: entry.checkedAt,
      stale: entry.state !== 'ok' || !(age >= 0) || age >= ACCESS_STATUS_TTL_MS,
      unknown: entry.unknown === true,
      methods: entry.methods,
    },
    lastProbePath: entry.url
      ? {
        ...classifyProbePath(entry.url, {
          checkedAt: entry.probeAt,
          relayOrigins: _relayOrigins(entry.methods),
          reachOverlay: entry.reach === true || _reachOverlay(instanceId),
        }),
        // The LAN clock, epoch ms, ALWAYS present — 0 when the answering
        // address is not the row's own private-LAN https one (a restart also reads 0). A reader (and
        // lib/pool-routes.js `forwardUnused`) needs no presence check for it.
        lanSince: _num(entry.lanSince, 0),
      }
      : null,
    ...linkDown,
  };
}

/**
 * The reach-row counterpart of `noteProbe`. A linked machine answers `/api/reach/hello`
 * and nothing else — `/api/access/status` is untagged, so asking it would be a 403 `reach_not_allowed`
 * on the peer's own audit. This records ONLY the observation (the URL that just answered, marked
 * as a reach overlay) and never dials: the row gets its `lastProbePath.kind === 'reach'` without a
 * fetch it is not allowed to make, and `access` stays null because this hub never read one.
 */
function noteReachProbe(instanceId, url, ctx = {}) {
  const id = _token(instanceId, 160);
  const probeUrl = _str(url, 1000);
  if (!id) return null;
  const now = _num(ctx.now, Date.now());
  const previous = _peerEntry(id);
  const entry = {
    state: previous ? previous.state : 'never',
    methods: previous ? previous.methods : [],
    checkedAt: previous ? previous.checkedAt : null,
    unknown: previous ? previous.unknown : false,
    reach: true,
    attemptedAt: previous ? previous.attemptedAt : 0, // no read was attempted, so this never moves
    url: probeUrl || (previous ? previous.url : ''),
    probeAt: probeUrl ? now : (previous ? previous.probeAt : 0),
    // A reach row's address is an ephemeral loopback egress port — never the
    // row's own LAN https address — so the LAN clock is 0 by definition here.
    lanSince: 0,
  };
  _peerStatus.set(id, entry);
  return entry;
}

// ---------------------------------------------------------------------------------------------
// The MEMBER
// REACH report: every pool member's off-LAN origin, or the NAMED reason it has none (or could not be
// verified) and the literal fix. It lives beside the reason enum above because half of those values
// (`not_enrolled`, `enrollment_outcome_unknown`, `probe_failed`) are already this module's words for
// "what the machine's own access answer means".
//
// `reachReport()` is PURE — every input is an argument — so lib/hub-bridge-box.js `status()` and the
// read-only tools/member-reach-report.js build the SAME block from ONE definition of the policy.
// ---------------------------------------------------------------------------------------------

// A managed-device policy forbids
// relay software on some machines, so a missing origin there is a REFUSAL, not an oversight.
//
// The set of known-policy-forbidden instance ids is OWNER CONFIGURATION, never a literal here: a
// machine identity is private data that must not be baked into shipped source (and could not be
// correct for another owner). It is read from `CTM_RELAY_FORBIDDEN_INSTANCES` (comma-separated
// instance ids) through the ONE sanctioned env parser, and defaults to the empty list — so with no
// configuration every member with no origin is reported by its measured reason, and an owner who
// declares the rule gets the explicit refusal sentence instead.
const RELAY_FORBIDDEN_ENV = 'CTM_RELAY_FORBIDDEN_INSTANCES';
// The reason value a policy-forbidden member's row carries. It is a PROTOCOL token (the same string
// memda's box block reads to tell a policy row from a real gap), never a machine identity — the
// identity set stays owner configuration (CTM_RELAY_FORBIDDEN_INSTANCES) above.
const REACH_REASON_RELAY_FORBIDDEN = 'relay_forbidden_by_policy';
// The reason a
// LINK-ONLY member's row carries. It is the SAME protocol token the listener/relay refusals use
// (`outbound_only_machine`, already in REASON_VALUES above), because it names the SAME machine class:
// an outbound-only box that hosts no inbound listener. The reason is emitted even though a link-only
// member self-reports `relayForbidden:true` (its own outbound-only fact) — see `_reachMembers`.
const REACH_REASON_OUTBOUND_ONLY = 'outbound_only_machine';
// The fix for a link-only member. It hosts no relay software and no inbound listener; the pool
// reaches it over the links IT opens, so no `tools/relay-ops.sh` verb helps. Same "none — …" form as
// the refusal above (never empty).
const REACH_FIX_OUTBOUND_ONLY = 'none — this machine dials out (reverse reach)';
// The reason a LINK-ONLY
// member's row carries while this hub holds NO live link to it. Distinct from
// `REACH_REASON_OUTBOUND_ONLY` above: that names the machine CLASS (an outbound-only box), this names
// the TRANSPORT STATE (the link it dials is down). It is in REASON_VALUES above.
const REACH_REASON_MEMBER_LINK_DOWN = 'member_link_down';

/**
 * The down state of a LINK-ONLY pool member, or null when it does not apply.
 *
 * A link-only member exposes no inbound address, so this hub reaches it ONLY over the link that
 * member opened TO this hub. With no live link the member is genuinely unreachable — and the rule says
 * that state is NAMED (`member_link_down`), never silently healed by opening a listener or a tunnel.
 * A live link is not this function's business: the reach overlay already reports it reachable with
 * `transport:'uplink'`.
 *
 * PURE and never throwing: a non-link-only row, or a live link, reads `null`.
 *
 * @param {object} [state]
 * @param {boolean} [state.linkOnly] is the row a link-only member (lib/member-dial-candidates.js `linkOnlyRow`)?
 * @param {boolean} [state.live]     does this hub hold a LIVE link to it right now?
 * @param {number}  [state.since]    epoch ms the link was last seen (or the row first seen unlinked)
 * @returns {{health:'unreachable', reason:string, since:number}|null}
 */
function linkOnlyDownState({ linkOnly = false, live = false, since = 0 } = {}) {
  if (linkOnly !== true || live === true) return null;
  return { health: 'unreachable', reason: REACH_REASON_MEMBER_LINK_DOWN, since: Number(since) || 0 };
}
// The fix for a policy-forbidden machine. It runs NO relay software and stays reachable on its
// LAN; off-LAN it is reached THROUGH a LAN member — so the fix is not an enroll command and must name
// no `tools/relay-ops.sh` verb. (The old wording, "none — this machine dials out (reverse reach)",
// described an outbound-only machine: the opposite of the policy-forbidden laptop, which accepts LAN inbound.)
// Never empty. The exact notice text the owner settled on.
const REACH_FIX_FORBIDDEN = 'none — reachable only on the LAN by policy (no relay on this machine)';

/** The owner-declared policy-forbidden instance ids, in declaration order, de-duplicated. */
function policyForbiddenRelayInstances() {
  let raw = '';
  try {
    // Lazy, like this module's other requires: a caller that never builds a reach report never
    // loads the env parser.
    raw = String(require('./env-flags').strFlag(RELAY_FORBIDDEN_ENV, '') || '');
  } catch {
    return []; // expected: an unreadable env is "no declared policy", never a failed report
  }
  const seen = new Set();
  const out = [];
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (id && !seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out;
}

/** The relay NAME a fix quotes (`--name <slug>`): the origin's first label, else the member.
 *  The host half is the SAME label `relayLabelsOf` derives; `origin` is always a
 *  `_reachOrigin` https origin or null, and for both that helper returns this label unchanged. */
function _reachName(origin, instanceId, displayName) {
  const host = relayLabelsOf({ peer: { relayOrigins: [origin] } })[0];
  const fromId = String(instanceId || '').replace(/^ctm-/, '').replace(/-\d+(-[0-9a-z]+)?$/i, ''); /* machine-id-ok: the id is a CLI slug SOURCE (`tools/relay-ops.sh --name <slug>`), not owner prose; it is normalized to a host-shaped slug, never printed as the raw id */
  const slug = String(host || fromId || displayName || '').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return slug.replace(/^-+|-+$/g, '') || 'member';
}

/** The literal fix for one reason — a real next step (a `tools/relay-ops.sh` verb, except the
 * Refusal, which names no relay software at all). Never empty. */
function _reachFix(reason, name) {
  if (reason === REACH_REASON_OUTBOUND_ONLY) return REACH_FIX_OUTBOUND_ONLY;
  if (reason === REACH_REASON_RELAY_FORBIDDEN) return REACH_FIX_FORBIDDEN;
  if (reason === 'not_enrolled' || reason === 'enrollment_outcome_unknown') return `tools/relay-ops.sh enroll --name ${name} --ssh <user@${name}>`;
  if (reason === 'probe_failed' || reason === 'origin_unverified') return `tools/relay-ops.sh doctor --probe --name ${name}`;
  return `tools/relay-ops.sh doctor --name ${name}`; // 'no_origin_known': nothing readable to act on yet
}

/**
 * The ONE normalized https origin in an advertisement, or null. Mirrors lib/peer-identity.js
 * `normalizeRelayOrigins` (origin form, `https:` only) — the same rule the advertisement edge applies,
 * so a stored origin and a published one can never disagree about what counts as an origin.
 */
function _reachOrigin(value) {
  for (const raw of Array.isArray(value) ? value : []) {
    const text = typeof raw === 'string' ? raw.trim() : '';
    try {
      const parsed = new URL(text);
      if (text && parsed.protocol === 'https:' && parsed.origin === text) return text;
    } catch {
      // expected: a non-URL advertisement is not an origin
    }
  }
  return null;
}

/** A self/peer verification stamp `{ok, at, code}`, or null — malformed is "never verified". */
function _reachVerdict(value) {
  if (!value || typeof value !== 'object' || typeof value.ok !== 'boolean') return null;
  return { ok: value.ok, at: Math.trunc(Number(value.at)) || 0, code: String(value.code || '') };
}

/** `reach.self` — this machine's own origin and its own self-probe verdict. */
function _reachSelf({ selfIdentity, selfOrigin, selfVerdict } = {}) {
  const identity = selfIdentity && typeof selfIdentity === 'object' ? selfIdentity : {};
  const origin = _reachOrigin([selfOrigin]);
  const verdict = _reachVerdict(selfVerdict);
  const verified = verdict ? verdict.ok === true : null;
  const reason = !origin ? 'not_enrolled' : (!verdict ? 'origin_unverified' : (verified ? null : 'probe_failed'));
  const name = _reachName(origin, identity.instanceId, identity.displayName);
  return { origin, verified, at: verdict ? verdict.at : 0, code: verdict ? verdict.code : '', reason, fix: reason ? _reachFix(reason, name) : null };
}

/** instanceId -> the lastOkAt of a RELAY candidate THIS process dialled (`peerStatus()`). */
function _relayLastOk(peerStatus) {
  const dialled = new Map();
  for (const entry of Array.isArray(peerStatus) ? peerStatus : []) {
    const id = String((entry && entry.instanceId) || '');
    if (!id) continue;
    for (const candidate of (entry && Array.isArray(entry.candidates)) ? entry.candidates : []) {
      if (String((candidate && candidate.kind) || '') !== 'relay') continue;
      dialled.set(id, Math.max(Number(dialled.get(id)) || 0, Number(candidate.lastOkAt) || 0));
    }
  }
  return dialled;
}

/**
 * `reach.members` — one row per LOCAL machine row (the same rows the peer lane dials):
 * the origin it advertises, the verification stamp it published, and — when there is no usable origin
 * — the reason and the fix. An unreadable row is REPORTED (`no_origin_known`), never thrown over.
 */
function _reachMembers(rows, peerStatus, forbidden) {
  const dialled = _relayLastOk(peerStatus);
  const blocked = Array.isArray(forbidden) ? forbidden : [];
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const source = row && typeof row === 'object' ? row : {};
    const instanceId = String(source.instanceId || '');
    const displayName = String(source.displayName || '');
    const peer = source.peer && typeof source.peer === 'object' ? source.peer : null;
    // Is this row a LINK-ONLY member (an outbound-only box advertising no inbound address)?
    // Read from every shape the mark can arrive in — the row's own `reach`, its manifest's
    // `executionHost.reach`, or the `peer` block that rides `peer_json` — through the ONE spelling
    // (lib/member-dial-candidates.js `linkOnlyRow`).
    const linkOnly = linkOnlyRow(source);
    const advertised = peer && Array.isArray(peer.relayOrigins) ? peer.relayOrigins : null;
    const origin = _reachOrigin(advertised);
    const verdict = peer ? _reachVerdict(peer.relayVerified) : null;
    const name = _reachName(origin, instanceId, displayName);
    // A member is policy-forbidden when EITHER this reader's own
    // CTM_RELAY_FORBIDDEN_INSTANCES (`blocked`) lists it OR the member SELF-REPORTS it
    // (`peer.relayForbidden === true`, from its own manifest/roster row). Both are checked ONLY while
    // there is no origin — an origin means the member IS reachable off-LAN, so it wins.
    const selfForbidden = !!(peer && peer.relayForbidden === true);
    let reason = null;
    if (!instanceId) reason = 'no_origin_known';
    // A LINK-ONLY member has no inbound address TO advertise, so its missing-origin state is
    // neither a policy refusal nor an enrollment gap: name the real cause FIRST. It must precede the
    // check below, because a link-only member SELF-REPORTS `relayForbidden:true` (its own
    // outbound-only fact) and would otherwise be misread as the policy refusal.
    else if (linkOnly) reason = REACH_REASON_OUTBOUND_ONLY;
    else if (!origin && (blocked.includes(instanceId) || selfForbidden)) reason = REACH_REASON_RELAY_FORBIDDEN;
    // It advertised origins and none survived normalization: an enrollment happened, its outcome did not.
    else if (!origin && advertised && advertised.length) reason = 'enrollment_outcome_unknown';
    else if (!origin) reason = 'not_enrolled';
    else if (!verdict) reason = 'origin_unverified';
    else if (verdict.ok !== true) reason = 'probe_failed';
    return {
      instanceId,
      displayName,
      origin,
      verified: verdict ? verdict.ok === true : null,
      lastOkAt: Number(dialled.get(instanceId)) || 0,
      reason,
      fix: reason ? _reachFix(reason, name) : null,
    };
  });
}

/**
 * The `reach` block — `{ self, members }`, the shape GET /api/hub-bridge/status gains
 * and tools/member-reach-report.js prints. PURE and never throwing: every field comes from an argument,
 * so status() (live deps) and the CLI (local files) produce the identical block.
 */
function reachReport({ selfIdentity, selfOrigin, selfVerdict, rows, peerStatus, forbiddenInstances } = {}) {
  return {
    self: _reachSelf({ selfIdentity, selfOrigin, selfVerdict }),
    members: _reachMembers(rows, peerStatus, forbiddenInstances),
  };
}

/** Test seam: the producer windows, the peer cache and the revision. */
function _resetAccessStatusStateForTests() {
  _cache.clear();
  _peerStatus.clear();
  _peerReads.clear();
  _revision = 0;
}

module.exports = {
  ACCESS_STATUS_SCHEMA,
  ACCESS_STATUS_TTL_MS,
  ACCESS_STATUS_DEADLINE_MS,
  PEER_STATUS_PATH,
  AVAILABILITY_VALUES,
  CONNECTOR_VALUES,
  SERVICE_VALUES,
  REASON_VALUES,
  PROBE_PATH_KINDS,
  classifyProbePath,
  collectStatus,
  invalidateAccessStatus,
  normalizeOrigin,
  normalizeSnapshot,
  noteReachProbe,
  noteProbe,
  readMethodStatus,
  viewFields,
  // The relay-origin reader stays exported (it is the ONE rule for "which origins can
  // this peer be dialled at"), now the peer's OWN origins only — see the fn doc. lib/peer-identity.js
  // `ownRelayOrigins()` keeps its own copy of the same rule on the MANIFEST side, and the two
  // are pinned together by the tests that read both.
  _relayOrigins,
  // The reach policy — the `reach` block's ONE builder, its allowlist and
  // the sentence. lib/hub-bridge-box.js `status()` and tools/member-reach-report.js both read it.
  policyForbiddenRelayInstances,
  REACH_FIX_FORBIDDEN,
  REACH_REASON_RELAY_FORBIDDEN,
  // The link-only member's reason + fix, exported like the policy-forbidden pair above.
  REACH_FIX_OUTBOUND_ONLY,
  REACH_REASON_OUTBOUND_ONLY,
  // The named down state of a link-only member this hub holds no link to.
  REACH_REASON_MEMBER_LINK_DOWN,
  linkOnlyDownState,
  reachReport,
  _resetAccessStatusStateForTests,
};
