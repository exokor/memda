'use strict';

// The box-side MEMBER
// front routes. Every CTM serves them — only a paired member is ever asked — and each is a thin,
// verbatim proxy to THIS host's loopback Memda (the hub reaches a box only through its CTM
// URL; Memda's own v2 routes accept only the local CTM token).
//
//   GET  /api/sync/brain/v2/vector         -> GET  <local Memda>/api/memda/sync/v2/vector
//   POST /api/sync/brain/v2/changes        -> POST /api/memda/sync/v2/changes
//   POST /api/sync/brain/v2/apply          -> POST /api/memda/sync/v2/apply
//   GET  /api/sync/brain/v2/digest?table=  -> GET  /api/memda/sync/v2/digest?table=<same>
//
// The JOIN family. The hub ships its snapshot in 4 MiB chunks to the member
// CTM, which assembles them under <dataDir>/sync-inbox — the member's own disk is the only place the
// bytes can live, so these three are NOT proxies: `join/chunk` and `join/transfer` do real,
// bounded local file I/O; `join/import` and `join/status` forward verbatim to the box's Memda
// exactly like the four above.
//
//   POST /api/sync/brain/v2/join/chunk    { joinId, index, total, chunkBytes, fileBytes, fileSha256,
//                                           dataBase64 } -> 200 { ok, received, complete:false }
//                                                         | 200 { ok, complete:true, path }
//   GET  /api/sync/brain/v2/join/transfer?joinId= -> 200 { ok, joinId, total, received, complete, path }
//   POST /api/sync/brain/v2/join/import   -> POST /api/memda/sync/v2/join/import
//   GET  /api/sync/brain/v2/join/status   -> GET  /api/memda/sync/v2/join/status
//
// The Memda status code and JSON body are returned VERBATIM (a 409 clock_seed_pending, a 503
// brain_sync_disabled and a 413 too_many_entries all pass through unchanged). A Memda that cannot
// be reached becomes 503 { ok:false, error:'memda_unreachable' }; a request body over the 8 MiB cap
// becomes 413 before any forward.
//
// Like lib/api/machines.js this is NEW surface: the handler bodies live here, so there is no legacy
// handleApi branch to delete and api-router-parity's no-dual-dispatch rule is satisfied by
// construction. Auth is NOT evaluated here — lib/auth-rules.js carries the four rows (scope `sync`,
// peerControl: true, so only the pool/sync bearer reaches them) — and a route with no rule is 403
// auth_rule_missing by design, so the rule rows and these registrations must land together.

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { registerApiRoutes } = require('../api-router');
const { CHUNK_BYTES } = require('../memory-join');
// The shared strict responsibility checker — the same predicate and the
// same error codes the fleet sender/receiver uses.
const replicaAuthority = require('../replica-authority');
// The fleet storage
// brand handshake. Every route below is gated on it — see _gated().
const { enforceStorageBrand, resolveStorageBrand } = require('@memda/shared/storage-brand');
// The ACCEPTED SET the gate below
// compares against, from the brand-window control plane (never re-derived here and never read off the
// window record). With no window open — the state in every build until an owner opens one — this is
// exactly `[mine]`, so `_gated` refuses and admits precisely what it did before. The set is built from
// the brand table, so this file spells no brand of its own and reads correctly in either layout.
const { acceptedBrandsFor } = require('../brand-window-control');
// The ONE shared receiver front. Every
// handler classifies the request against the pure population policy BEFORE it reads a body, writes a
// file, forwards to Memda or ACKs — and a CONFIGURED request is additionally whole-page inspected and
// bound to its durable origin before the owner forward. The brand handshake (_gated) stays the outer
// wall: classification runs only after a matching brand.
const populationReceiver = require('../population-data-receiver');
// The raw typed-protocol header the replica note is keyed on (never a normalized value).
const POPULATION_ASSIGNMENT_HEADER = require('../population-data-policy').HEADER_ASSIGNMENT.toLowerCase();

// One apply page is at most 2000 entries; 8 MiB comfortably covers a full page and is the
// route's own refusal point, independent of Memda's. The chunk route reuses the same cap: a
// 4 MiB chunk is ~5.4 MiB of base64 inside JSON, so 8 MiB is the honest bound for both.
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const BODY_TOO_LARGE = 'request_body_too_large';

// The ingest directory and its file names. A join is `<dataDir>/sync-inbox/join-<joinId>`,
// with a `.part` while the chunks are arriving, a `.part.json` sidecar tracking `received[]`, and
// `.db` once the whole-file sha256 matches.
const INBOX_DIR_NAME = 'sync-inbox';
const JOIN_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
// The two selector keys the vector front may forward, with the same bounds Memda's own
// storage entrypoint enforces (a duplicated, mixed, unknown or out-of-bounds value is refused here,
// BEFORE the local Memda is dialled).
const SELECTOR_KEYS = Object.freeze(['scope', 'originInstanceId']);
// The ONE additional vector selector — `includeMembership=1` only (Memda's optional constant
// membership observation). A duplicate or any other value is refused here, BEFORE the local Memda is
// dialled; the default query (no key) is byte-for-byte unchanged.
const MEMBERSHIP_KEY = 'includeMembership';
const LOCAL_ORIGIN_SCOPE = 'local-origin';
const ORIGIN_ID_MAX = 160;
const INVALID_ORIGIN_SELECTOR = 'invalid_origin_selector';
const SIDECAR_SUFFIX = '.part.json';
const PART_SUFFIX = '.part';
const FINAL_SUFFIX = '.db';

let _deps = null;

function configure({ sendJsonResponse, readJsonRequestBody, memdaClient, dataDir, statfs, dbModule, storageBrand, responsibilities, populationReceiver: injectedReceiver } = {}) {
  _deps = { sendJsonResponse, readJsonRequestBody, memdaClient, dataDir, statfs, dbModule, storageBrand, responsibilities, populationReceiver: injectedReceiver };
}

/**
 * The shared receiver — the injected one when a test/production wiring supplies it, else the
 * process-wide singleton (which is LEGACY until init13 configures it, so a process with no population
 * feature keeps today's behaviour exactly).
 */
function _receiver() {
  const injected = _deps ? _deps.populationReceiver : undefined;
  return injected === undefined || injected === null ? populationReceiver : injected;
}

/**
 * The refusal BODY. Always `{ok:false, error:code}` — plus, for the two revision-fencing
 * answers, the fields a stale sender needs in order to ACT: `primaryInstanceId` (where the population
 * moved to) and `assignmentRevision` (the revision the receiver holds). For every other code the body
 * is byte-for-byte what it has always been.
 */
function _refusalBody(decision, fallbackCode) {
  const code = (decision && decision.code) || fallbackCode;
  const body = { ok: false, error: code };
  if (code === 'population_moved' || code === 'population_assignment_newer') {
    // `primaryInstanceId` belongs to `population_moved` only: a newer receiver is not telling the
    // sender where to go, only that this box is behind.
    if (code === 'population_moved') body.primaryInstanceId = (decision && decision.primaryInstanceId) || '';
    body.assignmentRevision = Number.isSafeInteger(decision && decision.assignmentRevision)
      ? decision.assignmentRevision
      : null;
  }
  return body;
}

/**
 * Classify (configured traffic) and REFUSE with the decision's own named status/code — always BEFORE
 * a body read, a file write or a Memda forward. Returns the decision, or null after a refusal.
 */
function _classifyOrRefuse(req, res, domain) {
  const decision = _receiver().classify(req, domain);
  if (decision && decision.ok === true) return decision;
  _send(res, (decision && decision.status) || 409, _refusalBody(decision, 'population_setup_required'));
  return null;
}

/** The whole-page inspection + awaited binding, refused with its own named status/code. */
async function _inspectAndBindOrRefuse(req, res, decision, body) {
  const bound = await _receiver().inspectAndBind(req, decision, body);
  if (bound && bound.ok === true) return bound;
  _send(res, (bound && bound.status) || 409, _refusalBody(bound, 'population_binding_failed'));
  return null;
}

/**
 * Record an ACTUAL replica apply on the population-data module. Called ONLY from
 * a post-success hook (2xx + `ok:true`), never on a refusal, an error or a malformed answer. The
 * digest is the RAW incoming assignment header, and `complete` is the primary's own
 * `populationMore === false` marker — a missing/false marker means the feed is still catching up.
 */
function _noteReplicaApplied(domain, req, body) {
  try {
    const mod = require('../population-data');
    if (!mod || typeof mod.noteReplicaApplied !== 'function') return undefined;
    const digest = req && req.headers ? req.headers[POPULATION_ASSIGNMENT_HEADER] : undefined;
    return mod.noteReplicaApplied({
      domain,
      assignmentDigest: typeof digest === 'string' ? digest : '',
      complete: !!(body && body.populationMore === false),
    });
  } catch {
    return undefined; // expected: a note failure never fails the request
  }
}

/**
 * The responsibilities the fences read. An injected getter/object is used as given; otherwise the
 * production default is this module's OWN lazy, cached handle on the hub-role facade's in-memory cache
 * (never a store read on this thread, and never resolved inside lib/replica-authority.js, which stays
 * dependency-free). A facade that is missing or throws reads as NO authority.
 */
let _hubRoleModule = null;
function _defaultResponsibilities() {
  try {
    if (!_hubRoleModule) _hubRoleModule = require('../hub-role');
    return _hubRoleModule.currentMachineResponsibilities();
  } catch {
    return null; // expected: an unreadable facade is UNAVAILABLE authority, never a guessed assignee
  }
}

function _responsibilities() {
  const injected = _deps ? _deps.responsibilities : undefined;
  return injected === undefined ? _defaultResponsibilities() : injected;
}

/**
 * The JOIN WRITES and the claim-bearing APPLY require the target's assigned
 * `memory-home` to be the AUTHENTICATED caller (req.ctmAuth.peerInstanceId). It runs BEFORE any body
 * read, file write or Memda forward, so an unassigned target or a foreign caller can never make this
 * box accept pages. The brand handshake (_gated) is the outer wall and still runs first.
 */
function _memoryHomeGate(req, res) {
  const check = replicaAuthority.checkMemoryHomeAuthority({
    responsibilities: _responsibilities(),
    ctmAuth: req && req.ctmAuth,
  });
  if (check.ok) return true;
  _send(res, check.status, { ok: false, error: check.code });
  return false;
}

// THIS node's storage brand — `settings.storage_brand` through the db module's getSetting,
// else the build brand. Production passes the control snapshot (the in-memory settings mirror, so no
// main-DB statement runs on the request thread); a test passes a stub dbModule; absent both, the
// build brand. Resolved per request (never cached) so a settings change is picked up on the next
// dial; the helper falls back to the build brand when the source is absent or the read fails.
function _storageBrand() {
  return resolveStorageBrand(_deps && (_deps.storageBrand !== undefined ? _deps.storageBrand : _deps.dbModule));
}

// The one gate every route in this family passes through. It ALWAYS stamps
// X-CTM-Storage-Brand on the response, and on a missing/foreign brand answers
// 409 { ok:false, error:'storage_brand_mismatch', mine, theirs } and stops — BEFORE any body read,
// any file write or any Memda forward, so a foreign-brand peer can never write here.
// `accepted` is the control plane's set for THIS node's brand. `mine` is resolved ONCE, so the
// set and the comparison it feeds can never disagree about which brand this node is.
function _gated(handler) {
  return (req, res, url) => {
    const mine = _storageBrand();
    return enforceStorageBrand(req, res, { mine, sendJson: _send, accepted: acceptedBrandsFor(mine) })
      ? handler(req, res, url)
      : undefined;
  };
}

function _memda() {
  return (_deps && _deps.memdaClient) || require('../memda-client');
}

// The ingest directory. Resolved lazily so a test can inject a temp dir (`dataDir` seam) and
// production keeps lib/data-dir.js's single source of truth; process.env is never read here.
function _dataDir() {
  if (_deps && _deps.dataDir) return String(_deps.dataDir);
  return require('../data-dir').getDataDir();
}

function _joinFiles(joinId) {
  const dir = path.join(_dataDir(), INBOX_DIR_NAME);
  return {
    dir,
    part: path.join(dir, `join-${joinId}${PART_SUFFIX}`),
    sidecar: path.join(dir, `join-${joinId}${SIDECAR_SUFFIX}`),
    final: path.join(dir, `join-${joinId}${FINAL_SUFFIX}`),
  };
}

// Every file call here is ASYNC (node:fs/promises): this module sits on the server's main thread,
// where a synchronous multi-megabyte hash or write would stall every other request (../bin/main-thread-lint.js).

async function _readSidecar(sidecarPath) {
  try {
    const parsed = JSON.parse(await fsp.readFile(sidecarPath, 'utf8'));
    return {
      total: Number(parsed.total) || 0,
      fileBytes: Number(parsed.fileBytes) || 0,
      fileSha256: String(parsed.fileSha256 || ''),
      received: Array.isArray(parsed.received) ? parsed.received.map(Number).filter(Number.isInteger) : [],
    };
  } catch {
    return null; // expected: no sidecar yet (or an unreadable one) — the caller rebuilds it
  }
}

// Atomic sidecar write: a temp file in the same directory then a rename, so a crash mid-write can
// never leave a half-parsed `received[]` that would make the hub re-send or skip a chunk.
async function _writeSidecar(sidecarPath, value) {
  const tmp = `${sidecarPath}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await fsp.rename(tmp, sidecarPath);
}

async function _sha256OfFile(filePath) {
  const hash = crypto.createHash('sha256');
  const handle = await fsp.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(CHUNK_BYTES);
    let position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
  } finally {
    try { await handle.close(); } catch { /* expected: a close fault must not mask the hash verdict */ }
  }
  return hash.digest('hex');
}

async function _unlinkQuiet(filePath) {
  try { await fsp.unlink(filePath); } catch { /* expected: already gone — the delete is idempotent */ }
}

async function _exists(filePath) {
  try { await fsp.stat(filePath); return true; } catch { /* expected: a missing path is the normal case */ return false; }
}

function _freeBytes(dir) {
  try {
    const statfs = (_deps && typeof _deps.statfs === 'function') ? _deps.statfs : fs.statfsSync;
    const stats = statfs(dir);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    // expected: an unsupported platform/filesystem — treat as "unknown" and let the write fail
    return null;
  }
}


function _send(res, status, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload || {});
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

async function _readBody(req) {
  const reader = (_deps && _deps.readJsonRequestBody);
  if (typeof reader !== 'function') {
    // No reader injected (route registrations run without configure()): an empty body is the honest
    // answer, and the forward still returns Memda's verdict.
    return { ok: true, body: undefined };
  }
  try {
    return { ok: true, body: await reader(req, { limitBytes: MAX_BODY_BYTES }) };
  } catch (err) {
    const tooLarge = err && err.message === BODY_TOO_LARGE;
    return { ok: false, tooLarge };
  }
}

async function _forward(res, pathname, { method = 'GET', body, headers, onSuccess } = {}) {
  // `onSuccess` is NOT part of the wire request: it is a narrow post-success hook, run
  // only after Memda answered 2xx with `ok:true`, so a refusal/error/malformed answer never notes
  // anything. It is deliberately stripped out of `opts` below.
  let result;
  try {
    const opts = body === undefined ? { method } : { method, body };
    if (headers && Object.keys(headers).length) opts.headers = headers;
    result = await _memda().requestJson(pathname, opts);
  } catch {
    // expected: the local Memda daemon is unreachable (down / mid-restart) — a truthful 503 the hub
    // retries, never a fabricated empty page.
    return _send(res, 503, { ok: false, error: 'memda_unreachable' });
  }
  const status = Number(result && result.status) || 502;
  const payload = result && result.json != null ? result.json : { ok: false, error: 'memda_bad_response' };
  const sent = _send(res, status, payload);
  if (typeof onSuccess === 'function' && status >= 200 && status < 300 && payload && payload.ok === true) {
    try { onSuccess({ status, payload }); } catch { /* expected: a note failure never fails the forward */ }
  }
  return sent;
}

// The GET /vector selector, built from the query and nothing else. Only `scope` and
// `originInstanceId` survive; every other parameter (or a path-shaped one) is dropped rather than
// forwarded. Returns null when the selector is invalid, which the caller answers with a 400 before
// any forward. A request with no selector produces an empty query, i.e. today's exact dial.
function _vectorSelectorQuery(url) {
  const params = url && url.searchParams ? url.searchParams : null;
  const query = new URLSearchParams();
  for (const key of SELECTOR_KEYS) {
    const values = params && typeof params.getAll === 'function' ? params.getAll(key) : [];
    if (values.length > 1) return null; // a duplicated selector key is ambiguous, never "the first one"
    if (values.length === 1) query.set(key, values[0]);
  }
  if (query.has('scope') && query.has('originInstanceId')) return null; // mixed
  if (query.has('scope') && query.get('scope') !== LOCAL_ORIGIN_SCOPE) return null; // unknown
  if (query.has('originInstanceId')) {
    const origin = query.get('originInstanceId');
    if (!origin || origin.length > ORIGIN_ID_MAX) return null; // empty / over-bounds
  }
  // `includeMembership` accepts EXACTLY `1` — a duplicate key, an empty value or any other
  // value is ambiguous/malformed and is refused before the forward. The key is omitted entirely when
  // absent, so a legacy dial's query is byte-for-byte unchanged.
  const membership = params && typeof params.getAll === 'function' ? params.getAll(MEMBERSHIP_KEY) : [];
  if (membership.length > 1) return null;
  if (membership.length === 1) {
    if (membership[0] !== '1') return null;
    query.set(MEMBERSHIP_KEY, '1');
  }
  return query;
}

// A CONFIGURED read is classified BEFORE the forward, so an old
// full-feed dial can never reach Memda: an own-origin read must name the exact `originInstanceId`
// (never `scope=local-origin`, which would be an untyped bulk selector) and any existing source
// binding is only COMPARED — a read never creates or overwrites one. A replica read is the
// assignment's exact primary (the policy already refused every other source), i.e. the ONE full-vector
// standby/offline read the assignment permits.
/**
 * The CONFIGURED READ guard, shared by /vector and /changes.
 *
 *   * own-origin — the request MUST name the exact `originInstanceId` and MUST NOT carry `scope`
 *     (the untyped bulk selector); any existing source binding is only COMPARED (a read never binds);
 *     and a `since` object may carry AT MOST ONE key, which must BE that origin. Without this a leaf
 *     could ask for the whole home's changes and force N² bytes.
 *   * replica — the full page is permitted ONLY for the policy's own target (the assignment's primary
 *     is the only admitted replica source), so no per-origin selector is required OR allowed.
 *
 * `sources` carries the selector values the caller's request shape produced (`originInstanceId` from
 * the URL query or the JSON body, `scope` from either, `since` from the body when there is one).
 */
async function _configuredReadSelector(req, res, decision, { origin, scope, since } = {}) {
  if (decision.mode === 'legacy') return true;
  const hasSelector = (value) => value !== undefined && value !== null && value !== '';
  if (decision.mode === 'own-origin') {
    if (!hasSelector(origin) || hasSelector(scope)) {
      _send(res, 400, { ok: false, error: 'population_read_selector_required' });
      return false;
    }
    const binding = await _receiver().readBinding(req, decision);
    if (!binding || binding.ok !== true) {
      _send(res, (binding && binding.status) || 503, { ok: false, error: (binding && binding.code) || 'population_origin_owner_unavailable' });
      return false;
    }
    if (binding.binding && binding.binding.originInstanceId !== origin) {
      _send(res, 409, { ok: false, error: 'population_origin_mismatch' });
      return false;
    }
    // The `since` cursor must name AT MOST this one origin — never a roster-shaped map.
    if (since !== undefined && since !== null) {
      if (typeof since !== 'object' || Array.isArray(since)) {
        _send(res, 400, { ok: false, error: 'population_read_selector_required' });
        return false;
      }
      const keys = Object.keys(since);
      if (keys.length > 1 || (keys.length === 1 && keys[0] !== origin)) {
        _send(res, 400, { ok: false, error: 'population_read_selector_required' });
        return false;
      }
    }
    return true;
  }
  // mode === 'replica': the full vector is the ONE permitted standby/offline read; no extra selector
  // is required, and none may be used to widen it into a per-leaf fanout.
  if (hasSelector(scope) || hasSelector(origin)) {
    _send(res, 400, { ok: false, error: 'population_read_selector_required' });
    return false;
  }
  return true;
}

async function _handleVector(req, res, url) {
  const decision = _classifyOrRefuse(req, res, 'brain');
  if (!decision) return undefined;
  const params = url && url.searchParams ? url.searchParams : null;
  if (!(await _configuredReadSelector(req, res, decision, {
    origin: params ? params.get('originInstanceId') : null,
    scope: params ? params.get('scope') : null,
  }))) return undefined;
  const query = _vectorSelectorQuery(url);
  if (query === null) return _send(res, 400, { ok: false, error: INVALID_ORIGIN_SELECTOR });
  const search = query.toString();
  return _forward(res, `/api/memda/sync/v2/vector${search ? `?${search}` : ''}`, { method: 'GET' });
}

async function _handleChanges(req, res, url) {
  const decision = _classifyOrRefuse(req, res, 'brain');
  if (!decision) return undefined;
  const params = url && url.searchParams ? url.searchParams : null;
  // This route FORWARDS THE BODY ONLY, so a configured request must
  // name its selector in the BODY too. A query selector is refused OUTRIGHT — accepting one here would
  // let a query-only origin pass the front guard while the owner then ran the full/wrong feed.
  if (decision.mode !== 'legacy' && params && (params.has('originInstanceId') || params.has('scope'))) {
    return _send(res, 400, { ok: false, error: 'population_read_selector_required' });
  }
  const read = await _readBody(req);
  if (!read.ok) return _send(res, 413, { ok: false, error: 'payload_too_large' });
  const body = read.body === undefined || read.body === null ? {} : read.body;
  if (decision.mode !== 'legacy') {
    // A CONFIGURED changes read is guarded exactly like the vector read — the typed
    // own-origin source must name its ONE origin IN THE BODY (no scope, single-key `since`) and its
    // durable binding is compared; the replica page stays the policy's permitted full read.
    const inBody = (key) => Object.prototype.hasOwnProperty.call(Object(body), key);
    if (!(await _configuredReadSelector(req, res, decision, {
      origin: inBody('originInstanceId') ? body.originInstanceId : undefined,
      scope: inBody('scope') ? body.scope : undefined,
      since: body.since,
    }))) return undefined;
  }
  // A changes page neither binds an origin nor ACKs a sequence: it is a read, not an upload.
  return _forward(res, '/api/memda/sync/v2/changes', { method: 'POST', body });
}

async function _handleApply(req, res) {
  // Classification is FIRST (after the brand wall) — before any body read, so a configured
  // refusal costs the owner nothing.
  const decision = _classifyOrRefuse(req, res, 'brain');
  if (!decision) return undefined;
  // Shared memory: the calling home names itself; Memda records this node as its member. A
  // claim-bearing apply is a MEMBERSHIP claim, so it is fenced: the claim is validated at the raw
  // header value (never trimmed/sliced into another identity) and the target's assigned memory home
  // must be the authenticated caller. An apply with NO claim keeps today's non-claiming delta
  // behavior (bulk full-copy gating is the population feature's concern).
  const hasClaim = !!(req && req.headers && req.headers['x-ctm-memory-sync-home'] !== undefined);
  const rawHome = hasClaim ? req.headers['x-ctm-memory-sync-home'] : '';
  // The UNCONFIGURED (legacy) path is today's exact behaviour — untouched.
  if (decision.mode === 'legacy') {
    if (hasClaim && !replicaAuthority.isValidHomeClaim(rawHome)) {
      return _send(res, 400, { ok: false, error: 'invalid_memory_home' });
    }
    if (hasClaim && !_memoryHomeGate(req, res)) return undefined;
    const read = await _readBody(req);
    if (!read.ok) return _send(res, 413, { ok: false, error: 'payload_too_large' });
    return _forward(res, '/api/memda/sync/v2/apply', {
      method: 'POST',
      body: read.body === undefined ? {} : read.body,
      ...(hasClaim ? { headers: { 'X-CTM-Memory-Sync-Home': rawHome } } : {}),
    });
  }
  // CONFIGURED own-origin: the primary is the origin's uploader, so it must never claim a brain
  // membership home here (the primary must not become a leaf member of its own brain).
  if (decision.mode === 'own-origin' && hasClaim) {
    return _send(res, 409, { ok: false, error: 'population_home_claim_forbidden' });
  }
  const read = await _readBody(req);
  if (!read.ok) return _send(res, 413, { ok: false, error: 'payload_too_large' });
  const body = read.body === undefined ? {} : read.body;
  // CONFIGURED replica: the optional home claim must be EXACTLY the page's origin, and the existing
  // memory-home fence is still required (the target's assigned home must be the authenticated caller).
  if (decision.mode === 'replica' && hasClaim) {
    if (!replicaAuthority.isValidHomeClaim(rawHome)) return _send(res, 400, { ok: false, error: 'invalid_memory_home' });
    if (rawHome !== String((body && body.sourceInstanceId) || '')) {
      return _send(res, 409, { ok: false, error: 'population_home_claim_mismatch' });
    }
    if (!_memoryHomeGate(req, res)) return undefined;
  }
  const bound = await _inspectAndBindOrRefuse(req, res, decision, body);
  if (!bound) return undefined;
  return _forward(res, '/api/memda/sync/v2/apply', {
    method: 'POST',
    body,
    ...(hasClaim ? { headers: { 'X-CTM-Memory-Sync-Home': rawHome } } : {}),
    // A REPLICA apply that ACTUALLY succeeded (2xx + ok:true from the local Memda
    // owner) is the only moment this box may record that it has the primary's page. The note is
    // taken AFTER the response is written, from the RAW incoming assignment header, and a missing
    // `populationMore` marker means "not complete" — an ACK alone is never readiness.
    ...(decision.mode === 'replica' ? {
      onSuccess: () => _noteReplicaApplied('brain', req, body),
    } : {}),
  });
}

async function _handleDigest(req, res, url) {
  const table = (url && url.searchParams && url.searchParams.get('table')) || '';
  const query = table ? `?table=${encodeURIComponent(table)}` : '';
  return _forward(res, `/api/memda/sync/v2/digest${query}`, { method: 'GET' });
}

// ------------------------------------------------------------------------------------------------
// join: the member CTM assembles the hub's snapshot on its own disk. A join lives in
// <dataDir>/sync-inbox as join-<joinId>.part (+ .part.json) until every chunk is in and the
// whole-file sha256 matches, then becomes join-<joinId>.db for the local Memda to import.

// One received chunk: write it at its own offset, record the index, and — when that was the last
// one — verify the whole file before renaming it into place. Re-sending an index overwrites it.
async function _handleJoinChunk(req, res) {
  // The snapshot join is a REPLICA-direction transfer only — a leaf's own-origin data is
  // uploaded once to the primary, never shipped as a hub snapshot. Classified (and refused) BEFORE
  // the body read and before any file work.
  const decision = _classifyOrRefuse(req, res, 'brain');
  if (!decision) return undefined;
  if (decision.mode !== 'legacy' && decision.mode !== 'replica') {
    return _send(res, 409, { ok: false, error: 'population_join_direction_refused' });
  }
  // A chunk WRITES this box's disk, so the target's assigned memory home must be the caller —
  // checked before the body read and before any file work, independent of any home header.
  if (!_memoryHomeGate(req, res)) return undefined;
  const read = await _readBody(req);
  // 8 MiB, the same bound as every other v2 body (4 MiB raw -> ~5.4 MiB of base64 JSON).
  if (!read.ok) return _send(res, 413, { ok: false, error: 'payload_too_large' });
  const body = (read.body && typeof read.body === 'object') ? read.body : {};
  const joinId = String(body.joinId || '');
  if (!JOIN_ID_RE.test(joinId)) return _send(res, 400, { ok: false, error: 'invalid_join_id' });
  const index = Number(body.index);
  const total = Number(body.total);
  const fileBytes = Number(body.fileBytes);
  const chunkBytes = Number(body.chunkBytes);
  if (!Number.isInteger(index) || index < 0 || !Number.isInteger(total) || total < 1 || index >= total) {
    return _send(res, 400, { ok: false, error: 'index_out_of_range' });
  }
  if (!Number.isInteger(fileBytes) || fileBytes < 0) return _send(res, 400, { ok: false, error: 'invalid_file_bytes' });
  if (!Number.isInteger(chunkBytes) || chunkBytes < 0 || chunkBytes > CHUNK_BYTES) {
    return _send(res, 400, { ok: false, error: 'invalid_chunk_bytes' });
  }
  if (index * CHUNK_BYTES + chunkBytes > fileBytes) return _send(res, 400, { ok: false, error: 'chunk_out_of_file' });
  const data = Buffer.from(String(body.dataBase64 || ''), 'base64');
  if (data.length !== chunkBytes) return _send(res, 400, { ok: false, error: 'chunk_length_mismatch' });

  const files = _joinFiles(joinId);
  try {
    await fsp.mkdir(files.dir, { recursive: true, mode: 0o700 });
  } catch {
    return _send(res, 500, { ok: false, error: 'join_inbox_unwritable' });
  }
  // The free-space precondition is checked before index 0 lands — 2x the snapshot, so the
  // member can hold the .part and the imported DB side by side.
  if (index === 0 || !(await _exists(files.part))) {
    const free = _freeBytes(files.dir);
    if (free != null && free < 2 * fileBytes) return _send(res, 507, { ok: false, error: 'insufficient_storage' });
  }
  let handle;
  try {
    handle = await fsp.open(files.part, (await _exists(files.part)) ? 'r+' : 'w', 0o600);
  } catch {
    return _send(res, 500, { ok: false, error: 'join_part_open_failed' });
  }
  try {
    await handle.write(data, 0, data.length, index * CHUNK_BYTES);
  } catch {
    return _send(res, 500, { ok: false, error: 'join_part_write_failed' });
  } finally {
    try { await handle.close(); } catch { /* expected: a close fault must not mask the write verdict */ }
  }

  const prior = (await _readSidecar(files.sidecar)) || { received: [] };
  const received = Array.from(new Set([...prior.received, index])).sort((a, b) => a - b);
  const sidecar = { total, fileBytes, fileSha256: String(body.fileSha256 || ''), received };
  try {
    await _writeSidecar(files.sidecar, sidecar);
  } catch {
    return _send(res, 500, { ok: false, error: 'join_sidecar_write_failed' });
  }
  if (received.length < total) return _send(res, 200, { ok: true, received: index, complete: false });

  // Every index is in: verify the assembled file and either promote it or drop the whole transfer.
  const actual = await _sha256OfFile(files.part);
  if (!SHA256_HEX_RE.test(sidecar.fileSha256) || actual !== sidecar.fileSha256) {
    await _unlinkQuiet(files.part);
    await _unlinkQuiet(files.sidecar);
    return _send(res, 422, { ok: false, error: 'sha256_mismatch' });
  }
  try {
    await fsp.rename(files.part, files.final);
  } catch {
    return _send(res, 500, { ok: false, error: 'join_promote_failed' });
  }
  await _unlinkQuiet(files.sidecar);
  return _send(res, 200, { ok: true, complete: true, path: files.final });
}

// What the hub has already managed to send for this join — the resume answer after either side
// restarted (checkpoints on both sides).
async function _handleJoinTransfer(req, res, url) {
  // The resume read carries no heavy write, but it must not become an untyped bulk bypass —
  // the same classified configured policy gates it.
  const decision = _classifyOrRefuse(req, res, 'brain');
  if (!decision) return undefined;
  if (decision.mode !== 'legacy' && decision.mode !== 'replica') {
    return _send(res, 409, { ok: false, error: 'population_join_direction_refused' });
  }
  const joinId = String((url && url.searchParams && url.searchParams.get('joinId')) || '');
  if (!JOIN_ID_RE.test(joinId)) return _send(res, 400, { ok: false, error: 'invalid_join_id' });
  const files = _joinFiles(joinId);
  const sidecar = await _readSidecar(files.sidecar);
  if (sidecar) {
    return _send(res, 200, { ok: true, joinId, total: sidecar.total, received: sidecar.received, complete: false, path: null });
  }
  if (await _exists(files.final)) {
    return _send(res, 200, { ok: true, joinId, total: 0, received: [], complete: true, path: files.final });
  }
  return _send(res, 200, { ok: true, joinId, total: 0, received: [], complete: false, path: null });
}

async function _handleJoinImport(req, res) {
  // An import claims this box's brain — a REPLICA-direction operation, classified before the
  // body read or any forward, exactly like the chunk write above.
  const decision = _classifyOrRefuse(req, res, 'brain');
  if (!decision) return undefined;
  if (decision.mode !== 'legacy' && decision.mode !== 'replica') {
    return _send(res, 409, { ok: false, error: 'population_join_direction_refused' });
  }
  // An import claims this box's brain — same fence, before the body read or any forward.
  if (!_memoryHomeGate(req, res)) return undefined;
  const read = await _readBody(req);
  if (!read.ok) return _send(res, 413, { ok: false, error: 'payload_too_large' });
  const body = read.body === undefined ? {} : read.body;
  if (decision.mode !== 'legacy') {
    const bound = await _inspectAndBindOrRefuse(req, res, decision, body);
    if (!bound) return undefined;
  }
  return _forward(res, '/api/memda/sync/v2/join/import', { method: 'POST', body });
}

async function _handleJoinStatus(req, res) {
  // The status read is gated on the same classified configured policy (no untyped old-bulk
  // bypass), and performs no write of its own.
  const decision = _classifyOrRefuse(req, res, 'brain');
  if (!decision) return undefined;
  if (decision.mode !== 'legacy' && decision.mode !== 'replica') {
    return _send(res, 409, { ok: false, error: 'population_join_direction_refused' });
  }
  return _forward(res, '/api/memda/sync/v2/join/status', { method: 'GET' });
}

// The route table, unwrapped. register() puts every one of them behind _gated() so a new route
// cannot be added here and silently skip the brand handshake.
const ROUTES = [
  { method: 'GET', path: '/api/sync/brain/v2/vector', handler: (req, res, url) => _handleVector(req, res, url) },
  { method: 'POST', path: '/api/sync/brain/v2/changes', handler: (req, res, url) => _handleChanges(req, res, url) },
  { method: 'POST', path: '/api/sync/brain/v2/apply', handler: (req, res, url) => _handleApply(req, res, url) },
  { method: 'GET', path: '/api/sync/brain/v2/digest', handler: (req, res, url) => _handleDigest(req, res, url) },
  { method: 'POST', path: '/api/sync/brain/v2/join/chunk', handler: (req, res, url) => _handleJoinChunk(req, res, url) },
  { method: 'GET', path: '/api/sync/brain/v2/join/transfer', handler: (req, res, url) => _handleJoinTransfer(req, res, url) },
  { method: 'POST', path: '/api/sync/brain/v2/join/import', handler: (req, res, url) => _handleJoinImport(req, res, url) },
  { method: 'GET', path: '/api/sync/brain/v2/join/status', handler: (req, res, url) => _handleJoinStatus(req, res, url) },
];

function register() {
  registerApiRoutes('memory-sync', ROUTES.map((route) => ({ ...route, handler: _gated(route.handler) })));
}

module.exports = { configure, register };
