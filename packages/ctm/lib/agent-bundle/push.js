'use strict';

/**
 * The HUB side of the
 * agent-skill push — build the bundle for the box's platform, ask which blobs it lacks, upload
 * those, then PUT the manifest.
 *
 * Three rules drive every decision here:
 *   Push once per hash, only missing blobs. The `POST /missing` round trip is the authority (the
 *        box may have garbage-collected a tree dropped), so it runs on EVERY push — including a
 *        push whose tree this process has already delivered. One O(1) question in
 *        front of it (`GET /api/agent-bundles/have-tree/<treeHash>`): when the box answers "my pointer
 *        is this tree and its directory is there", the push is already delivered and neither the
 *        hash round trip nor the manifest PUT runs. Every other answer — false, 403/404 (an older
 *        box), a transport fault, an unreadable body — falls through to the path below unchanged.
 *   Skills NEVER block a session. `budgetMs` (10 s by default) bounds the CALLER'S WAIT — not
 *        the push — and any failure (4xx/5xx, a build error, an unreadable blob)
 *        comes back as `{ok:false, code, detail}`: the caller records it on the machine row and
 *        forwards the create exactly as it would have without skills.
 *   The manifest carries ONLY `{schema, treeHash, entries}`. `blobsByHash` is hub-local by
 *        construction (build.js says so) and `items` / `heldBack` / `warnings` are hub-side reporting
 *        that must never ride the wire — they are not part of the box's manifest contract.
 *
 * A push
 * outlives the create's wait, one push per box, and every result says which phase cost what:
 *   The push's lifetime is decoupled from the caller's wait. On budget expiry `pushBundleToBox`
 *         resolves `{ok:false, code:'agent_bundle_push_timeout', continuing:true, phase, timings}`
 *         and the push is NOT aborted — it runs on to completion or to `BACKGROUND_CEILING_MS`
 *         (120 s, `options.ceilingMs` in tests), whichever is first. The push's final result goes to
 *         `options.onLateResult(result)` EXACTLY ONCE, and only when THIS call timed out and THIS call
 *         STARTED the push (a joined caller never gets a late result — the starter's caller records the
 *         outcome once). A throwing `onLateResult` is REPORTED with `console.warn`, never left as an
 *         unhandled rejection. The work promise never rejects.
 *   Single-flight per box: a call while a push to the same `instanceId` is in flight starts
 *         nothing — it waits on that push with its OWN budget and returns its result (or its own
 *         timeout) with `joined:true`. At most one upload per box at a time; a joiner costs zero
 *         requests. Configuration failures (no credential / fetch / url) return before any of this.
 *   Every result (ok, failure, timeout snapshot, late, ceiling) carries
 *         `timings: {buildMs, haveTreeMs, missingMs, readMs, uploadMs, manifestMs, totalMs, batches,
 *         batchesDone}` measured with `options.monotonicNow` (default `performance.now`), rounded to
 *         integer ms and summed across the 409 retry. A batch POST or an oversize PUT is ONE
 *         batch. `haveTreeMs` is the O(1) presence probe; it is 0 on a push that never
 *         reached it and ≥ 0 on every push that did.
 *
 * Error codes (the closed set; `detail` is a short message and never carries a token, a bearer or
 * any file contents):
 *   agent_bundle_build_failed    the bundle could not be built (or built into something unusable)
 *   agent_bundle_push_timeout    the caller's budget expired (the push keeps running until its
 *                                ceiling) — `continuing:true` on the budget result, `ceiling:true` on
 *                                the ceiling result
 *   agent_bundle_push_http_<n>   the box answered a non-2xx status
 *   agent_bundle_push_network    the transport failed, or nothing could be dialled
 *   agent_bundle_push_no_credential  no peer credential is configured (a configuration error)
 *
 * Adds the pinned dial's own refusals to that set, verbatim, so a LAN-paired row
 * the hub cannot pin for reads as itself instead of a network fault: `machine_tls_pin_missing` (the
 * row publishes no pin for this origin — the dial is refused before a socket opens),
 * `machine_tls_pin_mismatch` (the peer's leaf is not the pinned one) and `machine_plaintext_refused`.
 *
 * A non-2xx push also carries the BOX's own reason, when it named one, as `boxCode` on the failure
 * result. `code` is unchanged —
 * a `403 {"code":"agent_bundle_peer_unidentified"}` is still `agent_bundle_push_http_403` — and the
 * `boxCode` key is ABSENT when the body had no code, or a code that is not a snake_case token.
 *
 * Request count, not concurrency, is the scarce resource. The box charges every request to one
 * `peer` rate bucket keyed by the HUB (lib/auth-rate-limit.js:16-24: burst 120, 600/min), and that
 * same key carries the hub's live keystroke/prompt relay for every box session — so a per-blob upload
 * of a large home
 * answers 429 at request 125 and starves the relay while it runs. Uploads go in BATCHES instead:
 * blobs are packed in order into groups of at most BATCH_MAX_RAW_BYTES
 * (4 MiB) raw bytes and POSTed one group at a time — the REAPI `FindMissingBlobs` + `BatchUpdateBlobs`
 * shape, with the existing per-blob `PUT /blobs/<hex>` kept as the ByteStream analogue for a single
 * oversized blob. A first push therefore costs `3 + ⌈bytes/4 MiB⌉ + (oversize blobs)` requests (the
 * have-tree probe counts too), and a tree the box already holds costs exactly ONE; the per-process
 * cache is described at `_pushedTrees` below.
 */

const fsp = require('fs/promises');
const os = require('os');

const { buildAgentBundle } = require('./build');
// A push targets a
// machine ROW url, and a LAN-paired row's url is a private-LAN https origin with a self-signed leaf.
// Handing that origin to a plain fetch opens an UNPINNED TLS socket: every leg is refused by name
// before TLS, so the create's own dial never ran at all — the first leg to report masked the
// swallow-on-failure probe and have-tree legs above it, which read as "no answer".
// Every request of a push therefore rides the ONE pin transport (`peerFetch`) under the row the
// caller holds; a url that is not a private LAN address, and a push with no row at all, reach the
// caller's own fetch untouched (byte-for-byte today's behaviour).
const { peerFetch, PEER_TRANSPORT_CODES } = require('../peer-transport');
// Every leg of a push whose caller injected no fetch rides `meshFetch` — the global
// `fetch` with no active env proxy (byte-for-byte today's behaviour), `directFetch` once one is, so a
// box push is never hairpinned through a user's proxy. An injected `opts.fetchImpl` is untouched.
const { meshFetch } = require('@memda/shared/network/egress-proxy');

/** The dial's own refusal vocabulary — the codes a push must REPORT, never flatten to a network fault. */
const PEER_DIAL_CODES = new Set(Object.values(PEER_TRANSPORT_CODES));

const DEFAULT_BUDGET_MS = 10_000;
// Low-connectivity: the CALLER's wait for a push to a named box follows that
// box's measured RTO (5 RTO, ceiling 30 s); the constant above stays the floor.
const PUSH_BUDGET = Object.freeze({ rtts: 5, ceilingMs: 30_000 });
const lqWiring = require('../link-quality-wiring');
/**
 * The raw-byte budget of ONE batch request. Base64 grows it to ~5.4 MiB, under the box's
 * `MAX_BATCH_BODY_BYTES` of 8 MiB. A single blob larger than this goes alone through the existing
 * per-blob PUT (the REAPI ByteStream analogue).
 */
const BATCH_MAX_RAW_BYTES = 4 * 1024 * 1024;
const MAX_DETAIL_CHARS = 200;
const HEX_RE = /^[0-9a-f]{64}$/;
/**
 * The shape a box's own reason may
 * take. The box answers a non-2xx with `{code}` — a snake_case token — and `code` alone cannot say
 * WHY (a 403 is "peer unidentified" or a dozen other refusals). Kept only if it matches this form,
 * so nothing arbitrary (a path, a sentence, an uppercase word) can ride into the machine row.
 */
const BOX_CODE_RE = /^[a-z][a-z0-9_]{0,79}$/;
/** build.js's `computeTreeHash` form. A hash the box would reject on format is a local build failure. */
const TREE_HASH_RE = /^sha256:[0-9a-f]{64}$/;

const CODE_BUILD_FAILED = 'agent_bundle_build_failed';
const CODE_TIMEOUT = 'agent_bundle_push_timeout';
const CODE_NETWORK = 'agent_bundle_push_network';
const CODE_NO_CREDENTIAL = 'agent_bundle_push_no_credential';

/**
 * Per-process push cache: instanceId -> Set<treeHash> of trees this process has successfully
 * delivered to that box.
 *
 * CHOICE (this is deliberate): a cache HIT still asks the BOX — the O(1) question replaced the
 * `POST /missing` probe with the cheaper `GET /have-tree/<T>` in front of it, and the check that
 * reveals a garbage-collected tree is the box's own truth either way. The manifest PUT is skipped
 * ONLY when the box says it already holds this tree. The reasoning: a box's hub pointer moves only
 * when THIS hub successfully PUTs a manifest for that peer, and `(instanceId, treeHash)` is the cache
 * key, so "we pushed T to box B in this process and B still holds it" means B's pointer already names
 * T and its tree directory is protected by the pointer rule. That is exactly ("the second
 * create with no change uploads 0 blobs and 0 manifest bytes beyond the presence check"). A box that
 * lost the tree or moved its pointer answers false, and then the full push runs as usual — the skip
 * can never hide a missing tree.
 */
const _pushedTrees = new Map();

/**
 * How long a push may run on after the caller stopped waiting, before its
 * AbortController is aborted and the push reports a ceiling failure. 11.3 MB on the wire / 120 s ≈
 * 94 KB/s, so this covers any link the relay itself is usable on; `options.ceilingMs` overrides it.
 */
const BACKGROUND_CEILING_MS = 120_000;

/**
 * Single-flight per box — `instanceId -> {promise, progress, controller}` for every push
 * this process has running. A second call for the same box JOINS the running push instead of sending
 * a second copy of the bundle through the one `peer` bucket the relay shares.
 */
const _inFlight = new Map();

/**
 * The entry prefixes a box that has no `GET /api/agent-bundles/capabilities` route
 * accepts — exactly the three `PATH_PREFIXES` every deployed box was built with. An older box
 * therefore receives today's tree, plus the skill-form commands, and nothing it would refuse.
 */
const LEGACY_BOX_PREFIXES = Object.freeze(['claude/.claude/skills/', 'plugins/', 'codex/']);

/** Per-process capability cache: instanceId -> {prefixes, ctmPlugin, at} (plus below).
 *  A box's prefix list and its `ctmPlugin` flag are properties of the box's release, so one answer is
 *  enough — for CAPABILITY_TTL_MS; only a DEFINITIVE answer is cached at all. */
const _boxCapabilities = new Map();

/**
 * How long a cached capability answer is
 * believed. Between hub restarts a box CAN change under us — that is the whole skew this change handles: a
 * box restarted onto the plugin release starts advertising `ctmPlugin: true`, and a cached `false`
 * would keep shipping hub copies that shadow its own (measured: an `--add-dir` copy holds the bare
 * name over a plugin skill). The cost of the TTL is one GET per box per 10 min.
 */
const CAPABILITY_TTL_MS = 10 * 60 * 1000;

/**
 * What `machine` will accept, asked once per hub process per
 * CAPABILITY_TTL_MS.
 *
 * The three outcomes are deliberately different:
 *   200 `{prefixes}`  the box's own list, plus `ctmPlugin: body.ctmPlugin === true`, cached.
 *   404               the box predates this route — the LEGACY three with `ctmPlugin:false`, cached (a
 *                     release does not change under a running hub process).
 *   anything else     network fault, a 403, an unreadable body — the LEGACY three with
 *                     `ctmPlugin:false` for THIS push only, and NOT cached, so the next push asks again
 *                     instead of pinning a box to the legacy path because of one bad moment.
 *
 * `ctmPlugin` is true ONLY for a 200 whose body says exactly `true`: a missing field, an older box's
 * 404, a non-2xx or a fault all mean "this box's launches do not carry the ctm plugin", which is the
 * pre-plugin behaviour.
 *
 * Never throws and never fails a push: a feature-detect that cannot answer means "behave exactly like
 * the release before this one did". The request rides the push's own signal, so the ceiling still
 * bounds it.
 *
 * @param {{instanceId?: string, url?: string}} machine
 * @param {{fetchImpl?: Function, headers?: object, signal?: AbortSignal, now?: Function}} [options]
 *   `now` is the clock the TTL is measured with (default `Date.now`) — the test seam for expiry.
 * @returns {Promise<{prefixes: string[], ctmPlugin: boolean}>}
 */
async function boxBundleCapabilities(machine, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const instanceId = _string(machine && machine.instanceId, 160);
  const cached = instanceId ? _boxCapabilities.get(instanceId) : null;
  if (cached && now() - cached.at < CAPABILITY_TTL_MS) {
    return { prefixes: cached.prefixes, ctmPlugin: cached.ctmPlugin === true };
  }
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? meshFetch : null);
  const url = _joinUrl(machine && machine.url, '/api/agent-bundles/capabilities');
  if (!fetchImpl || !url) return { prefixes: LEGACY_BOX_PREFIXES, ctmPlugin: false };
  let response;
  try {
    response = await fetchImpl(url, { method: 'GET', headers: opts.headers, signal: opts.signal });
  } catch {
    // REPORT-free by design: an unreachable box is answered by the missing/have-tree legs below.
    return { prefixes: LEGACY_BOX_PREFIXES, ctmPlugin: false };
  }
  const status = Number(response && response.status) || 0;
  if (status === 404) return _cacheCapabilities(instanceId, LEGACY_BOX_PREFIXES, false, now());
  if (status < 200 || status >= 300) return { prefixes: LEGACY_BOX_PREFIXES, ctmPlugin: false };
  const body = await _readJson(response);
  const raw = body && Array.isArray(body.prefixes) ? body.prefixes : null;
  if (!raw) return { prefixes: LEGACY_BOX_PREFIXES, ctmPlugin: false };
  const prefixes = raw.map((prefix) => _string(prefix, 200)).filter(Boolean);
  return _cacheCapabilities(instanceId, prefixes, body.ctmPlugin === true, now());
}

/** Cache a definitive answer for `instanceId` (an unknown instance id is never cached). */
function _cacheCapabilities(instanceId, prefixes, ctmPlugin, at) {
  if (instanceId) _boxCapabilities.set(instanceId, { prefixes, ctmPlugin: ctmPlugin === true, at });
  return { prefixes, ctmPlugin: ctmPlugin === true };
}

/** Test seam: the cache is module state and must never leak between tests. In-flight pushes too. */
function _resetPushCacheForTests() {
  _pushedTrees.clear();
  _boxCapabilities.clear();
  for (const entry of _inFlight.values()) {
    try {
      entry.controller.abort();
    } catch {
      // expected: an already-aborted controller
    }
  }
  _inFlight.clear();
}

/** The nine numbers every result carries, in one place (added `haveTreeMs`). */
function _newTimings() {
  return {
    buildMs: 0, haveTreeMs: 0, missingMs: 0, readMs: 0, uploadMs: 0, manifestMs: 0,
    totalMs: 0, batches: 0, batchesDone: 0,
  };
}

function _defaultMonotonicNow() {
  return performance.now();
}

/**
 * The per-push progress — the phase the push is in, the batch counters, and the timings —
 * read by a budget/ceiling snapshot while the push is still running. `measure` is the only way a phase
 * is entered, so `phase` is always the phase whose work is in flight.
 */
function _newProgress(monotonicNow) {
  const started = monotonicNow();
  const timings = _newTimings();
  const progress = {
    phase: 'build',
    batches: 0,
    batchesDone: 0,
    timings,
    /** Run `fn` with `phase` current; charge the elapsed wall time to `timings[phaseKey]` (summed). */
    async measure(phase, phaseKey, fn) {
      progress.phase = phase;
      const t0 = monotonicNow();
      try {
        return await fn();
      } finally {
        timings[phaseKey] += Math.max(0, Math.round(monotonicNow() - t0));
      }
    },
    /** One planned group (a batch POST or an oversize PUT). */
    plan(count) {
      timings.batches += Math.max(0, Number(count) || 0);
      progress.batches = timings.batches;
    },
    /** One acknowledged group (its 2xx came back). */
    planned() {
      timings.batchesDone += 1;
      progress.batchesDone = timings.batchesDone;
    },
    /** A copy, safe to hand out while the push keeps writing. */
    snapshot() {
      timings.totalMs = Math.max(0, Math.round(monotonicNow() - started));
      return { ...timings };
    },
  };
  return progress;
}

/** The result the caller gets when its own wait (not the push) ran out. */
function _budgetExpired(budgetMs, progress) {
  return {
    ok: false,
    code: CODE_TIMEOUT,
    detail: `push exceeded ${budgetMs}ms in ${progress.phase}; continuing in background`,
    phase: progress.phase,
    timings: progress.snapshot(),
    continuing: true,
  };
}

/** The result every waiter gets when the push itself ran past BACKGROUND_CEILING_MS. */
function _ceilingExpired(ceilingMs, progress) {
  return {
    ok: false,
    code: CODE_TIMEOUT,
    detail: `push exceeded ceiling ${ceilingMs}ms in ${progress.phase}`,
    phase: progress.phase,
    ceiling: true,
    timings: progress.snapshot(),
  };
}

/**
 * Bound the CALLER'S WAIT — never the push. Resolves `{timedOut:false, result}` when the push
 * settles first, or `{timedOut:true, result:<snapshot>}` when `budgetMs` expires first. It owns no
 * controller and aborts nothing: the deadline here is Node's own unref'd `AbortSignal.timeout`, or the
 * caller's `budgetSignal` when it supplies one (a test ends the wait at an exact point of the push).
 */
function _budgetWait(promise, budgetMs, progress, budgetSignal = null) {
  return new Promise((resolve) => {
    let settled = false;
    const deadline = budgetSignal || AbortSignal.timeout(Math.max(1, Number(budgetMs) || DEFAULT_BUDGET_MS));
    if (deadline.aborted) {
      settled = true;
      resolve({ timedOut: true, result: _budgetExpired(budgetMs, progress) });
      return;
    }
    deadline.addEventListener('abort', () => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true, result: _budgetExpired(budgetMs, progress) });
    }, { once: true });
    promise.then((result) => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: false, result });
    }, (error) => {
      // Defensive: the work promise never rejects, but a regression here must still not hang a create.
      if (settled) return;
      settled = true;
      resolve({ timedOut: false, result: _fail(CODE_NETWORK, error) });
    });
  });
}

function _string(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** A short, safe `detail`: bounded, single-line, and never a credential. */
function _safeDetail(value) {
  let text = value instanceof Error
    ? String(value.message || value.name || 'error')
    : String(value == null ? '' : value);
  // Defensive: a transport error message is caller-supplied text, and the only secret this module
  // holds is the bearer in `peerHeaders` — so redact the shape a bearer takes before it can escape.
  text = text.replace(/bearer\s+[^\s,;]+/gi, 'bearer <redacted>');
  text = text.replace(/[\r\n\t]+/g, ' ').trim();
  return text.slice(0, MAX_DETAIL_CHARS);
}

/**
 * The `code` a TRANSPORT failure is reported with: the pinned dial's OWN refusal when it
 * named one — `machine_tls_pin_missing` (the row pins nothing for this origin), `machine_tls_pin_mismatch`
 * (the leaf is not the pinned one) or `machine_plaintext_refused` — else this module's
 * `agent_bundle_push_network`. Without this a LAN-paired box whose pin the hub never learned reads on
 * the Machines line as a bare network fault, which is exactly the misdiagnosis the live symptom was.
 */
function _networkCode(error) {
  const code = _string(error && error.code, 80);
  return PEER_DIAL_CODES.has(code) ? code : CODE_NETWORK;
}

function _fail(code, detail, boxCode) {
  const result = { ok: false, code, detail: _safeDetail(detail) };
  // `boxCode` is present ONLY when the box really named a code — an absent key, never an
  // empty string, so a reader can tell "the box said nothing" from "the box said ''".
  const reason = _boxCodeString(boxCode);
  if (reason) result.boxCode = reason;
  return result;
}

/** The box's own reason, kept only when it is a plain snake_case token (BOX_CODE_RE). */
function _boxCodeString(value) {
  const text = _string(value, 80);
  return BOX_CODE_RE.test(text) ? text : '';
}

/**
 * Read a refusal body with the bounded `_readJson` and keep `body.code` if it matches
 * BOX_CODE_RE, else `body.error` if THAT matches, else ''. The box's own route handlers answer
 * `{code}` (a snake_case token), but the auth WALL answers `{error}` (server.js:11791) — so a
 * 429 reads as `rate_limited` and an old box with no batch route reads as `auth_rule_missing`.
 * Never throws: a body this hub cannot read is "the box said nothing", and the push still reports by
 * status.
 */
async function _boxCodeOf(response) {
  const body = await _readJson(response);
  return _boxCodeString(body && body.code) || _boxCodeString(body && body.error);
}

/** `http_<status>` for every non-2xx the box answers, including its 409/413/422 refusals. */
function _httpFail(status, detail, boxCode) {
  return _fail(`agent_bundle_push_http_${Number(status) || 0}`, detail, boxCode);
}

/** The bundle's unique entry hashes, in entry order, deduped — the `/missing` request body. */
function _uniqueHashes(entries) {
  const hashes = [];
  const seen = new Set();
  for (const entry of entries) {
    const hex = _string(entry && entry.sha256, 64);
    if (seen.has(hex)) continue;
    seen.add(hex);
    hashes.push(hex);
  }
  return hashes;
}

/** Every entry's hash must be a 64-hex digest: the box would 422 anything else, so fail locally. */
function _entriesAreWellFormed(entries) {
  if (!Array.isArray(entries)) return false;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') return false;
    if (!HEX_RE.test(_string(entry.sha256, 64))) return false;
  }
  return true;
}

function _joinUrl(baseUrl, pathname) {
  const base = _string(baseUrl, 1000).replace(/\/+$/, '');
  if (!base) return '';
  try {
    return new URL(pathname, base).toString();
  } catch {
    // expected: an unparseable machine url is a dial failure, never a throw out of a create
    return '';
  }
}

async function _readJson(response) {
  try {
    return await response.json();
  } catch {
    // expected: a non-JSON body is a refusal we report by STATUS, not a parse failure of our own
    return null;
  }
}

/**
 * Push `targetPlatform`'s bundle to `machine` = `{instanceId, url}`.
 *
 * @param {{instanceId: string, url: string}} machine
 * @param {object} options
 * @param {Function} [options.fetchImpl]   the fetch implementation (injectable for tests)
 * @param {object}   [options.row]         the machine ROW this push targets (`row.lanTls` is the pin a
 *                                         private-LAN dial is verified against). Absent ⇒ the
 *                                         caller's own fetch is used exactly as before.
 * @param {Function} [options.peerFetch]   the pin transport every request rides when `row` is present
 *                                         (defaults to lib/peer-transport.js `peerFetch`; injectable)
 * @param {object}   [options.peerHeaders] the Authorization + X-CTM-Sync-Peer headers the dial uses
 * @param {string}   options.targetPlatform 'darwin' | 'linux' | 'win32' — the BOX's os
 * @param {string[]} [options.excludePlugins] plugin names never shipped to this box
 * @param {number} [options.budgetMs] the CALLER's wait (the push itself runs on to the ceiling)
 * @param {AbortSignal} [options.budgetSignal] ends the caller's wait in place of the budgetMs timer
 *                                         (injectable for tests)
 * @param {number} [options.ceilingMs] how long the push may run past the wait (default
 *                                         BACKGROUND_CEILING_MS)
 * @param {Function} [options.onLateResult] `(result) => void` — the push's final result, exactly once,
 *                                         and only for a caller that timed out AND started the push
 * @param {Function} [options.monotonicNow] the monotonic clock the timings are measured with
 * @param {Function} [options.build]       the bundle builder (injectable for tests)
 * @param {Function} [options.now]         the clock for the cache stamp
 * @param {object}   [options.env]         the env the build reads
 * @param {string}   [options.homeDir]     the home the build reads
 * @returns {Promise<{ok: true, treeHash: string, uploadedBlobs: number, uploadedBytes: number,
 *   sentCount: number, heldBack: Array, timings: object}|{ok: false, code: string, detail: string,
 *   boxCode?: string, phase?: string, continuing?: true, ceiling?: true, timings: object}>}
 *   `boxCode` is the box's own refusal reason, present ONLY when it named a well-formed one.
 *   `timings` is on EVERY result; `joined` marks a caller that waited on someone else's push.
 */
async function pushBundleToBox(machine, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  // A reach peer carries the session plane only. The bundle routes are not
  // reach-tagged, so a push over a link would only produce a 403 `reach_not_allowed` on the hub's
  // audit trail. Refused here as a named, non-network result rather than dialled.
  if (_string(machine && machine.transport, 40) === 'reach') {
    return _fail('agent_bundle_not_on_reach', 'a reach peer carries the session plane only; no bundle push rides a link');
  }
  const rawFetch = opts.fetchImpl || (typeof fetch === 'function' ? meshFetch : null);
  // The machine row this push targets, and the pin transport every one of its legs
  // rides. With a row, ALL of this push's requests — the capability probe, have-tree, missing, the blob
  // PUT/POST and the manifest — go through `peerFetch`, which dials a private-LAN `https:` origin ONLY
  // under the row's pin (`machine_tls_pin_missing` when the row pins nothing for it) and hands every
  // other url, and every push with no row, to `rawFetch` untouched.
  const row = opts.row && typeof opts.row === 'object' ? opts.row : null;
  const dial = typeof opts.peerFetch === 'function' ? opts.peerFetch : peerFetch;
  const fetchImpl = rawFetch && row
    ? (url, init) => dial(url, init, { row, fetchImpl: rawFetch })
    : rawFetch;
  // An explicit caller `budgetMs` still wins; otherwise the budget follows the target
  // box's measured RTO (DEFAULT_BUDGET_MS is the floor).
  const budgetMs = Number(opts.budgetMs) || lqWiring.linkBudgetMs(_string(machine && machine.instanceId, 160), DEFAULT_BUDGET_MS, PUSH_BUDGET);
  const budgetSignal = opts.budgetSignal instanceof AbortSignal ? opts.budgetSignal : null;
  const build = typeof opts.build === 'function' ? opts.build : buildAgentBundle;
  const targetPlatform = _string(opts.targetPlatform, 40);
  const excludePlugins = Array.isArray(opts.excludePlugins) ? opts.excludePlugins.map((name) => _string(name, 200)).filter(Boolean) : [];
  const headers = opts.peerHeaders && typeof opts.peerHeaders === 'object' ? opts.peerHeaders : null;
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const homeDir = _string(opts.homeDir, 1000) || os.homedir();
  const instanceId = _string(machine && machine.instanceId, 160);
  const baseUrl = _string(machine && machine.url, 1000);
  const monotonicNow = typeof opts.monotonicNow === 'function' ? opts.monotonicNow : _defaultMonotonicNow;
  const ceilingMs = Math.max(1, Math.round(Number(opts.ceilingMs) || BACKGROUND_CEILING_MS));
  const onLateResult = typeof opts.onLateResult === 'function' ? opts.onLateResult : null;

  // Configuration failures, named as such: a push is skipped, never attempted anonymously — and
  // never enters _inFlight (a joiner must never wait on a push that was never started).
  if (!headers) return _fail(CODE_NO_CREDENTIAL, 'no peer credential is configured for this machine');
  if (!fetchImpl) return _fail(CODE_NETWORK, 'no fetch implementation is available');
  if (!baseUrl) return _fail(CODE_NETWORK, 'machine url is missing');
  const missingUrl = _joinUrl(baseUrl, '/api/agent-bundles/missing');
  if (!missingUrl) return _fail(CODE_NETWORK, 'machine url is not a valid url');

  // single-flight per box. A push to this instanceId is already in flight: start NOTHING, wait
  // on it with this caller's own budget, and hand back its result (`joined:true`). A joiner never
  // calls its own `onLateResult` — the starter's caller records the outcome exactly once.
  const running = _inFlight.get(instanceId);
  if (running) {
    const waited = await _budgetWait(running.promise, budgetMs, running.progress, budgetSignal);
    return { ...waited.result, joined: true };
  }

  const controller = new AbortController();
  const progress = _newProgress(monotonicNow);
  // The CEILING — and only the ceiling — aborts the push. The budget above never does.
  const ceilingResult = new Promise((resolve) => {
    AbortSignal.timeout(ceilingMs).addEventListener('abort', () => {
      try {
        controller.abort();
      } catch {
        // expected: an already-aborted controller
      }
      resolve(_ceilingExpired(ceilingMs, progress));
    }, { once: true });
  });

  // The work promise NEVER rejects; every failure is a result. Every result carries `timings`.
  const push = _runPush({
    build, targetPlatform, excludePlugins, env, homeDir, headers, fetchImpl, baseUrl, missingUrl, instanceId, controller, progress, opts,
  }).then(
    (result) => (result && result.timings ? result : { ...result, timings: progress.snapshot() }),
    // Defensive: `_runPush` resolves its own failures, so a rejection here is a bug — never a hang.
    (error) => ({ ..._fail(CODE_NETWORK, error), timings: progress.snapshot() }),
  );
  const work = Promise.race([push, ceilingResult]);

  const entry = { promise: work, progress, controller };
  _inFlight.set(instanceId, entry);
  // The entry is deleted when the push settles — and only if the map still holds THIS entry.
  const release = () => {
    if (_inFlight.get(instanceId) === entry) _inFlight.delete(instanceId);
  };
  work.then(release, release);

  const waited = await _budgetWait(work, budgetMs, progress, budgetSignal);
  if (!waited.timedOut) return waited.result;

  // This call timed out AND this call started the push, so it — and only it — owns the late
  // result. A throwing callback is REPORTED, never an unhandled rejection.
  if (onLateResult) {
    work.then((late) => {
      try {
        onLateResult(late);
      } catch (error) {
        console.warn(`[agent-bundle] onLateResult threw for ${instanceId}: ${_safeDetail(error)}`);
      }
    }, () => { /* unreachable: the work promise never rejects */ });
  }
  return waited.result;
}

/**
 * The push itself (and the phase bookkeeping): build, ask what is missing, upload,
 * PUT the manifest, with the 409 retry. Resolves a result — it never rejects — and reads its
 * `progress` to say which phase is in flight when a budget/ceiling snapshot is taken.
 */
async function _runPush(ctx) {
  const {
    build, targetPlatform, excludePlugins, env, homeDir, headers, fetchImpl, baseUrl, missingUrl,
    instanceId, controller, progress, opts,
  } = ctx;
  const signal = controller.signal;
  try {
    // Ask what this box accepts BEFORE building for it — the one thing that decides
    // whether the tree carries `projects/`. A box that never answered (or predates the route) gets the
    // legacy three prefixes, which is exactly the earlier tree plus the skill-form commands.
    // The same probe answers whether the box's
    // own launches carry the ctm plugin — a box that does not gets the hub's plugin skills instead.
    const caps = await boxBundleCapabilities(
      { instanceId, url: baseUrl },
      { fetchImpl, headers, signal },
    );
    let bundle = null;
    try {
      bundle = await progress.measure('build', 'buildMs', () => build({
        targetPlatform,
        excludePlugins,
        env,
        homeDir,
        includeProjects: caps.prefixes.includes('projects/'),
        boxHasCtmPlugin: caps.ctmPlugin === true,
      }));
    } catch (error) {
      return _fail(CODE_BUILD_FAILED, error);
    }
    const treeHash = _string(bundle && bundle.treeHash, 80);
    const entries = bundle && bundle.entries;
    const blobsByHash = bundle && bundle.blobsByHash;
    if (!TREE_HASH_RE.test(treeHash) || !_entriesAreWellFormed(entries) || !(blobsByHash instanceof Map)) {
      // REPORT-grade: the builder handed us a bundle the box could never accept. Same code as a
      // build error — nothing left this hub, and the caller treats it identically.
      return _fail(CODE_BUILD_FAILED, 'the bundle is not usable');
    }

    const jsonInit = (body) => ({
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    const manifestUrl = _joinUrl(baseUrl, `/api/agent-bundles/manifests/${encodeURIComponent(treeHash)}`);

    /**
     * ONE O(1) question before the
     * 822-hash probe — "is your pointer for me this tree, and is its directory there?".
     *
     * TRUE only for a 2xx whose JSON body is exactly `{present: true}`. EVERY other outcome — a
     * `{present:false}`, a 403/404 from an older box, a transport failure, an unreadable or malformed
     * body — is FALSE, and false means today's full path runs unchanged: this probe can only ever make
     * a push cheaper, never change what a box ends up holding, and never turn into a failure.
     */
    const haveTreeCheck = () => progress.measure('haveTree', 'haveTreeMs', async () => {
      const url = _joinUrl(baseUrl, `/api/agent-bundles/have-tree/${encodeURIComponent(treeHash)}`);
      if (!url) return false;
      let response;
      try {
        response = await fetchImpl(url, { method: 'GET', headers, signal });
      } catch {
        // REPORT-free by design: an unreachable/older box is answered by the missing check below.
        return false;
      }
      const status = Number(response && response.status) || 0;
      if (status < 200 || status >= 300) return false;
      const body = await _readJson(response);
      return !!(body && body.present === true);
    });

    const missingCheck = () => progress.measure('missing', 'missingMs', async () => {
      let response;
      try {
        response = await fetchImpl(missingUrl, jsonInit({ blobs: hashes }));
      } catch (error) {
        throw Object.assign(new Error(_safeDetail(error)), { code: _networkCode(error) });
      }
      const status = Number(response && response.status) || 0;
      if (status < 200 || status >= 300) {
        throw Object.assign(new Error(`missing check answered ${status}`), {
          code: `agent_bundle_push_http_${status}`,
          // The box's reason rides the throw so the outer catch can keep it.
          boxCode: await _boxCodeOf(response),
        });
      }
      const body = await _readJson(response);
      const raw = body && Array.isArray(body.missing) ? body.missing : [];
      // The box is the authority on WHICH blobs it lacks; it is not trusted for how many times a
      // hash appears (a repeat would otherwise be uploaded, and counted, twice).
      const wanted = [];
      const seen = new Set();
      for (const value of raw) {
        const hex = _string(value, 64);
        if (!HEX_RE.test(hex) || seen.has(hex)) continue;
        seen.add(hex);
        wanted.push(hex);
      }
      return wanted;
    });

    /** The REAPI ByteStream analogue: ONE blob over the existing per-blob PUT. */
    const putOneBlob = async (hex, buffer) => {
      let response;
      try {
        response = await fetchImpl(_joinUrl(baseUrl, `/api/agent-bundles/blobs/${hex}`), {
          method: 'PUT',
          headers: { ...headers, 'content-type': 'application/octet-stream' },
          body: buffer,
          signal,
        });
      } catch (error) {
        throw Object.assign(new Error(_safeDetail(error)), { code: _networkCode(error) });
      }
      const status = Number(response && response.status) || 0;
      if (status < 200 || status >= 300) {
        throw Object.assign(new Error(`blob ${hex.slice(0, 12)} answered ${status}`), {
          code: `agent_bundle_push_http_${status}`,
          // A 409/413/422 here is the box refusing for a reason (blobs_missing, too big, hash
          // mismatch) — keep it exactly as the missing check does.
          boxCode: await _boxCodeOf(response),
        });
      }
      return buffer.length;
    };

    /** One `POST /api/agent-bundles/blobs` carrying a group of already-read blobs. */
    const postBatch = async (items) => {
      const payload = items.map(({ hex, buffer }) => ({ hash: hex, data: buffer.toString('base64') }));
      let response;
      try {
        response = await fetchImpl(_joinUrl(baseUrl, '/api/agent-bundles/blobs'), jsonInit({ blobs: payload }));
      } catch (error) {
        throw Object.assign(new Error(_safeDetail(error)), { code: _networkCode(error) });
      }
      const status = Number(response && response.status) || 0;
      if (status < 200 || status >= 300) {
        throw Object.assign(new Error(`blob batch answered ${status}`), {
          code: `agent_bundle_push_http_${status}`,
          boxCode: await _boxCodeOf(response),
        });
      }
      return items.reduce((total, { buffer }) => total + buffer.length, 0);
    };

    /**
     * Read EVERY blob first (an unreadable one is a local build failure), then pack the
     * buffers IN ORDER into groups whose raw total is at most BATCH_MAX_RAW_BYTES and send them one
     * at a time. A single blob over the cap goes alone through the per-blob PUT. Request count is
     * the scarce resource (see the header note), so batches are strictly sequential — never two in
     * flight — and this returns the raw bytes sent (uploadedBytes' meaning).
     *
     * The reads are the `read` phase and the sends are the `upload` phase; one group — a batch
     * POST or an oversize PUT — is one batch, counted as planned before the sends and as done after
     * each 2xx.
     */
    const uploadBlobs = async (hexes) => {
      const pending = await progress.measure('read', 'readMs', async () => {
        const read = [];
        for (const hex of hexes) {
          const source = blobsByHash.get(hex);
          let buffer;
          try {
            buffer = await fsp.readFile(source);
          } catch (error) {
            // A blob the builder named but we cannot read: the push cannot be completed, and
            // says the session is unaffected.
            throw Object.assign(new Error(`blob unreadable: ${_safeDetail(error)}`), { code: CODE_BUILD_FAILED });
          }
          read.push({ hex, buffer });
        }
        return read;
      });

      const groups = [];
      let current = [];
      let currentBytes = 0;
      for (const item of pending) {
        if (item.buffer.length > BATCH_MAX_RAW_BYTES) {
          if (current.length) {
            groups.push({ items: current });
            current = [];
            currentBytes = 0;
          }
          groups.push({ oversize: item });
          continue;
        }
        if (currentBytes + item.buffer.length > BATCH_MAX_RAW_BYTES) {
          groups.push({ items: current });
          current = [];
          currentBytes = 0;
        }
        current.push(item);
        currentBytes += item.buffer.length;
      }
      if (current.length) groups.push({ items: current });
      progress.plan(groups.length);

      let bytes = 0;
      await progress.measure('upload', 'uploadMs', async () => {
        for (const group of groups) {
          bytes += group.oversize
            ? await putOneBlob(group.oversize.hex, group.oversize.buffer)
            : await postBatch(group.items);
          progress.planned();
        }
      });
      return bytes;
    };

    const putManifest = () => progress.measure('manifest', 'manifestMs', async () => {
      let response;
      try {
        response = await fetchImpl(manifestUrl, {
          // Only the manifest's own three fields cross — never blobsByHash, items, heldBack
          // or warnings.
          method: 'PUT',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ schema: 1, treeHash, entries }),
          signal,
        });
      } catch (error) {
        throw Object.assign(new Error(_safeDetail(error)), { code: _networkCode(error) });
      }
      const status = Number(response && response.status) || 0;
      // The manifest PUT reports its status rather than throwing (the 409 retry lives at the
      // call site), so carry the box's reason alongside it for that call site to keep.
      const boxCode = (status < 200 || status >= 300) ? await _boxCodeOf(response) : '';
      return { status, boxCode };
    });

    const hashes = _uniqueHashes(entries);
    let uploadedBlobs = 0;
    let uploadedBytes = 0;

    // The O(1) question FIRST. A box that already holds this tree costs ONE small read
    // instead of the 822-hash round trip — and the tree is recorded exactly as a successful manifest
    // PUT records it, so this process's own `_pushedTrees` stays the truth it was.
    if (await haveTreeCheck()) {
      const delivered = _pushedTrees.get(instanceId) || new Set();
      delivered.add(treeHash);
      _pushedTrees.set(instanceId, delivered);
      progress.phase = 'done';
      return _success(treeHash, 0, 0, bundle, opts);
    }

    const missing = await missingCheck();
    if (missing.length) {
      uploadedBytes += await uploadBlobs(missing);
      uploadedBlobs = missing.length;
    }

    const delivered = _pushedTrees.get(instanceId);
    const alreadyDelivered = !!(delivered && delivered.has(treeHash));
    if (alreadyDelivered && !missing.length) {
      progress.phase = 'done';
      return _success(treeHash, 0, 0, bundle, opts);
    }

    let manifest = await putManifest();
    if (manifest.status === 409) {
      // The one retry: the box named blobs it wants after all (a GC, or a first push that raced
      // another hub). Re-upload exactly what it asks for and PUT the manifest once more; a second
      // 409 is reported, not looped on. The retry re-enters missing → read → upload → manifest.
      const lateMissing = await missingCheck();
      if (lateMissing.length) {
        uploadedBytes += await uploadBlobs(lateMissing);
        uploadedBlobs += lateMissing.length;
      }
      manifest = await putManifest();
    }
    if (manifest.status < 200 || manifest.status >= 300) {
      return _httpFail(manifest.status, `manifest answered ${manifest.status}`, manifest.boxCode);
    }

    const entry = _pushedTrees.get(instanceId) || new Set();
    entry.add(treeHash);
    _pushedTrees.set(instanceId, entry);
    progress.phase = 'done';
    return _success(treeHash, uploadedBlobs, uploadedBytes, bundle, opts);
  } catch (error) {
    const code = _string(error && error.code, 80) || CODE_NETWORK;
    // Nothing here times the push out (only the ceiling aborts, and its result wins the
    // race), but a tagged CODE_TIMEOUT still reports as one.
    if (code === CODE_TIMEOUT) return _fail(CODE_TIMEOUT, `push timed out in ${progress.phase}`);
    // Any other tagged code is already one of this module's closed set; anything untagged is a
    // transport/unexpected fault and reads as a network failure. The box's reason, when a
    // non-2xx site attached one, rides out unchanged — `code` keeps its `agent_bundle_push_http_<n>`
    // value, so nothing that branches on it changes. A pinned dial's OWN refusal is in
    // that set too — the operator must read `machine_tls_pin_missing` on the row, never a bare
    // network fault for a refusal that opened no socket.
    return _fail(
      code.startsWith('agent_bundle_push_http_') || code === CODE_BUILD_FAILED || PEER_DIAL_CODES.has(code)
        ? code
        : CODE_NETWORK,
      error,
      error && error.boxCode,
    );
  }
}

function _success(treeHash, uploadedBlobs, uploadedBytes, bundle, opts) {
  return {
    ok: true,
    treeHash,
    uploadedBlobs: Number(uploadedBlobs) || 0,
    uploadedBytes: Number(uploadedBytes) || 0,
    sentCount: Array.isArray(bundle.items) ? bundle.items.length : 0,
    heldBack: Array.isArray(bundle.heldBack) ? bundle.heldBack : [],
    // The plugin names this push carried — the machine row's Review checklist reads them
    // (machine-registry.js `_pluginsFromResult`). Names only; the item hashes stay inside the bundle.
    plugins: (Array.isArray(bundle.items) ? bundle.items : [])
      .filter((item) => item && item.kind === 'plugin' && item.name).map((item) => String(item.name)),
    at: typeof opts.now === 'function' ? Number(opts.now()) || 0 : Date.now(),
  };
}

module.exports = {
  pushBundleToBox,
  // The per-process capability read (`GET /api/agent-bundles/capabilities`) that decides
  // whether this push may carry `projects/`. Exported for the push test's 404/200/network matrix.
  boxBundleCapabilities,
  LEGACY_BOX_PREFIXES,
  // How long a cached capability answer is
  // believed — exported so the TTL-expiry test drives the same constant the cache does.
  CAPABILITY_TTL_MS,
  DEFAULT_BUDGET_MS,
  BACKGROUND_CEILING_MS,
  BATCH_MAX_RAW_BYTES,
  CODE_BUILD_FAILED,
  CODE_TIMEOUT,
  CODE_NETWORK,
  CODE_NO_CREDENTIAL,
  _resetPushCacheForTests,
};
