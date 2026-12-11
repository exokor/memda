'use strict';

// Memda's half of the brain sync pair — now the v2 version-vector feed only. The
// v1 outbox routes (`/api/memda/sync/{outbox,apply,prune}` + the `/api/memda/` aliases),
// their env-token peer auth and the outbox storage were retired (migration 105).
//
// WRITES: brain row writes belong to the brain owner process. The route resolves
// the owner worker client first (lib/brain-owner-worker-client) and only falls
// back to the in-process brain module when no owner client exists (dev, tests, a
// single-process host) or when the owner refuses the call as not whitelisted —
// see callLocalBrain. Everything a v2 apply writes happens inside ONE
// `db.transaction(...).immediate()` in brain-sync-v2.js, with the
// connection-scoped TEMP TABLE `brain_sync_applying` present for its duration so
// the capture triggers cannot re-stamp what we just applied.
//
// This file owns NO DDL — the apply-batch sentinel's CREATE/DROP TEMP TABLE text is
// schema.createBrainSyncSentinel / dropBrainSyncSentinel.

const { strFlag, boolFlag } = require('../lib/env-flags');
const { resolveCtmDataDir } = require('../lib/ctm-data-dir');
const { requireBearer } = require('./auth');
const { isLoopbackRequest, proxyRefusalNotice } = require('@memda/shared/request-provenance');
const { hasInternalCallerProof } = require('@memda/shared/internal-caller-proof');

// The v2 change feed. Loopback +
// the LOCAL Memda token only — a peer never calls these directly (its CTM does, with the
// pool credential), so a tunnel-forwarded request is refused even with a valid token. The
// storage half lives in brain/brain-sync-v2.js and runs on the owner's connection.
const V2_ROUTE_SPECS = Object.freeze({
  vector: { method: 'GET', op: 'brainSyncV2Vector' },
  changes: { method: 'POST', op: 'brainSyncV2Changes' },
  apply: { method: 'POST', op: 'brainSyncV2Apply' },
  'member-vector': { method: 'POST', op: 'brainSyncV2MemberVector' },
  // The memory-home MOVE. The one writer allowed to replace the recorded home;
  // same gate, same body bound as every other v2 route (no new auth surface).
  rehome: { method: 'POST', op: 'brainSyncV2Rehome' },
  'prune-tombstones': { method: 'POST', op: 'brainSyncV2PruneTombstones' },
  digest: { method: 'GET', op: 'brainSyncV2Digest' },
  // The join trio. The home serves the snapshot; the member records the import and
  // lets the brain-join-import job drive the pages. Same gate as every other v2 route.
  'join/snapshot': { method: 'POST', op: 'brainSyncV2JoinSnapshot' },
  'join/import': { method: 'POST', op: 'brainSyncV2JoinImport' },
  'join/status': { method: 'GET', op: 'brainSyncV2JoinStatus' },
});
const V2_PATH_PREFIXES = Object.freeze(['/api/memda/sync/v2/', '/api/memda/sync/v2/']);
// JSON bodies are capped at 8 MiB and one apply carries at most 2000 entries.
const V2_MAX_BODY_BYTES = 8 * 1024 * 1024;
const V2_MAX_ENTRIES = 2000;
// The two selector keys a v2 call may carry, and the one that narrows an apply's ACK.
const V2_SELECTOR_KEYS = Object.freeze(['scope', 'originInstanceId']);
const V2_ACK_SELECTOR_KEY = 'responseOriginInstanceId';
// The VECTOR-ONLY observation key. It is not a selector and never travels on a POST body —
// only GET /vector reads it, and its one accepted wire spelling is `1` (true) / `0` (false).
const V2_VECTOR_MEMBERSHIP_KEY = 'includeMembership';
// The VECTOR-ONLY opt-in for the held-through vector (per-origin max row-clock seq).
// Same wire spelling as includeMembership: `1` / `0`, at most once.
const V2_VECTOR_HELD_VECTOR_KEY = 'includeHeldVector';
// lib/env-flags.js's own falsy set — an injected env (tests) must parse exactly the same way
// as boolFlag() does for a real run.
const FALSY_TOKENS = new Set(['0', 'false', 'no', 'off']);

function _v2Route(pathname) {
  const prefix = V2_PATH_PREFIXES.find((candidate) => pathname.startsWith(candidate));
  if (!prefix) return null;
  const spec = V2_ROUTE_SPECS[pathname.slice(prefix.length)];
  return spec ? { ...spec, pathname } : null;
}

// Kill switch: the hub's memory tick and these routes are off together, through one
// flag read. A real run goes through lib/env-flags.js; an injected env is parsed with the same
// token set so the two can never disagree about what "off" means.
function brainSyncEnabled(env) {
  if (!env || env === process.env) return boolFlag('CTM_SYNC_BRAIN_ENABLED', true);
  const raw = _flag('CTM_SYNC_BRAIN_ENABLED', '', env).trim();
  return !raw || !FALSY_TOKENS.has(raw.toLowerCase());
}

// 403 when the request is not provably on-box (the CTM front is what crosses the wire),
// 401/403 for the token, 503 when the host has no local token configured at all — an
// unauthenticated route is never "open just because the token is empty".
function authorizeV2Request(req, env) {
  if (!isLoopbackRequest(req)) return { ok: false, status: 403, error: 'loopback_required' };
  const token = _string(_flag('MEMDA_API_TOKEN', '', env), 1000).trim();
  if (!token) return { ok: false, status: 503, error: 'memda_token_unconfigured' };
  if (requireBearer(req, token)) {
    // Defence in depth: loopback + the LOCAL token is what a proxied remote caller can
    // reproduce, because CTM's generic proxy attaches CTM's own bearer for remote callers. The
    // proof is the one thing it never adds, so a bearer alone is not enough to reach a v2 leaf.
    if (!hasInternalCallerProof(req, token)) return { ok: false, status: 403, error: 'internal_caller_proof_required' };
    return { ok: true };
  }
  return { ok: false, status: bearerToken(req) ? 403 : 401, error: bearerToken(req) ? 'memda_token_invalid' : 'memda_token_required' };
}

function _string(value, max = 4000) {
  if (typeof value === 'string') return value.slice(0, max);
  return value == null ? '' : String(value).slice(0, max);
}

// The presented bearer, or '' — the v2 gate distinguishes "forgot it" (401) from "wrong
// token" (403) with this.
function bearerToken(req) {
  const header = _string(req?.headers?.authorization, 1200);
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : '';
}

// Real runs read through the canonical flag parser (lib/env-flags.js), which is
// the only sanctioned place a CTM_*/MEMDA_* name is read — an injected env (the
// integration test constructs several) keeps its own object verbatim.
function _flag(name, fallback, env) {
  const source = env || null;
  const raw = source ? source[name] : strFlag(name, fallback);
  if (raw == null || raw === '') return fallback;
  return String(raw);
}

function _jsonResponse(res, body, status = 200) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
  return true; // HANDLE: the response is written here; nothing else may write it
}

function _readBody(req, limitBytes = 32 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error('payload_too_large'), { code: 'PAYLOAD_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(Object.assign(new Error('invalid_json'), { code: 'INVALID_JSON' }));
      }
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// Local brain resolution (owner worker first, in-process module second).
// ---------------------------------------------------------------------------

let localBrainOverride = null;
let ownerClientOverride = null;

function _setSyncBrainForTests(brainLike) {
  localBrainOverride = brainLike || null;
}

function _setOwnerClientForTests(client) {
  ownerClientOverride = client || null;
}

function _inProcessBrain() {
  if (localBrainOverride) return localBrainOverride;
  try {
    const brain = require('../brain');
    if (brain && typeof brain.getDb === 'function' && (!brain.isDbOpen || brain.isDbOpen())) return brain;
    return null;
  } catch {
    return null; // REPORT: the brain module (or its native binding) is unavailable — the route answers 503, never a half-write
  }
}

function _ownerClient() {
  if (ownerClientOverride) return ownerClientOverride;
  try {
    const { getSharedBrainOwnerClient } = require('../lib/brain-owner-worker-client');
    return getSharedBrainOwnerClient() || null;
  } catch {
    return null; // expected: no owner worker in this process — the in-process brain is the writer
  }
}

function _withDb(method, args, run) {
  const local = _inProcessBrain();
  if (!local || typeof local.getDb !== 'function') return null;
  return run(local.getDb(), ...args);
}

// Returns undefined when no local writer exists at all (route → 503).
async function callLocalBrain(method, args = []) {
  const client = _ownerClient();
  if (client && typeof client.brainCall === 'function' && !localBrainOverride) {
    try {
      const envelope = await client.brainCall(method, args, { timeoutMs: 15000 });
      return envelope && Object.prototype.hasOwnProperty.call(envelope, 'result') ? envelope.result : envelope;
    } catch (err) {
      if (err?.code !== 'MEMDA_BRAIN_CALL_FORBIDDEN') throw err;
      // HANDLE: the owner does not whitelist the sync method yet — fall through to
      // the in-process brain rather than failing the peer's batch (see the module
      // header: the two owner-call registrations are called out there).
    }
  }
  // The v2 feed. Same shape as the v1 trio — the storage module is loaded lazily so the
  // (brain → http) edge this file would otherwise create never exists at require time.
  // The caller's OPTIONS travel through verbatim (undefined = the legacy fullfeed). The
  // v1-era `options || {}` coercion is gone on the three selector-bearing ops: it would erase an
  // explicitly invalid `null`/non-object selector that the storage layer must refuse.
  const v2 = () => require('../brain/brain-sync-v2');
  if (method === 'brainSyncV2Vector') return _withDb(method, args, (db, options) => v2().readVector(db, options));
  if (method === 'brainSyncV2Changes') return _withDb(method, args, (db, options) => v2().changesSince(db, options));
  if (method === 'brainSyncV2Apply') return _withDb(method, args, (db, payload) => v2().applyChanges(db, payload));
  if (method === 'brainSyncV2MemberVector') return _withDb(method, args, (db, payload) => v2().recordMemberVector(db, payload || {}));
  // The caller's payload travels through verbatim (no `|| {}` coercion) for the same reason the
  // three selector-bearing ops above do — an explicitly invalid value must reach the storage layer's
  // own validators instead of being flattened into a valid default here.
  if (method === 'brainSyncV2Rehome') return _withDb(method, args, (db, payload) => v2().rehome(db, payload));
  if (method === 'brainSyncV2PruneTombstones') return _withDb(method, args, (db, options) => v2().pruneTombstones(db, options || {}));
  if (method === 'brainSyncV2Digest') return _withDb(method, args, (db, options) => v2().digest(db, options || {}));
  // The join trio. Same lazy-require shape as the feed above — brain/brain-join.js
  // owns the snapshot/import/status storage half, and this file stays the thin route layer.
  const join = () => require('../brain/brain-join');
  if (method === 'brainSyncV2JoinSnapshot') return _withDb(method, args, (db, options) => join().createJoinSnapshot({ db, ...(options || {}) }));
  if (method === 'brainSyncV2JoinImport') return _withDb(method, args, (db, options) => join().startJoinImport(db, options || {}));
  if (method === 'brainSyncV2JoinStatus') return _withDb(method, args, (db) => join().joinStatus(db));
  throw new Error(`unknown brain sync method: ${method}`);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

function handlesSyncPath(pathname) {
  return !!_v2Route(_string(pathname, 200));
}

// ---------------------------------------------------------------------------
// v2 routes. Thin by design: kill switch → auth → bounded body → owner call.
// ---------------------------------------------------------------------------

// 400/413 for the two business-rule refusals, 500 otherwise; the code, not the message text,
// is what the route keys on.
function _v2ErrorStatus(err) {
  if (err?.code === 'BRAIN_SYNC_SOURCE_REQUIRED') return 400;
  if (err?.code === 'BRAIN_SYNC_ENTRIES_TOO_LARGE') return 413;
  if (err?.code === 'BRAIN_SYNC_TABLE_UNKNOWN') return 400;
  if (err?.code === 'BRAIN_SYNC_MEMBER_REQUIRED') return 400;
  // The origin selector's coded refusal is a 400, and a memory-home claim that conflicts
  // with the recorded home is the 409 the caller must retry against the configured home.
  if (err?.code === 'BRAIN_SYNC_INVALID_ORIGIN_SELECTOR') return 400;
  if (err?.code === 'BRAIN_MEMORY_HOME_CONFLICT') return 409;
  // A malformed home CLAIM (not a conflict with a recorded home) is a 400 — the caller
  // sent a value this node could never treat as an identity.
  if (err?.code === 'BRAIN_MEMORY_HOME_INVALID') return 400;
  // The memory-home move — a malformed request is a 400 and an out-of-order
  // step is the same 409 the dedicated handler answers with its `homeRevision` fact.
  if (err?.code === 'BRAIN_REHOME_INVALID') return 400;
  if (err?.code === 'BRAIN_REHOME_STALE') return 409;
  // The vector's optional membership observation — a wrong-typed includeMembership is the
  // caller's 400, while a node whose OWN recorded home is unreadable answers 500 (retrying the
  // request cannot fix it, and it must never be reported as "no home").
  if (err?.code === 'BRAIN_SYNC_INVALID_INCLUDE_MEMBERSHIP') return 400;
  // The embedding-model and held-vector opt-ins are the same caller 400.
  if (err?.code === 'BRAIN_SYNC_INVALID_INCLUDE_EMBEDDING_MODEL') return 400;
  if (err?.code === 'BRAIN_SYNC_INVALID_INCLUDE_HELD_VECTOR') return 400;
  if (err?.code === 'BRAIN_POPULATION_MEMBERSHIP_INVALID') return 500;
  // The join trio's business-rule refusals — a seed walk still running, a different
  // join already in flight, a join file outside the inbox, a missing joinId.
  if (err?.code === 'JOIN_CLOCK_SEED_PENDING') return 409;
  if (err?.code === 'JOIN_IN_PROGRESS') return 409;
  if (err?.code === 'JOIN_PATH_INVALID') return 400;
  if (err?.code === 'JOIN_ID_REQUIRED') return 400;
  return 500;
}

// Answers and returns null when the request must not proceed; true when it may.
function _v2Gate(req, res, env) {
  if (!brainSyncEnabled(env)) {
    _jsonResponse(res, { ok: false, error: 'brain_sync_disabled' }, 503);
    return null;
  }
  const auth = authorizeV2Request(req, env);
  if (!auth.ok) {
    // The loopback refusal keeps its status and its
    // `{ ok:false, error }` shape; it gains `hint`/`message` only when this
    // machine can name the cause (a local proxy, or an invalid browser Origin).
    // The verdict object itself is untouched, so no auth decision changes.
    const notice = auth.error === 'loopback_required' ? proxyRefusalNotice(req) : null;
    _jsonResponse(res, { ok: false, error: auth.error, ...(notice || {}) }, auth.status);
    return null;
  }
  return true;
}

async function _v2Body(req, res, limitBytes) {
  try {
    return await _readBody(req, limitBytes);
  } catch (err) {
    const tooLarge = err?.code === 'PAYLOAD_TOO_LARGE';
    _jsonResponse(res, { ok: false, error: tooLarge ? 'payload_too_large' : 'invalid_json' }, tooLarge ? 413 : 400);
    return null;
  }
}

// One call to the owner; a null result means no local writer exists (503), a throw maps through
// _v2ErrorStatus. `res` is answered either way.
async function _v2OwnerCall(res, op, args) {
  try {
    const result = await callLocalBrain(op, args);
    if (result == null) {
      _jsonResponse(res, { ok: false, error: 'brain_unavailable' }, 503);
      return null;
    }
    return result;
  } catch (err) {
    _jsonResponse(res, { ok: false, error: err?.message || String(err) }, _v2ErrorStatus(err));
    return null;
  }
}

// The GET /vector selector. Only the two allowed keys are ever read out of the query — an
// unrelated parameter (or a path-shaped one) is dropped, never forwarded — and a duplicated,
// mixed, unknown or out-of-bounds value is refused with the storage module's own coded 400 BEFORE
// the owner is asked to read anything. The returned object carries ONLY the keys that were sent.
// `includeMembership` rides the same query. Its value is normalized to a BOOLEAN here (the
// wire spelling is `1`/`0`), and every other value — or a duplicate — is the coded 400, refused
// before the owner is dialled. The storage module is still the one validator of both keys, so the
// route and the storage layer can never disagree about what is valid.
function _v2VectorSelector(url) {
  const params = url && url.searchParams ? url.searchParams : null;
  const raw = {};
  for (const key of V2_SELECTOR_KEYS) {
    const values = params && typeof params.getAll === 'function' ? params.getAll(key) : [];
    if (values.length > 1) throw _v2().invalidOriginSelectorError(`${key} must appear at most once`);
    if (values.length === 1) raw[key] = values[0];
  }
  // The vector-only boolean observations (includeMembership, includeEmbeddingModel,
  // includeHeldVector) share one wire rule: at most once, spelled `1` or `0`.
  for (const [key, invalid] of _v2VectorBoolKeys()) {
    const values = params && typeof params.getAll === 'function' ? params.getAll(key) : [];
    if (values.length > 1) throw invalid(`${key} must appear at most once`);
    if (values.length === 1) {
      if (values[0] !== '1' && values[0] !== '0') throw invalid(`${key} must be 1 or 0`);
      raw[key] = values[0] === '1';
    }
  }
  // The validators are the storage module's own and their RESULT is not used here: the object that
  // travels is the raw (already normalized) one, exactly as sent.
  _v2().parseOriginSelector(raw);
  _v2().parseIncludeMembership(raw);
  _v2().parseIncludeEmbeddingModel(raw);
  _v2().parseIncludeHeldVector(raw);
  return raw;
}

function _v2VectorBoolKeys() {
  const v2 = _v2();
  return [
    [V2_VECTOR_MEMBERSHIP_KEY, v2.invalidIncludeMembershipError],
    [v2.INCLUDE_EMBEDDING_MODEL_KEY, v2.invalidIncludeEmbeddingModelError],
    [V2_VECTOR_HELD_VECTOR_KEY, v2.invalidIncludeHeldVectorError],
  ];
}

function _v2() {
  return require('../brain/brain-sync-v2');
}

// The X-CTM-Memory-Sync-Home claim, read from the RAW header. An omitted header makes no
// claim; a PRESENT header is validated as sent — an empty or whitespace-padded value is the coded
// 400, never normalized into a valid id. The caller validates before the body is read and before
// the owner is asked to apply anything, so a bad claim can never reach a transaction.
function _v2MemoryHomeClaim(req) {
  const headers = (req && req.headers) || {};
  if (!Object.prototype.hasOwnProperty.call(headers, 'x-ctm-memory-sync-home')) return '';
  const raw = headers['x-ctm-memory-sync-home'];
  if (typeof raw !== 'string' || raw === '') {
    throw _v2().invalidMemoryHomeError('home header must be a non-empty string');
  }
  return _v2().parseMemoryHome(raw) || '';
}

// The selector keys of a POST body, forwarded only when the caller actually sent them (an
// explicitly invalid value must reach the storage layer and be refused there, not be dropped).
function _v2PresentFields(body) {
  const out = {};
  for (const key of [...V2_SELECTOR_KEYS, V2_ACK_SELECTOR_KEY]) {
    if (Object.prototype.hasOwnProperty.call(body, key)) out[key] = body[key];
  }
  return out;
}

async function _handleV2Vector(req, res, url, env) {
  if (!_v2Gate(req, res, env)) return true;
  let options;
  try {
    options = _v2VectorSelector(url);
  } catch (err) {
    return _jsonResponse(res, { ok: false, error: err?.message || String(err) }, _v2ErrorStatus(err));
  }
  const result = await _v2OwnerCall(res, 'brainSyncV2Vector', [options]);
  if (result == null) return true;
  return _jsonResponse(res, { ok: true, ...result });
}

async function _handleV2Changes(req, res, url, env) {
  if (!_v2Gate(req, res, env)) return true;
  const body = await _v2Body(req, res, V2_MAX_BODY_BYTES);
  if (body == null) return true;
  const since = body.since && typeof body.since === 'object' && !Array.isArray(body.since) ? body.since : {};
  const result = await _v2OwnerCall(res, 'brainSyncV2Changes', [{ since, limit: body.limit, ..._v2PresentFields(body) }]);
  if (result == null) return true;
  // A node whose clock walk has not finished cannot answer a change feed — its
  // clocks are incomplete, so anything it shipped would be a lie. The peer retries.
  if (result.clockSeedDone === false) return _jsonResponse(res, { ok: false, error: 'clock_seed_pending' }, 409);
  return _jsonResponse(res, { ok: true, entries: result.entries, more: result.more });
}

async function _handleV2Apply(req, res, url, env) {
  if (!_v2Gate(req, res, env)) return true;
  // The home claim is validated from the raw header BEFORE the body is read and before
  // any owner call — a malformed present claim is a 400, an omitted one makes no claim.
  let memberOf;
  try {
    memberOf = _v2MemoryHomeClaim(req);
  } catch (err) {
    return _jsonResponse(res, { ok: false, error: err?.message || String(err) }, _v2ErrorStatus(err));
  }
  const body = await _v2Body(req, res, V2_MAX_BODY_BYTES);
  if (body == null) return true;
  const sourceInstanceId = _string(body.sourceInstanceId || body.source_instance_id, 160).trim();
  if (!sourceInstanceId) return _jsonResponse(res, { ok: false, error: 'sourceInstanceId_required' }, 400);
  const entries = Array.isArray(body.entries) ? body.entries : [];
  if (entries.length > V2_MAX_ENTRIES) return _jsonResponse(res, { ok: false, error: 'too_many_entries' }, 413);
  // Membership marker: the hub's round (via the member's CTM front) names itself in this header;
  // a Memda that has been synced BY a home is a member and stops running derived producers.
  const result = await _v2OwnerCall(res, 'brainSyncV2Apply', [{
    sourceInstanceId, entries, ...(memberOf ? { memberOf } : {}), ..._v2PresentFields(body),
  }]);
  if (result == null) return true;
  return _jsonResponse(res, { ok: true, ...result });
}

async function _handleV2MemberVector(req, res, url, env) {
  if (!_v2Gate(req, res, env)) return true;
  const body = await _v2Body(req, res, V2_MAX_BODY_BYTES);
  if (body == null) return true;
  const result = await _v2OwnerCall(res, 'brainSyncV2MemberVector', [{
    memberInstanceId: _string(body.memberInstanceId || body.member_instance_id, 160).trim(),
    vector: body.vector && typeof body.vector === 'object' && !Array.isArray(body.vector) ? body.vector : {},
  }]);
  if (result == null) return true;
  return _jsonResponse(res, { ok: true, ...result });
}

async function _handleV2Rehome(req, res, url, env) {
  if (!_v2Gate(req, res, env)) return true;
  const body = await _v2Body(req, res, V2_MAX_BODY_BYTES);
  if (body == null) return true;
  // The payload travels verbatim (no defaulting), exactly like the selector-bearing ops: an explicitly
  // invalid value must be refused by the storage layer's own validators, never normalized here.
  const payload = { homeInstanceId: body.homeInstanceId, revision: body.revision, role: body.role };
  try {
    const result = await callLocalBrain('brainSyncV2Rehome', [payload]);
    if (result == null) return _jsonResponse(res, { ok: false, error: 'brain_unavailable' }, 503);
    return _jsonResponse(res, { ok: true, ...result });
  } catch (err) {
    // A stale move carries the fact the caller must re-derive from — the revision this
    // node already holds — so the 409 is answered here instead of through the generic mapper.
    if (err?.code === 'BRAIN_REHOME_STALE') {
      return _jsonResponse(res, {
        ok: false, error: 'brain_rehome_stale', homeRevision: Number(err.homeRevision) || 0,
      }, 409);
    }
    return _jsonResponse(res, { ok: false, error: err?.message || String(err) }, _v2ErrorStatus(err));
  }
}

async function _handleV2PruneTombstones(req, res, url, env) {
  if (!_v2Gate(req, res, env)) return true;
  const body = await _v2Body(req, res, V2_MAX_BODY_BYTES);
  if (body == null) return true;
  const result = await _v2OwnerCall(res, 'brainSyncV2PruneTombstones', [{ rejoinAfterDays: body.rejoinAfterDays }]);
  if (result == null) return true;
  return _jsonResponse(res, { ok: true, ...result });
}

async function _handleV2Digest(req, res, url, env) {
  if (!_v2Gate(req, res, env)) return true;
  const table = _string(url?.searchParams?.get('table') || 'memories', 40).trim();
  const result = await _v2OwnerCall(res, 'brainSyncV2Digest', [{ table }]);
  if (result == null) return true;
  return _jsonResponse(res, { ok: true, ...result });
}

// The join trio. The home's snapshot runs where the backup API runs (the owner), and
// the member's import is only RECORDED here — the brain-join-import job drives the pages.
async function _handleV2JoinSnapshot(req, res, url, env) {
  if (!_v2Gate(req, res, env)) return true;
  // `{ fresh: true }` asks the home for a NEW snapshot instead of the one inside
  // the 6 h reuse window — the member could not resume it. An empty body (a v1 caller, or a home
  // that has nothing to retry) keeps today's reuse behavior.
  const body = await _v2Body(req, res, V2_MAX_BODY_BYTES);
  if (body == null) return true;
  const result = await _v2OwnerCall(res, 'brainSyncV2JoinSnapshot', [{ fresh: body.fresh === true }]);
  if (result == null) return true;
  return _jsonResponse(res, { ok: true, ...result });
}

// The member's join file must sit in CTM's inbox, and ONLY this process knows where
// that is — the owner worker's env is a whitelist that drops CTM_DATA_DIR. So the DAEMON
// resolves CTM's data dir here and hands the root down as `dataDir`; the owner process env is
// never widened, and the path check itself is unchanged.
function _joinImportOptions(body, env) {
  return {
    joinId: _string(body.joinId || body.join_id, 200).trim(),
    path: _string(body.path, 4096).trim(),
    sha256: _string(body.sha256, 128).trim(),
    homeInstanceId: _joinImportHome(body),
    dataDir: resolveCtmDataDir(env || process.env),
  };
}

// The join-import body's home claim. Both spellings stay supported, but neither may be
// used as a falsy FALLBACK for the other (that would erase a present-but-invalid value), and two
// present aliases that disagree are refused. The chosen raw value is validated as sent — never
// trimmed or truncated — and this runs before the owner is called.
function _joinImportHome(body) {
  const hasCamel = Object.prototype.hasOwnProperty.call(body, 'homeInstanceId');
  const hasSnake = Object.prototype.hasOwnProperty.call(body, 'home_instance_id');
  if (hasCamel && hasSnake && body.homeInstanceId !== body.home_instance_id) {
    throw _v2().invalidMemoryHomeError('homeInstanceId and home_instance_id disagree');
  }
  const raw = hasCamel ? body.homeInstanceId : (hasSnake ? body.home_instance_id : undefined);
  return _v2().parseMemoryHome(raw) || '';
}

async function _handleV2JoinImport(req, res, url, env) {
  if (!_v2Gate(req, res, env)) return true;
  const body = await _v2Body(req, res, V2_MAX_BODY_BYTES);
  if (body == null) return true;
  let result;
  try {
    result = await callLocalBrain('brainSyncV2JoinImport', [_joinImportOptions(body, env)]);
  } catch (err) {
    // A different join already in flight answers 409 with the id that holds it.
    if (err?.code === 'JOIN_IN_PROGRESS') {
      return _jsonResponse(res, { ok: false, error: 'join_in_progress', joinId: _string(err.joinId, 200) || null }, 409);
    }
    return _jsonResponse(res, { ok: false, error: err?.message || String(err) }, _v2ErrorStatus(err));
  }
  if (result == null) return _jsonResponse(res, { ok: false, error: 'brain_unavailable' }, 503);
  // 202: accepted and recorded, not yet imported (the job does the pages). A record
  // this call RESUMED at its stored cursor reports `resumed: true`, so the hub knows it is
  // continuing an existing import rather than starting a new one.
  return _jsonResponse(res, { ok: true, state: result.state, ...(result.resumed ? { resumed: true } : {}) }, 202);
}

async function _handleV2JoinStatus(req, res, url, env) {
  if (!_v2Gate(req, res, env)) return true;
  const result = await _v2OwnerCall(res, 'brainSyncV2JoinStatus', []);
  if (result == null) return true;
  return _jsonResponse(res, { ok: true, ...result });
}

function _v2Handler(route) {
  switch (route.op) {
    case 'brainSyncV2Vector': return _handleV2Vector;
    case 'brainSyncV2Changes': return _handleV2Changes;
    case 'brainSyncV2Apply': return _handleV2Apply;
    case 'brainSyncV2MemberVector': return _handleV2MemberVector;
    case 'brainSyncV2Rehome': return _handleV2Rehome;
    case 'brainSyncV2PruneTombstones': return _handleV2PruneTombstones;
    case 'brainSyncV2Digest': return _handleV2Digest;
    case 'brainSyncV2JoinSnapshot': return _handleV2JoinSnapshot;
    case 'brainSyncV2JoinImport': return _handleV2JoinImport;
    case 'brainSyncV2JoinStatus': return _handleV2JoinStatus;
    default: return null;
  }
}

// Returns false when the path is not ours (api-memda's routeMemdaApi uses that to
// keep dispatching); returns true once it has written the response.
function handleSyncApi(req, res, url, deps = {}) {
  const pathname = _string(url?.pathname, 200);
  const route = _v2Route(pathname);
  // Migration 105: only the v2 feed is routed here any more; anything else is not ours.
  if (!route) return false;
  const env = deps.env || process.env;
  const method = _string(req?.method, 10).toUpperCase();
  if (method !== route.method) return _jsonResponse(res, { ok: false, error: 'method_not_allowed' }, 405);
  const handler = _v2Handler(route);
  const promise = handler(req, res, url, env);
  promise.catch((err) => {
    // REPORT: the handler already answered; a late rejection is logged, not swallowed, and
    // must not take the daemon down.
    try {
      if (!res.headersSent) _jsonResponse(res, { ok: false, error: err?.message || String(err) }, 500);
      else console.warn(`[sync-api] late v2 handler failure: ${err?.message || err}`);
    } catch {
      /* expected: the socket is already gone — there is nothing left to answer */
    }
  });
  return true;
}

module.exports = {
  V2_ROUTE_SPECS,
  handleSyncApi,
  handlesSyncPath,
  authorizeV2Request,
  brainSyncEnabled,
  callLocalBrain,
  _setSyncBrainForTests,
  _setOwnerClientForTests,
  _joinImportOptions,
};
