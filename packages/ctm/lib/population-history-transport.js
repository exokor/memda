'use strict';

// The FIXED-SHAPE transport for the linear CTM history
// protocol.
//
// WHAT THIS MODULE IS NOT. It owns NO policy: the caller names a cached target ROW and one of the
// protocol's CLOSED ops (`cursor` | `upload` | `replica` | `transcriptWants` | `transcriptChunk` —
// the two chunk ops were added), never a path, a URL, a query string or an actor. No generic
// relay, no caller path, no query passthrough, no retry of an ambiguous POST.
//
// THE TWO ROUTES, FIXED. `POST /api/population/history` and `GET /api/sync/manifest` (<=64 KiB).
//
// The identity probe dials
// the SYNC-SCOPED ALIAS of the instance-manifest handler, not `/api/instance/manifest`. The pool peer
// bearer carries `{'sync','peer-control'}` (lib/auth-context.js), and `/api/instance/manifest` is a
// plain `read` row with no `peerControl` flag — deliberately, and pinned by
// tests/peer-control-auth.test.js as a row the peer bearer must be REFUSED. Dialling it made the pin
// answer 403 `insufficient_scope` on `phase: 'pin'`. The alias resolves to the SAME handler
// (lib/api/services.js) under the `sync` scope the peer bearer does present, so the probe reaches the
// one identity document it must, without widening any auth row.
//
// ONE EXCHANGE, ONE PIN, ONE DEADLINE. `openExchange({row, scope, guard, signal})` pins the
// identity ONCE for one target for one tick: at most MAX_IDENTITY_PROBES manifest probes, and only
// while NO candidate answered at all; the FIRST candidate whose manifest names the row's own instance
// id becomes `pinnedOrigin` and OWNS the whole exchange. The caller then sends the cursor control
// exchange and every data page of that tick through the SAME exchange object, and the 15 s whole
// deadline (queue wait + fetch + body read) runs from BEFORE the pin until `close()` — it is never
// restarted per page, and the pinned origin is never re-chosen because a row's `urls` changed mid-tick.
//
// BOTH ENDS BOUNDED. The response is read STREAMED under an 8 MiB cap (reusing
// lib/population-data-transport.js's reader, wrapped so the ACTUAL bytes read are counted); the request
// body is prepared ONCE by the caller and refused with a NAMED `population_entry_too_large` above
// 8 MiB, never truncated and never ACKed.
//
// BULK. `upload` / `replica` / `transcriptChunk` pages hold the shared bulk budget
// (lib/population-bulk-budget.js, domain `history`) around the ACTUAL fetch+body, measured as the
// PREPARED JSON's byte length, at most one active per recipient; a `cursor` control exchange and the
// small `transcriptWants` request/answer never reserve bulk. The caller's `guard` runs
// BEFORE the pin and again INSIDE the lease immediately before the fetch.
// (This module is op-GENERIC — it never names a transcript itself. The two chunk ops are
// still listed so an old peer's frame keeps its old budget; nothing in this build sends them.)
//
// COUNTERS carry counts and byte TOTALS only — `noteProcessTraffic` records what was SUBMITTED
// (prepared bytes) versus what the peer answered, so no payload, URL, token or stack is ever stored.

const {
  STORAGE_BRAND_HEADER,
  resolveStorageBrand,
  readStorageBrandHeader,
  storageBrandHeaders,
  replyStorageBrandMismatch,
} = require('@memda/shared/storage-brand');
const { HEADER_SCOPE, HEADER_ASSIGNMENT, HEADER_REVISION, SCOPES } = require('./population-data-policy');
const { readBoundedJson } = require('./population-data-transport');
const { isValidCtmId } = require('./population-data-native');
// `exchange.pinnedOrigin` is a machine ROW origin, i.e. an SSH-forward row
// (`http://<name>.localhost:<port>`) whose listener is on this host's 127.0.0.1 but whose name does
// not resolve here (measured ENOTFOUND). Same rewrite as the other choke points; pure leaf.
const { loopbackDialUrl } = require('./loopback-dial');
// The ONE dial ordering for a pool-bearer row (this transport carries the bearer).
const { bearerDialCandidates } = require('./member-dial-candidates');

const HISTORY_PATH = '/api/population/history';
// The sync-scoped alias of the identity handler (lib/auth-rules.js `GET /api/sync/manifest`,
// lib/api/services.js routes it to the same `apiInstanceManifest`). The pool peer bearer presents
// `sync`, not `read`, so this is the one manifest route its own credential reaches.
const MANIFEST_PATH = '/api/sync/manifest';
// The sender-pushed chunk transport rides this SAME exchange. `transcriptWants`
// is a small request/answer (manifest refs in, chunk indices out) and holds NO bulk; `transcriptChunk`
// carries transcript BYTES, so it is metered against the shared `history` bulk budget exactly like
// `upload`/`replica`.
const CLOSED_OPS = Object.freeze(['cursor', 'upload', 'replica', 'transcriptWants', 'transcriptChunk']);
const BULK_OPS = Object.freeze(['upload', 'replica', 'transcriptChunk']);

const DEFAULT_DEADLINE_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MANIFEST_MAX_BYTES = 64 * 1024;
const MAX_HTTP_BODY_BYTES = 8 * 1024 * 1024;
const TOO_LARGE_CODE = 'population_entry_too_large';
const MAX_IDENTITY_PROBES = 3;
const RETRYABLE_DIAL_CODES = new Set(['population_transport_failed', 'population_transport_unavailable']);
const TRAFFIC_DOMAIN = 'ctm-replica';

/** A refusal that NEVER carries a URL, a credential or a stack — only a closed code (+ optional peer). */
function refusal(code, extra = {}) {
  return { ok: false, code: String(code), ...extra };
}

/** A row URL reduced to an ORIGIN: userinfo, query, fragment and any non-root path are refused. */
function resolveRowOrigin(row, instanceId) {
  if (!row || row.instanceId !== instanceId || row.enabled !== true) return null;
  const raw = String(row.url || '');
  if (!raw) return null;
  let parsed = null;
  try { parsed = new URL(raw); } catch { return null; } // expected: an unparseable row URL is not dialable
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  return parsed.origin;
}

/**
 * The candidate URLs of one row — the ONE order `bearerDialCandidates` gives.
 * The old inverted (`row.url` first) copy is dropped; the registered `url` is already candidate (b)
 * of the canonical order, so a stale extra address never hides it.
 */
function rowUrls(row) {
  if (!row || typeof row !== 'object') return [];
  return bearerDialCandidates(row).map((candidate) => candidate.url);
}

/** Encode ONE request body exactly once and measure its ACTUAL UTF-8 byte length. */
function prepareBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return refusal('population_body_invalid');
  let prepared;
  try {
    prepared = JSON.stringify(body);
  } catch {
    return refusal('population_body_invalid');
  }
  if (typeof prepared !== 'string') return refusal('population_body_invalid');
  const bytes = Buffer.byteLength(prepared, 'utf8');
  if (bytes > MAX_HTTP_BODY_BYTES) return refusal(TOO_LARGE_CODE, { bytes, limit: MAX_HTTP_BODY_BYTES });
  return { ok: true, prepared, bytes };
}

/** Count the ACTUAL bytes a response delivers, without changing what the shared reader sees. */
function countingResponse(res, onBytes) {
  if (!res || typeof res !== 'object') return res;
  const out = { ...res };
  const body = res.body;
  if (body && typeof body.getReader === 'function') {
    out.body = {
      getReader() {
        const reader = body.getReader();
        return {
          read: async () => {
            const next = await reader.read();
            if (next && next.value) onBytes(Number(next.value.byteLength) || 0);
            return next;
          },
          cancel: typeof reader.cancel === 'function' ? (reason) => reader.cancel(reason) : undefined,
        };
      },
    };
  }
  if (typeof res.text === 'function') {
    out.text = async () => {
      const text = await res.text();
      onBytes(Buffer.byteLength(String(text), 'utf8'));
      return text;
    };
  }
  return out;
}

function createHistoryTransport(options = {}) {
  // The fallback is the row-pinned fetch — this transport dials member rows whose
  // LAN https url is self-signed (plain global.fetch ⇒ DEPTH_ZERO_SELF_SIGNED_CERT). Injection wins.
  const fetchImpl = options.fetchImpl || require('./peer-row-fetch').peerRowFetch;
  const peerHeadersFor = typeof options.peerHeadersFor === 'function' ? options.peerHeadersFor : null;
  const selfInstanceId = typeof options.selfInstanceId === 'string' ? options.selfInstanceId : '';
  const assignmentDigest = typeof options.assignmentDigest === 'string' ? options.assignmentDigest : '';
  // The pinned assignment's revision, threaded beside the digest everywhere the digest goes.
  const assignmentRevision = Number.isSafeInteger(options.assignmentRevision) ? options.assignmentRevision : null;
  const storageBrand = resolveStorageBrand(options.storageBrand);
  const runBulk = typeof options.runBulk === 'function'
    ? options.runBulk
    : (() => {
      try { return require('./population-bulk-budget').runBulk; } catch { return null; }
    })();
  const deadlineMs = Number.isFinite(options.deadlineMs) && options.deadlineMs > 0 ? options.deadlineMs : DEFAULT_DEADLINE_MS;
  const maxResponseBytes = Number.isFinite(options.maxResponseBytes) && options.maxResponseBytes > 0
    ? options.maxResponseBytes
    : DEFAULT_MAX_RESPONSE_BYTES;
  const counters = {
    sentPages: 0, controlPages: 0, checkpointPages: 0, oversizedPages: 0, failedSends: 0,
    manifestProbes: 0, preparedBytesSent: 0, streamBytesRead: 0, exchanges: 0, deadlineMs,
    traffic: { [TRAFFIC_DOMAIN]: { submitted: 0, acked: 0, frames: 0 } },
  };

  function baseHeaders({ peerId, scope }) {
    const peer = peerHeadersFor ? (peerHeadersFor(peerId) || {}) : {};
    return {
      ...peer,
      ...storageBrandHeaders(storageBrand),
      'X-CTM-Instance-Id': selfInstanceId,
      [HEADER_SCOPE]: scope,
      ...(assignmentDigest ? { [HEADER_ASSIGNMENT]: assignmentDigest } : {}),
      // The same revision header the native transport sends, from the SAME pinned
      // assignment — a positive safe integer as its canonical decimal, and nothing at all otherwise.
      ...(Number.isSafeInteger(assignmentRevision) && assignmentRevision >= 1
        ? { [HEADER_REVISION]: String(assignmentRevision) }
        : {}),
    };
  }

  function scopeRefusal(scope) {
    if (scope === undefined || scope === null) return refusal('population_scope_required');
    if (typeof scope !== 'string' || !SCOPES.includes(scope)) return refusal('population_scope_invalid');
    return null;
  }

  /**
   * Process traffic accounting: bytes SUBMITTED (prepared) versus the peer's own answer. Totals only —
   * never a payload, a URL or a body.
   */
  function noteProcessTraffic(entry = {}) {
    const bucket = counters.traffic[TRAFFIC_DOMAIN]
      || (counters.traffic[TRAFFIC_DOMAIN] = { submitted: 0, acked: 0, frames: 0 });
    const preparedBytes = Number(entry.preparedBytes);
    const streamBytes = Number(entry.streamBytes);
    if (entry.phase === 'acked') {
      bucket.acked += Number.isFinite(streamBytes) && streamBytes > 0 ? streamBytes : 0;
      bucket.frames += 1;
      return { domain: TRAFFIC_DOMAIN, phase: 'acked', acked: bucket.acked, frames: bucket.frames };
    }
    bucket.submitted += Number.isFinite(preparedBytes) && preparedBytes > 0 ? preparedBytes : 0;
    bucket.frames += 1;
    return { domain: TRAFFIC_DOMAIN, phase: 'submitted', submitted: bucket.submitted, frames: bucket.frames };
  }

  /**
   * ONE dial inside an exchange: the exchange's deadline/signal, never a fresh timer. `maxBodyBytes`
   * is the PER-CALL read cap — the identity manifest is a small document (`MANIFEST_MAX_BYTES`, 64 KiB)
   * while a history answer may carry a bounded page — and it is enforced by the STREAMING reader, so an
   * oversize answer is aborted mid-read instead of merely being declared in a header.
   *
   * `judgeBrand` decides whether the reply is judged by the storage-brand gate, and it is
   * TRUE by default — every sync-data exchange keeps it. It is turned OFF by exactly ONE caller, the
   * identity-manifest probe, which is an identity document rather than a sync-data exchange. The request
   * still CARRIES this node's brand header either way; only the judgement of the reply is skipped.
   */
  async function dial(exchange, { path, method, prepared, bytes, guard, maxBodyBytes, judgeBrand = true }) {
    if (typeof fetchImpl !== 'function') return refusal('population_transport_unavailable');
    try {
      // The caller's guard runs INSIDE the exchange, immediately before the fetch: an ACK or an
      // admission that moved while we queued is refused here rather than dialled.
      if (typeof guard === 'function') {
        const live = await guard();
        if (!live || live.ok !== true) return refusal((live && live.code) || 'population_guard_refused');
      }
      let streamed = 0;
      // Dial a <name>.localhost forward row on loopback (lib/loopback-dial.js)
      const res = await fetchImpl(loopbackDialUrl(`${exchange.pinnedOrigin}${path}`), {
        method,
        headers: { ...exchange.headers, ...(prepared ? { 'Content-Type': 'application/json' } : {}), Accept: 'application/json' },
        ...(prepared ? { body: prepared } : {}),
        redirect: 'error', // a redirect is refused, never followed with our credential
        signal: exchange.signal,
        // Name the dialer — the identity probe (GET) and the history page POST here
        // are THIS transport's traffic, never `purpose=unspecified` on the [peer-request] line.
        purpose: 'population-history',
      });
      const status = Number(res && res.status) || 0;
      if (status >= 300 && status < 400) return refusal('population_redirect_refused', { status });
      const cap = Number.isFinite(maxBodyBytes) && maxBodyBytes > 0 ? maxBodyBytes : maxResponseBytes;
      const read = await readBoundedJson(countingResponse(res, (n) => { streamed += n; }), cap);
      counters.streamBytesRead += streamed;
      if (!read.ok) return refusal(read.code, { status });
      const mismatch = judgeBrand
        ? replyStorageBrandMismatch(storageBrand, { status, json: read.json, headers: res && res.headers })
        : null;
      // A brand refusal carries WHERE the verdict came from — the reply named another brand
      // (`differs`) or named none at all (`absent`, the 2xx case the guard exists for). This is the one
      // place the fact is knowable; the reason ring and the replication log read it off `extra`.
      if (mismatch) return refusal('storage_brand_mismatch', { status, brandHeader: readStorageBrandHeader(res && res.headers) ? 'differs' : 'absent' });
      if (status < 200 || status >= 300) {
        // The peer's OWN refusal code: `error` is the native routes' field and `code` is the history
        // route's — both are closed tokens, and nothing else off the body is ever read.
        const raw = read.json && typeof read.json === 'object'
          ? (typeof read.json.error === 'string' ? read.json.error : read.json.code)
          : '';
        const named = typeof raw === 'string' && /^[a-z_]+$/.test(raw) ? raw : '';
        const code = named || `population_peer_http_${status}`;
        const extra = { status };
        // Hand the revision-fencing answer forward as a usable fact, from the two
        // closed fields only.
        if (code === 'population_moved') {
          extra.movedTo = {
            primaryInstanceId: read.json && typeof read.json.primaryInstanceId === 'string' ? read.json.primaryInstanceId : '',
            assignmentRevision: read.json && Number.isSafeInteger(read.json.assignmentRevision) ? read.json.assignmentRevision : null,
          };
        } else if (code === 'population_assignment_newer') {
          extra.newerRevision = read.json && Number.isSafeInteger(read.json.assignmentRevision) ? read.json.assignmentRevision : null;
        }
        // A history refusal names the entry it refused. lib/population-history.js
        // `refusalDetailOf` keeps only its six bounded keys (ids, safe integers), never a payload.
        if (read.json && read.json.detail && typeof read.json.detail === 'object' && !Array.isArray(read.json.detail)) {
          extra.detail = read.json.detail;
        }
        return refusal(code, extra);
      }
      noteProcessTraffic({ phase: 'acked', streamBytes: streamed });
      return { ok: true, status, json: read.json };
    } catch (err) {
      if (err && typeof err.code === 'string' && err.code.startsWith('bulk_')) return refusal(String(err.code));
      if (err && err.name === 'AbortError') return refusal('population_deadline_exceeded', { bytes: bytes || 0 });
      return refusal('population_transport_failed', { bytes: bytes || 0 });
    }
  }

  /**
   * Open ONE exchange for ONE target: pin the identity once, hold ONE 15 s whole deadline for all of
   * this tick's traffic to that target, never re-pin or re-choose an origin afterwards.
   */
  async function openExchange({ row, scope, guard, signal } = {}) {
    const badScope = scopeRefusal(scope);
    if (badScope) return badScope;
    const peerId = String((row && row.instanceId) || '');
    if (!isValidCtmId(peerId)) return refusal('population_target_invalid');
    if (typeof guard === 'function') {
      const live = await guard();
      if (!live || live.ok !== true) return refusal((live && live.code) || 'population_guard_refused');
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), deadlineMs) : null;
    if (timer && typeof timer.unref === 'function') timer.unref();
    const onOuterAbort = () => { if (controller) controller.abort(); };
    if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onOuterAbort);
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onOuterAbort);
    };
    const exchange = {
      peerId, pinnedOrigin: null, headers: baseHeaders({ peerId, scope }),
      signal: controller ? controller.signal : signal, close,
    };
    const origins = [];
    for (const raw of rowUrls(row)) {
      const origin = resolveRowOrigin({ ...row, url: raw }, peerId);
      if (origin && !origins.includes(origin)) origins.push(origin);
    }
    if (!origins.length) { close(); return refusal('population_target_invalid'); }
    let last = refusal('population_transport_failed');
    let probes = 0;
    for (const origin of origins) {
      if (probes >= MAX_IDENTITY_PROBES) break;
      probes += 1;
      counters.manifestProbes += 1;
      exchange.pinnedOrigin = origin;
      // The identity manifest is capped at 64 KiB — a per-call cap, never the 8 MiB history answer cap.
      // Root cause: the manifest is an IDENTITY document, not a sync-data exchange, and it
      // carries NO brand header — the manifest route answers 200 with no `X-CTM-Storage-Brand` while
      // the sync routes answer 409 and stamp one through `enforceStorageBrand`. Judging this reply by
      // brand therefore refused EVERY pin
      // (`phase: 'pin'`, `storage_brand_mismatch`) and no history page was ever sent. The brand gate
      // guards the sync-data exchange, and the history POST that follows is brand-enforced by the
      // receiver's own `enforceStorageBrand` — `dial()` still judges THAT reply (default `judgeBrand`).
      // The probe request still CARRIES this node's brand header; only the judgement is skipped.
      // `MANIFEST_PATH` is the SYNC-scoped alias of the same identity handler, because the
      // pool peer bearer's scopes are `{'sync','peer-control'}` — it is refused the plain `read` row
      // `/api/instance/manifest`, and dialling that row answers 403 `insufficient_scope`.
      // The alias is served by the SAME handler, so it carries no brand header either: `judgeBrand`
      // stays false here (see the module header).
      const probe = await dial(exchange, {
        path: MANIFEST_PATH, method: 'GET', guard, maxBodyBytes: MANIFEST_MAX_BYTES, judgeBrand: false,
      });
      if (!probe.ok) {
        last = probe;
        // ONLY "no usable answer at all" moves to the next candidate; a peer that ANSWERED owns it.
        if (!RETRYABLE_DIAL_CODES.has(probe.code)) { close(); return probe; }
        continue;
      }
      const manifest = probe.json;
      const identity = String((manifest && (manifest.instanceId || manifest.selfInstanceId)) || '');
      if (!identity || identity !== peerId) { close(); return refusal('population_target_mismatch', { identity }); }
      counters.exchanges += 1;
      return { ...exchange, ok: true, probes, manifest };
    }
    close();
    counters.failedSends += 1;
    return last;
  }

  /**
   * Send ONE body on an already-open exchange. A POST is never retried against another origin, and the
   * data ops hold the shared bulk budget measured by the PREPARED JSON's ACTUAL byte length.
   */
  async function send(exchange, { op, prepared, bytes, guard }) {
    if (!exchange || exchange.ok !== true) return exchange || refusal('population_transport_unavailable');
    if (!CLOSED_OPS.includes(op)) return refusal('population_op_invalid');
    if (typeof prepared !== 'string' || !Number.isSafeInteger(bytes) || bytes < 0) return refusal('population_body_invalid');
    if (bytes > MAX_HTTP_BODY_BYTES) return refusal(TOO_LARGE_CODE, { bytes });
    const run = () => dial(exchange, { path: HISTORY_PATH, method: 'POST', prepared, bytes, guard });
    let res;
    if (BULK_OPS.includes(op) && runBulk) {
      noteProcessTraffic({ phase: 'submitted', preparedBytes: bytes });
      try {
        res = await runBulk({ peerId: exchange.peerId, domain: 'history', bytes, signal: exchange.signal }, run);
      } catch (err) {
        res = err && typeof err.code === 'string' && err.code.startsWith('bulk_')
          ? refusal(String(err.code))
          : refusal('population_transport_failed', { bytes });
      }
    } else {
      res = await run();
    }
    if (!res.ok) { counters.failedSends += 1; return res; }
    if (op === 'cursor') counters.controlPages += 1;
    else counters.sentPages += 1;
    counters.preparedBytesSent += bytes;
    if (bytes > 1024 * 1024) counters.oversizedPages += 1;
    return { ...res, pinnedOrigin: exchange.pinnedOrigin, bytes };
  }

  /** A replica completion checkpoint has its own counter, so an empty page is never counted as data. */
  function noteCheckpoint() {
    counters.checkpointPages += 1;
  }

  return {
    openExchange,
    send,
    noteCheckpoint,
    noteProcessTraffic,
    snapshot() {
      return {
        ...counters,
        traffic: Object.fromEntries(Object.entries(counters.traffic).map(([key, value]) => [key, { ...value }])),
        basis: { submitted: 'partial', acked: 'acked' },
        brand: readStorageBrandHeader(storageBrandHeaders(storageBrand)) || storageBrand,
        brandHeader: STORAGE_BRAND_HEADER,
        historyPath: HISTORY_PATH,
        manifestPath: MANIFEST_PATH,
        hasBulk: typeof runBulk === 'function',
      };
    },
  };
}

module.exports = {
  createHistoryTransport,
  prepareBody,
  resolveRowOrigin,
  rowUrls,
  countingResponse,
  HISTORY_PATH,
  MANIFEST_PATH,
  CLOSED_OPS,
  BULK_OPS,
  TRAFFIC_DOMAIN,
  MAX_HTTP_BODY_BYTES,
  MAX_IDENTITY_PROBES,
  MANIFEST_MAX_BYTES,
  DEFAULT_DEADLINE_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  TOO_LARGE_CODE,
};
