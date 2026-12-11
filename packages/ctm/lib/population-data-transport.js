'use strict';

// The FIXED-SHAPE transport for native population data.
//
// WHAT THIS MODULE IS NOT. It owns NO policy: the caller names a DOMAIN and a target ROW (never a
// URL), and this module only guarantees the request/response bounds below. There is no generic relay,
// no caller-supplied path, no query passthrough, no retry of an ambiguous POST to another candidate
// URL, and no error text that echoes a URL, a token or a stack.
//
// THE FIVE BOUNDS:
//   1. FIXED ROUTES. `/api/sync/{brain,conversation}/v2/{vector,apply}` and nothing else. A caller
//      cannot extend the route, add a query string or point the request at a chosen URL.
//   2. A PINNED, VERIFIED ROW URL. The row's URL is reduced to `origin + fixed path`: userinfo, query,
//      fragment and any non-root path are refused outright. A GET may try the row's candidate URLs in
//      order, but the FIRST one that answers owns the whole exchange (`pinnedUrl` in the result) — a
//      POST is never retried against a second candidate.
//   3. IDENTITY, NOT BEARER LUCK. Every request carries this box's own CTM id, the peer's existing
//      per-target credential (`peerHeadersFor`), the storage brand, and the ORIGINAL assignment digest
//      plus its scope header. A reply whose brand is not ours, or whose HTTP status is a redirect, is
//      refused — a redirect is never followed.
//   4. BOUNDED RESPONSE. 8 MiB streamed, counted as bytes while it arrives; the response is aborted the
//      moment the cap is crossed, so a runaway payload is never fully buffered.
//   5. ONE DEADLINE FOR THE WHOLE EXCHANGE — queue wait, fetch and body read. It starts BEFORE the bulk
//      budget is asked for, so waiting for a slot can never buy extra wall time.
//   6. THE CALLER'S PERMISSION, RE-TAKEN AT THE LAST MOMENT. An injected `beforeDispatch`
//      callback is consulted INSIDE the send, i.e. AFTER the bulk budget admitted the exchange and
//      BEFORE anything is counted or dialled, for a GET control/vector read exactly as for an apply
//      POST — a page can wait in that queue indefinitely, and a permission read at the call site
//      expires while it waits. The gate receives request IDENTITY only (`{peerId, scope, domain,
//      method}`) and answers the closed `{ok:true}` | `{ok:false, code}` shape: this module owns no
//      policy, guesses no scope and reads no body for it. A gate that throws, is malformed, or refuses
//      yields a NAMED refusal with zero fetch and zero counters. Omitting the option is the compatible
//      no-op (no gate, no behaviour change).
//
// OUTGOING APPLY PAGES hold the shared bulk budget (lib/population-bulk-budget.js) around the ACTUAL
// fetch+body of the declared, exact encoded byte length; GET control/vector reads never do. An
// oversized single page is admitted ALONE by that scheduler — this module never claims a 1 MiB hard
// cap and never truncates.

const {
  STORAGE_BRAND_HEADER,
  resolveStorageBrand,
  readStorageBrandHeader,
  storageBrandHeaders,
  replyStorageBrandMismatch,
} = require('@memda/shared/storage-brand');
const { HEADER_SCOPE, HEADER_ASSIGNMENT, HEADER_REVISION, SCOPES } = require('./population-data-policy');
const { routesFor, isValidCtmId } = require('./population-data-native');
// The process counter. This transport is a REAL HTTP boundary, so it notes the bytes it actually
// SUBMITS at the fetch call and the bytes it actually READS off the wire — both measured from values
// it already holds, never by serializing a payload a second time. `noteProcessTraffic` never throws,
// so a diagnostic can never turn a dial into a transport failure.
const { noteProcessTraffic } = require('./peer-traffic-accounting');
// A population row URL is an SSH-forward row (`http://<name>.localhost:<port>`) that LISTENS on
// this host's 127.0.0.1 but does not RESOLVE on macOS (measured ENOTFOUND) — the same rewrite the three
// choke points already apply. A pure leaf (no IO, no DNS), so this adds no cycle.
const { loopbackDialUrl } = require('./loopback-dial');
// The ONE dial ordering for a pool-bearer row (this transport carries the bearer).
const { bearerDialCandidates } = require('./member-dial-candidates');

const DEFAULT_DEADLINE_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MEMORY_HOME_HEADER = 'X-CTM-Memory-Sync-Home';
// The ONLY failures that may move a GET to the row's next candidate URL: nothing answered at all.
const RETRYABLE_DIAL_CODES = new Set(['population_transport_failed', 'population_transport_unavailable']);
// The refusal for a dispatch gate that could not be READ (it threw, or did not answer the closed
// `{ok:true}|{ok:false,code}` shape). A gate is never interpreted as permission.
const DISPATCH_REFUSAL_CODE = 'population_dispatch_refused';
// A refusal CODE is a closed protocol token, never caller prose (mirrors the peer-error rule below).
const REFUSAL_CODE_RE = /^[a-z][a-z0-9_]{0,63}$/;

// WHY the exchange gave up, as a
// token off a CLOSED list. Without it the status carries a code (`population_transport_failed`) that
// names the layer but not the reason — "refused" and "DNS" are the same string to a reader, and they
// are different problems.
//
// The list is the whole vocabulary: `dns`, `refused`, `timeout`, `reset`, `tls` (from the error's own
// `code`), `http_4xx` / `http_5xx` (from the reply's status class), `body` (the reply arrived but could
// not be read) and `unknown`. NOTHING else is ever attached beside it: no message, no host, no
// address, no URL and no path — a cause is derived, never echoed.
const CAUSES = Object.freeze(['dns', 'refused', 'timeout', 'reset', 'tls', 'http_4xx', 'http_5xx', 'body', 'unknown']);

/** The errno-shaped codes that name each cause. Matched on the error's `code`, never on its message. */
const CAUSE_BY_CODE = Object.freeze({
  ENOTFOUND: 'dns', EAI_AGAIN: 'dns', EAI_FAIL: 'dns', EAI_NODATA: 'dns',
  ECONNREFUSED: 'refused',
  ETIMEDOUT: 'timeout', ESOCKETTIMEDOUT: 'timeout', ERR_SOCKET_CONNECTION_TIMEOUT: 'timeout',
  ECONNRESET: 'reset', EPIPE: 'reset', ECONNABORTED: 'reset',
  EPROTO: 'tls', ERR_TLS_CERT_ALTNAME_INVALID: 'tls', CERT_HAS_EXPIRED: 'tls',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'tls', SELF_SIGNED_CERT_IN_CHAIN: 'tls',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'tls', UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'tls',
});
// A TLS failure is not only errno-shaped: node reports certificate and handshake faults under a FAMILY
// of prefixed codes, so the prefix is the second, equally closed rule.
const TLS_CODE_PREFIXES = Object.freeze(['ERR_TLS_', 'ERR_SSL_', 'CERT_', 'UNABLE_TO_']);

/**
 * The cause of a THROWN dial/read failure, from the error's own `code` — or `'unknown'` when the code
 * (or the error itself) is not one of the closed shapes above. `fallback` is what a caller reports when
 * the failure is not errno-shaped at all but the caller KNOWS the layer (a body read that simply came
 * apart is `'body'`).
 */
function causeOfError(err, fallback = 'unknown') {
  // Node's fetch wraps the errno: TypeError('fetch failed') carries it on `err.cause.code`.
  const raw = err && (typeof err.code === 'string' && err.code ? err.code : (err.cause && err.cause.code));
  const code = typeof raw === 'string' ? raw : '';
  if (code) {
    if (Object.prototype.hasOwnProperty.call(CAUSE_BY_CODE, code)) return CAUSE_BY_CODE[code];
    if (TLS_CODE_PREFIXES.some((prefix) => code.startsWith(prefix))) return 'tls';
    return 'unknown';
  }
  if (err && String(err.name) === 'AbortError') return 'timeout';
  return fallback;
}

/** The cause of a peer REPLY that was read but refused: the HTTP status CLASS, and nothing finer. */
function causeOfStatus(status) {
  if (!Number.isFinite(status)) return 'unknown';
  if (status >= 500 && status < 600) return 'http_5xx';
  if (status >= 400 && status < 500) return 'http_4xx';
  return 'unknown';
}

// The counter domain of one native exchange, from the native domain name — the ONLY two the counter
// knows for this transport. A bodyless exchange (a GET vector read) submits nothing, so it is one
// explicit `control` frame with 0 application bytes rather than a fabricated replica size; an unknown
// domain resolves to '' and is refused by the counter rather than minting a new bucket.
const REPLICA_TRAFFIC_DOMAINS = Object.freeze({
  brain: 'brain-replica',
  conversation: 'conversation-replica',
});

function trafficDomainOf(domain, encoded) {
  if (encoded == null) return 'control';
  return Object.prototype.hasOwnProperty.call(REPLICA_TRAFFIC_DOMAINS, domain)
    ? REPLICA_TRAFFIC_DOMAINS[domain]
    : '';
}

/** A refusal that NEVER carries a URL, a credential or a stack — only a closed code (+ optional peer). */
function refusal(code, extra = {}) {
  return { ok: false, code: String(code), ...extra };
}

/**
 * The caller's permission, consumed at the last moment inside the send. Returns a named refusal, or
 * `null` when the exchange may proceed.
 *
 * The facts are the request IDENTITY — `{peerId, scope, domain, method}` — and nothing else: no URL,
 * no path and no body ever crosses this seam, because the gate is a predicate over identity, not a
 * second router. `{ok:true}` admits; `{ok:false, code}` refuses with that code; anything else
 * (a throw, a non-object, a missing/codeless verdict) is REFUSED with this module's own named code —
 * a gate that cannot be read is never read as "yes".
 */
function dispatchRefusal(beforeDispatch, facts) {
  if (typeof beforeDispatch !== 'function') return null; // no gate injected: the compatible no-op
  let verdict = null;
  try { verdict = beforeDispatch(facts); } catch { return refusal(DISPATCH_REFUSAL_CODE); }
  if (verdict && typeof verdict === 'object' && verdict.ok === true) return null;
  const code = verdict && typeof verdict.code === 'string' && REFUSAL_CODE_RE.test(verdict.code)
    ? verdict.code
    : DISPATCH_REFUSAL_CODE;
  return refusal(code);
}

/**
 * A row URL reduced to `origin + fixed path`. An ORIGIN only: userinfo, query, fragment and any
 * non-root path are refused, because silently re-rooting a row's path would turn this into a
 * "POST anywhere the row names" primitive.
 */
function resolveRowUrl(row, instanceId, pathname) {
  if (!row || row.instanceId !== instanceId || row.enabled !== true) return null;
  const raw = String(row.url || '');
  if (!raw) return null;
  let parsed = null;
  try { parsed = new URL(raw); } catch { return null; } // expected: an unparseable row URL is not dialable
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  return `${parsed.origin}${pathname}`;
}

/**
 * The candidate URLs of one row — the ONE order `bearerDialCandidates` gives
 * (this transport carries the pool bearer). The module's OLD inverted order (`row.url` first) is
 * dropped: the canonical order already puts the registered `url` in its (b) slot, so a stale extra
 * `urls[]` entry never hides it, and a pinned LAN address now leads.
 */
function rowUrls(row) {
  if (!row || typeof row !== 'object') return [];
  return bearerDialCandidates(row).map((candidate) => candidate.url);
}

/**
 * Read a response body as JSON with a hard byte cap, streaming — never `res.text()` on trust.
 *
 * `bytes` is ALWAYS reported and is the number of body bytes this call ACTUALLY consumed, including on
 * every failure path, because the caller counts what the wire really delivered: a declared-oversize
 * refusal consumed nothing (0), an over-cap read counts the chunk that crossed the cap, and a
 * mid-stream failure counts what had already arrived. `0` therefore means "no body byte this call can
 * account for", never a guess at the size.
 */
async function readBoundedJson(res, limit) {
  if (!res || typeof res !== 'object') return { ok: false, code: 'population_response_invalid', bytes: 0, cause: 'body' };
  const declared = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
  // A declared oversize is refused WITHOUT reading the body: zero body bytes were consumed.
  if (Number.isFinite(declared) && declared > limit) return { ok: false, code: 'population_response_too_large', bytes: 0, cause: 'body' };
  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    // A non-streaming response object (a test fake): fall back to text() under the same cap.
    if (typeof res.text !== 'function') return { ok: false, code: 'population_response_invalid', bytes: 0, cause: 'body' };
    let text;
    try { text = await res.text(); } catch (err) { return { ok: false, code: 'population_transport_failed', bytes: 0, cause: causeOfError(err, 'body') }; }
    if (typeof text !== 'string') return { ok: false, code: 'population_response_invalid', bytes: 0, cause: 'body' };
    const textBytes = Buffer.byteLength(text, 'utf8');
    if (textBytes > limit) return { ok: false, code: 'population_response_too_large', bytes: textBytes, cause: 'body' };
    return parseJson(text, textBytes);
  }
  const reader = body.getReader();
  const chunks = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value ? value.byteLength : 0;
      if (received > limit) {
        try { await reader.cancel(); } catch { /* expected: a cancelled reader has nothing left to cancel */ }
        // The chunk that crossed the cap is COUNTED: those bytes really arrived before the abort.
        return { ok: false, code: 'population_response_too_large', bytes: received, cause: 'body' };
      }
      if (value) chunks.push(Buffer.from(value));
    }
  } catch (err) {
    // A mid-stream failure still reports the bytes that HAD arrived — and its cause: a socket that was
    // RESET mid-body is `reset`, an unreadable body is `body`.
    return { ok: false, code: 'population_transport_failed', bytes: received, cause: causeOfError(err, 'body') };
  }
  return parseJson(Buffer.concat(chunks).toString('utf8'), received);
}

/**
 * Parse a consumed body. `bytes` is the ACTUAL byte count that was read off the wire, not a re-measure,
 * and it survives a parse failure: the text WAS delivered, so a caller counting read bytes must still
 * count it. The failure never echoes the body.
 */
function parseJson(text, bytes) {
  try {
    const json = JSON.parse(text);
    return { ok: true, json: json && typeof json === 'object' ? json : null, bytes };
  } catch {
    return { ok: false, code: 'population_response_invalid', bytes, cause: 'body' };
  }
}

/**
 * The transport. `fetchImpl`, `peerHeadersFor`, `selfInstanceId`, `storageBrand`, `runBulk` and the
 * optional `beforeDispatch` permission gate are injected (production passes the hosted worker's own
 * context), so this module resolves no facade and owns no policy.
 */
function createTransport(options = {}) {
  // The fallback is the row-pinned fetch — this transport dials member rows whose
  // LAN https url is self-signed (plain global.fetch ⇒ DEPTH_ZERO_SELF_SIGNED_CERT). Injection wins.
  const fetchImpl = options.fetchImpl || require('./peer-row-fetch').peerRowFetch;
  const peerHeadersFor = typeof options.peerHeadersFor === 'function' ? options.peerHeadersFor : null;
  const selfInstanceId = typeof options.selfInstanceId === 'string' ? options.selfInstanceId : '';
  const storageBrand = resolveStorageBrand(options.storageBrand);
  // Production resolves the ONE shared bulk scheduler singleton unless a caller injects its
  // own — a null default would mean NO budget on the very path that batch-sends owner data.
  const runBulk = typeof options.runBulk === 'function'
    ? options.runBulk
    : (() => {
      try { return require('./population-bulk-budget').runBulk; } catch { return null; }
    })();
  // The caller's last-moment permission (bound 6). Optional: an explicit omission is the compatible
  // no-op, so a caller that predates the gate keeps its exact behaviour.
  const beforeDispatch = typeof options.beforeDispatch === 'function' ? options.beforeDispatch : null;
  const deadlineMs = Number.isFinite(options.deadlineMs) && options.deadlineMs > 0 ? options.deadlineMs : DEFAULT_DEADLINE_MS;
  const maxResponseBytes = Number.isFinite(options.maxResponseBytes) && options.maxResponseBytes > 0
    ? options.maxResponseBytes
    : DEFAULT_MAX_RESPONSE_BYTES;
  const counters = { encodedAppBytes: 0, frames: 0, failedSends: 0, oversizedPages: 0, deadlineMs };

  /**
   * One dial. `url` is already a pinned `origin + fixed route`. Returns `{ ok, status, json }` or a
   * named refusal.
   */
  async function dial({ url, method, body, headers, peerId, domain, scope, bytes, signal, kind }) {
    if (typeof fetchImpl !== 'function') return refusal('population_transport_unavailable');
    const encoded = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const exactBytes = encoded == null ? 0 : Buffer.byteLength(encoded, 'utf8');
    // The counter identity of THIS exchange, from the already-known domain and the ALREADY-SERIALIZED
    // body: no parse, no second serialization, no payload retained.
    const trafficDomain = trafficDomainOf(domain, encoded);
    const trafficKind = kind || 'data';
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), deadlineMs) : null;
    if (timer && typeof timer.unref === 'function') timer.unref();
    const onOuterAbort = () => { if (controller) controller.abort(); };
    if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onOuterAbort);
    try {
      const send = async () => {
        // (6) An ALREADY-aborted exchange is never dialled. The deadline timer and the
        // caller's own signal both abort the controller, and a page can sit in the bulk queue long
        // enough for either to fire — so the state is re-read HERE, before anything is counted or
        // fetched, and reported with the same refusal an abort during the fetch produces.
        if ((controller && controller.signal.aborted) || (signal && signal.aborted === true)) {
          return refusal('population_deadline_exceeded', { bytes: exactBytes });
        }
        // (6) The caller's permission, re-taken at the LAST moment: after the bulk
        // admission below and before the counter and the fetch, so a refused page costs nothing and
        // submits nothing. Identity only — no URL, no path, no body.
        const denied = dispatchRefusal(beforeDispatch, { peerId, scope, domain, method });
        if (denied) return denied;
        // The bytes ACTUALLY SUBMITTED, noted at the fetch call — i.e. AFTER the
        // bulk admission below, so a page the scheduler refused or aborted before this point counts
        // ZERO. This is the application payload only: OS delivery and TLS framing are not measured.
        noteProcessTraffic({
          peerId, domain: trafficDomain, direction: 'sent', jsonBytes: exactBytes, frames: 1, kind: trafficKind,
        });
        // Dial a <name>.localhost forward row on loopback (lib/loopback-dial.js)
        const res = await fetchImpl(loopbackDialUrl(url), {
          method,
          headers: { ...headers, ...(encoded ? { 'Content-Type': 'application/json' } : {}), Accept: 'application/json' },
          ...(encoded ? { body: encoded } : {}),
          redirect: 'error', // a redirect is refused, never followed with our credential
          signal: controller ? controller.signal : undefined,
          // Name the dialer — this transport's GET vector probe and POST apply page,
          // never `purpose=unspecified` on the [peer-request] line.
          purpose: 'population-data',
        });
        const status = Number(res && res.status) || 0;
        if (status >= 300 && status < 400) return refusal('population_redirect_refused', { status });
        const read = await readBoundedJson(res, maxResponseBytes);
        // The bytes ACTUALLY READ off the wire (the streamed count, or the raw
        // text's UTF-8 length) are noted for EVERY read outcome — an over-cap abort, a mid-stream
        // failure and an unparseable body all really delivered bytes — and never a re-serialization of
        // the parsed JSON, never the declared content-length. Noted BEFORE the failure is handled, so a
        // refused read still appears in the counter.
        noteProcessTraffic({
          peerId, domain: trafficDomain, direction: 'received', jsonBytes: read.bytes, frames: 1, kind: trafficKind,
        });
        if (!read.ok) return refusal(read.code, { status, cause: read.cause || 'body' });
        const mismatch = replyStorageBrandMismatch(storageBrand, { status, json: read.json, headers: res && res.headers });
        // A brand refusal carries WHERE the verdict came from — the reply named another brand
        // (`differs`) or named none at all (`absent`, the 2xx case the guard exists for). This is the
        // one place the fact is knowable; the reason ring and the replication log read it off `extra`.
        if (mismatch) return refusal('storage_brand_mismatch', { status, brandHeader: readStorageBrandHeader(res && res.headers) ? 'differs' : 'absent' });
        // The peer's OWN refusal code (when it named one) is carried through; the status alone is the
        // fallback. A non-2xx is NEVER read as data.
        if (status < 200 || status >= 300) {
          const named = read.json && typeof read.json.error === 'string' && /^[a-z_]+$/.test(read.json.error) ? read.json.error : '';
          const code = named || `population_peer_http_${status}`;
          // A peer that ANSWERED and refused names its status CLASS as the cause — and this
          // object keeps EXACTLY today's shape, because `causeOfStatus` is exported for the producer to
          // read the class off the status it was handed. Why not add the key here: this refusal's shape is
          // asserted byte-for-byte by two other tests' pins (tests/population-brand-reply-classification.test.js
          // — "their verdicts stay byte-identical to base"), and the class is a function of `status`, which
          // this object already carries, so a second additive key here would be redundant state.
          const extra = { status };
          // Carry the revision-fencing answer FORWARD as a usable fact, and only
          // from the two closed fields — never a URL, a body or an echoed actor. `movedTo` says where
          // the population went; `newerRevision` says the receiver is ahead of us.
          if (code === 'population_moved') {
            extra.movedTo = {
              primaryInstanceId: read.json && typeof read.json.primaryInstanceId === 'string' ? read.json.primaryInstanceId : '',
              assignmentRevision: read.json && Number.isSafeInteger(read.json.assignmentRevision) ? read.json.assignmentRevision : null,
            };
          } else if (code === 'population_assignment_newer') {
            extra.newerRevision = read.json && Number.isSafeInteger(read.json.assignmentRevision) ? read.json.assignmentRevision : null;
          }
          return refusal(code, extra);
        }
        return { ok: true, status, json: read.json };
      };
      // (4)+(5): an OUTGOING apply page holds the shared bulk budget around the ACTUAL fetch+body; a
      // GET control/vector read never does.
      if (method === 'POST' && runBulk) {
        return await runBulk({ peerId, domain, bytes: Number.isSafeInteger(bytes) ? bytes : exactBytes, signal: controller ? controller.signal : null }, send);
      }
      return await send();
    } catch (err) {
      // A budget refusal is a scheduling fact, not a transport fault; nothing was dialled for it.
      if (err && typeof err.code === 'string' && err.code.startsWith('bulk_')) {
        return refusal(String(err.code));
      }
      if (err && err.name === 'AbortError') return refusal('population_deadline_exceeded', { bytes: exactBytes, cause: 'timeout' });
      // The dial itself threw — the ONE place the errno names why (a refused TCP connect,
      // a DNS failure, a reset). The code is mapped to the closed cause and the error object is DROPPED.
      return refusal('population_transport_failed', { bytes: exactBytes, cause: causeOfError(err, 'unknown') });
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onOuterAbort);
    }
  }

  /**
   * The request headers. `scope` is the POLICY's closed protocol scope — `own-origin` or `replica` —
   * and is REQUIRED: the domain is inferred from the ROUTE by the receiver, so sending the domain here
   * (or guessing a scope) would make every configured request refuse as `population_scope_invalid`.
   */
  function baseHeaders({ peerId, scope, assignmentDigest, assignmentRevision, memoryHomeId }) {
    const peer = peerHeadersFor ? (peerHeadersFor(peerId) || {}) : {};
    return {
      ...peer,
      ...storageBrandHeaders(storageBrand),
      'X-CTM-Instance-Id': selfInstanceId,
      [HEADER_SCOPE]: scope,
      ...(typeof assignmentDigest === 'string' && assignmentDigest ? { [HEADER_ASSIGNMENT]: assignmentDigest } : {}),
      // The assignment revision we believe is pinned. A positive safe integer is
      // sent as its canonical decimal; anything else sends NO header at all (a legacy sender), because
      // a malformed value must never be invented here — the receiver refuses it.
      ...(Number.isSafeInteger(assignmentRevision) && assignmentRevision >= 1
        ? { [HEADER_REVISION]: String(assignmentRevision) }
        : {}),
      ...(memoryHomeId ? { [MEMORY_HOME_HEADER]: memoryHomeId } : {}),
    };
  }

  /** A scope is EXACTLY one of the policy's closed values — never a default, never a coercion. */
  function scopeRefusal(scope) {
    if (scope === undefined || scope === null) return refusal('population_scope_required');
    if (typeof scope !== 'string' || !SCOPES.includes(scope)) return refusal('population_scope_invalid');
    return null;
  }

  /**
   * GET one vector. `query` is a closed `{ originInstanceId?, scope?, includeMembership? }` shape —
   * never a caller string. The first candidate URL that ANSWERS owns the exchange; a transport failure
   * tries the next candidate.
   */
  async function getVector({ row, domain, scope, query, assignmentDigest, assignmentRevision, signal } = {}) {
    const routes = routesFor(domain);
    if (!routes) return refusal('population_domain_invalid');
    const badScope = scopeRefusal(scope);
    if (badScope) return badScope;
    if (!isValidCtmId(row && row.instanceId)) return refusal('population_target_invalid');
    const search = buildQuery(query);
    if (search === null) return refusal('population_selector_invalid');
    const candidates = [];
    for (const raw of rowUrls(row)) {
      const url = resolveRowUrl({ ...row, url: raw }, row.instanceId, routes.vector);
      if (url) candidates.push(`${url}${search}`);
    }
    if (!candidates.length) return refusal('population_target_invalid');
    let last = refusal('population_transport_failed');
    for (const url of candidates) {
      const res = await dial({
        // The scope is carried through exactly as validated above: the gate decides on identity, and a
        // GET control/vector read is gated exactly like an apply POST.
        url, method: 'GET', headers: baseHeaders({ peerId: row.instanceId, scope, assignmentDigest, assignmentRevision }), peerId: row.instanceId, domain, scope, signal,
      });
      if (!res.ok) {
        last = res;
        // ONLY "no usable answer at all" moves to the next candidate URL. A peer that ANSWERED — a
        // redirect, a brand refusal, its own typed 4xx/5xx — has been selected and OWNS the exchange;
        // re-dialling another row URL for the same request would turn this into a relay.
        if (!RETRYABLE_DIAL_CODES.has(res.code)) break;
        continue;
      }
      counters.frames += 1;
      return { ...res, pinnedUrl: url };
    }
    counters.failedSends += 1;
    return last;
  }

  /**
   * POST one apply page. Exactly ONE candidate URL; an ambiguous failure is NEVER retried against a
   * second candidate (a retried POST could double-apply a page the peer already committed).
   */
  async function postApply({ row, domain, scope, body, assignmentDigest, assignmentRevision, memoryHomeId, signal } = {}) {
    const routes = routesFor(domain);
    if (!routes) return refusal('population_domain_invalid');
    const badScope = scopeRefusal(scope);
    if (badScope) return badScope;
    if (!isValidCtmId(row && row.instanceId)) return refusal('population_target_invalid');
    if (!body || typeof body !== 'object') return refusal('population_body_invalid');
    const encoded = JSON.stringify(body);
    const bytes = Buffer.byteLength(encoded, 'utf8');
    // The counter's kind, read off the ALREADY-PREPARED body object (never a JSON.parse): a replica
    // page is a `full`, an own-origin page a `delta`, and an EMPTY page is the closing `checkpoint`.
    const kind = Array.isArray(body.entries) && body.entries.length === 0
      ? 'checkpoint'
      : (scope === 'replica' ? 'full' : 'delta');
    const url = pinnedUrlOf(row, routes.apply);
    if (!url) return refusal('population_target_invalid');
    const res = await dial({
      url,
      method: 'POST',
      body: encoded,
      bytes,
      kind,
      peerId: row.instanceId,
      domain,
      // The EXACT policy scope this request was validated against — carried through, never re-derived
      // from the body, so the dispatch gate sees the same identity the route is dialled with.
      scope,
      signal,
      headers: baseHeaders({ peerId: row.instanceId, scope, assignmentDigest, assignmentRevision, memoryHomeId }),
    });
    if (!res.ok) { counters.failedSends += 1; return res; }
    counters.frames += 1;
    counters.encodedAppBytes += bytes;
    if (bytes > 1024 * 1024) counters.oversizedPages += 1;
    return { ...res, pinnedUrl: url, bytes };
  }

  return {
    getVector,
    postApply,
    snapshot() {
      return {
        ...counters,
        brand: readStorageBrandHeader(storageBrandHeaders(storageBrand)) || storageBrand,
        brandHeader: STORAGE_BRAND_HEADER,
      };
    },
  };
}

function pinnedUrlOf(row, pathname) {
  const list = rowUrls(row);
  if (!list.length) return null;
  return resolveRowUrl({ ...row, url: list[0] }, row.instanceId, pathname);
}

/** The closed query vocabulary: an own-origin selector or a scoped read. Anything else is refused. */
function buildQuery(query) {
  if (query === undefined || query === null) return '';
  if (!query || typeof query !== 'object' || Array.isArray(query)) return null;
  const keys = Object.keys(query);
  if (keys.some((key) => !['originInstanceId', 'scope', 'includeMembership'].includes(key))) return null;
  const params = new URLSearchParams();
  if (query.scope !== undefined) {
    if (query.scope !== 'local-origin') return null;
    params.set('scope', 'local-origin');
  }
  if (query.originInstanceId !== undefined) {
    if (typeof query.originInstanceId !== 'string' || !query.originInstanceId) return null;
    params.set('originInstanceId', query.originInstanceId);
  }
  if (query.includeMembership !== undefined) {
    if (query.includeMembership !== true) return null;
    params.set('includeMembership', '1');
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

module.exports = {
  createTransport,
  resolveRowUrl,
  rowUrls,
  buildQuery,
  readBoundedJson,
  DEFAULT_DEADLINE_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  MEMORY_HOME_HEADER,
  // The closed cause vocabulary and its two derivations, exported so the producer and a
  // test can read the SAME list the transport names causes from.
  CAUSES,
  causeOfError,
  causeOfStatus,
};
