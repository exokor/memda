'use strict';

// The CTM half of the narrow shared-memory-home read-through:
// CTM is the SOLE remote
// credential holder and router — Memda never reads a roster, never dials a peer and never sees a
// peer secret.
//
//   Memda (member) --POST /api/population/read--> its LOCAL CTM
//     local CTM is the primary  -> POST /api/memda/mcp/population-read (co-located Memda)
//     local CTM is not primary  -> GET <primary>/api/instance/manifest, then ONE POST to the SAME
//                                  base (the EXACT pinned primary, with this box's peer credential)
//
// WHAT THIS MODULE IS NOT. No ambient poll, no timer, no roster read on the request path, no
// whole-brain copy, no election, no home migration and no local-complete fallback: an unconfigured
// box answers a NAMED setup-required, and a box whose primary is unreachable answers a NAMED
// partial — it never quietly reads its own (possibly empty, possibly stale) storage as if it were
// the home. There is no `ask_memda`, no `memda_lookup_context`, no `hub_*`, no notes, no raw SQL and
// no generic "call this method" pass-through: the operation vocabulary below is CLOSED and every
// payload is a fixed projection, refused BEFORE any network or storage dispatch.
//
// IDENTITY IS NEVER A BODY FIELD. `req.ctmAuth` is the only identity source: a local caller must be
// an authenticated, provably on-box, NON-peer principal (packages/shared/request-provenance.js's
// `isLoopbackRequest`, never `auth.isLoopback` alone and never a header/body claim), and a remote
// caller must present an authenticated peer id of the exact strict shape that ALSO carries this
// box's CURRENT pool secret and resolves to a known, enabled, registered member of the pool this box
// holds. A reach grant is refused outright: the read path is never reachable through a link.

const crypto = require('node:crypto');
const { storedAssignmentDigest } = require('./population-contract');
// `dialCandidates()` returns machine ROW urls — an SSH-forward row
// (`http://<name>.localhost:<port>`) listens on this host's 127.0.0.1 but its name does not resolve
// on macOS (measured ENOTFOUND), so both the identity probe and the read POST are dialled on
// loopback. Same rewrite as the three other choke points; a pure leaf, so this edge adds no cycle.
const { loopbackDialUrl } = require('./loopback-dial');
// The LINK transport. A box
// cannot dial its hub (the hub dials boxes), so the forward below asks the hub over the hub-bridge
// CONTROL link it already holds — lib/hub-bridge-box.js, installed into the (dependency-free) link
// module below. The link module is also the hub-side op registration, so its own file requires
// nothing and this file keeps the require graph it had.
const populationLink = require('./hub-bridge-population-ops');
// The MEMBER
// half — the member read and the fan-out — lives in its own module, because this file reached its size
// cap. That module requires nothing from this one, so the two can never form a require cycle.
const memberRead = require('./population-member-read');

const WIRE_VERSION = 1;
const READ_PATH = '/api/population/read';
const MEMDA_READ_PATH = '/api/memda/mcp/population-read';
const MANIFEST_PATH = '/api/instance/manifest';
// One whole-request deadline (headers AND body) and the same bounds the home side enforces.
const READ_DEADLINE_MS = 15000;
const REQUEST_MAX_BYTES = 64 * 1024;
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const MANIFEST_MAX_BYTES = 64 * 1024;
// A row may carry up to three dial URLs; only the GET identity probe is ever repeated.
const MAX_URL_CANDIDATES = 3;
// The helper's own bounds, independent of any peer: 16 reads in flight overall, 4 per source.
const MAX_INFLIGHT = 16;
const MAX_INFLIGHT_PER_SOURCE = 4;
// Non-empty, at most 160 chars, no whitespace at all (the strict id rule the rest of the population
// family uses — a padded id is refused, never trimmed into a different machine).
const ID_RE = /^\S{1,160}$/;

// THE CLOSED VOCABULARY. Deliberately a mirror of the home dispatcher's tables (the wire contract is
// ONE contract), but never a pass-through: every name is checked here too, so an unknown operation,
// tool or method costs no network round trip and no storage read.
const POPULATION_READ_OPERATIONS = Object.freeze([
  'memory.search',
  'context.entities',
  'context.knowledge',
  'basic.tool',
  'brain.read',
  'api.read',
  // The routing-EVIDENCE read —
  // the studies/labels/measurements. CTM's own core data like the ledger's, so it is served the
  // same way and is fan-out-only too; inserted before the pinned recall/read tail.
  'routing_measurements.list',
  // The lane-outcome LEDGER's one closed READ.
  // The rows live in CTM's OWN core database (`program_lane_outcomes`), never in a Memda brain, so this
  // op is served by CTM (lib/population-member-read.js) on the member/fan-out path and never dials a
  // home dispatcher. Read-only: the projection is the table's own columns, the payload is `{since,limit}`
  // and nothing here can name a write, a query or an ordering.
  'lane_outcomes.list',
  // The per-prompt hook recall's own
  // path — `memda_memory_recall` / `memda_memory_read` — read through with an EXPLICIT scope the BOX
  // resolved (its own CTM proved the caller) and never a re-derived identity on the home.
  'agent_memory.recall',
  'agent_memory.read',
]);
const REMOTE_BASIC_TOOLS = Object.freeze([
  'entity_search',
  'entity_graph',
  'knowledge_query',
  'knowledge_timeline',
  'list_people',
  'memda_user_profile',
  // The three remaining local-only READ surfaces, routed by the SAME `basic.tool`
  // projection — no new dispatch shape, no write verb, no scope/identity field on the wire.
  'memda_diary_read',
  'memda_writing_pack',
  'get_brief',
]);
const BRAIN_READ_METHODS = Object.freeze([
  'listPeople',
  'findEntity',
  'findEntityFuzzy',
  'listEntities',
  'getEntityGraph',
  'searchKnowledge',
  'findKnowledge',
  'getKnowledgeTimeline',
  'resolvePersonIdentities',
]);
const API_READ_OPERATIONS = Object.freeze(['chatSearchMemories', 'planEntityLinks', 'people']);
// The two CTM-SERVED reads — the lane-outcome ledger (`program_lane_outcomes`)
// and the routing evidence (the three routing tables). Both are this machine's own core data, served from CTM's
// core database and sharing ONE set, so no validator can admit one and refuse the other.
const LEDGER_OP = 'lane_outcomes.list';
const MEASUREMENTS_OP = 'routing_measurements.list';
const CORE_READ_OPERATION_SET = new Set([LEDGER_OP, MEASUREMENTS_OP]);
// The CTM-served ops' page ceiling (`limit?: int ≤ 5000`). Enforced HERE, before any storage read.
const LEDGER_LIMIT_MAX = 5000;
// The FIXED projection: exactly the `program_lane_outcomes` columns, spelled once so no caller
// can widen it into a `SELECT *` or steer the column order. `machine_id` is part of the table (each
// row already names the box that ended the lane), so the fan-out's reader always learns which box a
// row came from without a second field on the wire.
const { ledgerProjection } = require('./ledger-projection');
const LEDGER_COLUMNS = Object.freeze([
  'ticket_id', 'machine_id', 'role', 'harness', 'model', 'route', 'lane_class', 'work_shape',
  'needs_declared', 'needs_observed', 'label', 'failure_codes', 'drop_cause', 'model_history',
  'rule_ids', 'choice_source', 'counts_json', 'ended_at', 'computed_at', 'settled',
  // v89 policy columns (lib/migrations/v89-lane-outcome-policy-columns.js).
  'nature', 'risk', 'cell', 'pair_key', 'lead_role', 'takeover_trigger', 'review_rounds', 'escapes_7d',
  'cost_usd_total', 'cost_usd_strong', 'cost_usd_economy',
]);
// The EXACT envelope. Any other top-level key — an actor, a home, a token, a write verb, a scope, a
// bypass flag — is refused before anything is forwarded.
const ENVELOPE_FIELDS = Object.freeze(['v', 'operation', 'payload', 'assignmentDigest', 'targetInstanceId']);
// Keys that may never appear INSIDE a payload value: they are the shapes that would turn a closed
// read into an arbitrary dispatch, a permission grant or a request-context bypass.
const FORBIDDEN_FIELDS = Object.freeze([
  'url', 'urls', 'headers', 'authorization', 'token', 'secret', 'tool', 'tools', 'sql',
  'write', 'mutate', 'create', 'remember', 'forget', 'ask_memda', 'notes', 'hub', 'hubs',
  'instanceId', 'home', 'actor', 'owner', 'principal', 'trust', 'scope', 'scopes',
  'permissions', 'bypass', 'internal', 'plugins', 'context', 'populationHomeRead',
]);
// A DISPATCH key is only ever legitimate at the payload's TOP level, where the per-operation
// projection above names it (`brain.read`'s `method`, `api.read`'s `operation`, `basic.tool`'s
// `name`/`args`). The same name NESTED inside a filter, an args list or a position arg is an attempt
// to smuggle a second dispatch past the closed surface (`filters.method`, `args[0].operation`), so it
// is refused as a forbidden field wherever it is not the projected top-level key.
const NESTED_DISPATCH_FIELDS = Object.freeze(['operation', 'method', 'args', 'tool', 'tools', 'sql']);
// The per-operation CLOSED projection (the home dispatcher's own PAYLOAD_KEYS, mirrored).
const PAYLOAD_KEYS = Object.freeze({
  'memory.search': Object.freeze(['query', 'limit', 'filters', 'hybrid', 'terms', 'embeddingTimeoutMs']),
  'context.entities': Object.freeze(['name', 'limit']),
  'context.knowledge': Object.freeze(['query', 'limit']),
  'basic.tool': Object.freeze(['name', 'args']),
  'brain.read': Object.freeze(['method', 'args']),
  'api.read': Object.freeze(['operation', 'payload']),
  // The ledger read carries exactly two
  // optional NARROWING fields — `since` (an ISO timestamp floor on `ended_at`) and `limit` (an integer
  // page size, ≤ LEDGER_LIMIT_MAX). Every other key is refused here, before dispatch.
  'lane_outcomes.list': Object.freeze(['since', 'limit']),
  // The routing-evidence read's own narrowing axes (the store's reader
  // arguments) plus the same bounded page; every other key is refused here, before the read.
  'routing_measurements.list': Object.freeze(['role', 'job', 'condition_key', 'limit']),
  // The recall/read operations carry the BOX-resolved scope explicitly. The
  // names are deliberate — `session_id` / `repository_id` / `allow_global`, never `session`, `scope`
  // or `owner`, which the FORBIDDEN list above refuses by design (there is no identity field a caller
  // could use to widen their reach, and no `native_memory`: a trusted native binding is a LOCAL
  // checkout proof and never travels on this wire).
  // `type` is the OPTIONAL closed knowledge-type filter of a
  // recall, mirrored from the home dispatcher (tests-integration/population-readthrough-vocabulary.test.js
  // asserts the two lists are the same list). It names a knowledge type, never a scope, so it can only
  // NARROW what the proved caller already reaches.
  'agent_memory.recall': Object.freeze(['query', 'limit', 'session_id', 'repository_id', 'memory_repository_id', 'allow_global', 'type']),
  'agent_memory.read': Object.freeze(['id', 'session_id', 'repository_id', 'allow_global']),
});
// The mirror of the home dispatcher's one SHAPE-checked payload value — the
// caller's PORTABLE repository identity (`memory-repository:v1:<64 hex>`). A malformed id is
// refused HERE, before the network, with the same rule the home applies on arrival.
const PORTABLE_REPOSITORY_ID = /^memory-repository:v1:[0-9a-f]{64}$/;
const OPERATION_SET = new Set(POPULATION_READ_OPERATIONS);
const BASIC_TOOL_SET = new Set(REMOTE_BASIC_TOOLS);
const BRAIN_READ_METHOD_SET = new Set(BRAIN_READ_METHODS);
const API_READ_OPERATION_SET = new Set(API_READ_OPERATIONS);
const COORDINATOR_STATES = Object.freeze(['promoting', 'ready', 'degraded']);

// The envelope a `scope:'members'` request may carry: the ordinary envelope plus the two fan-out
// fields (lib/population-member-read.js owns those two names and this
// module composes them, so the fan-out envelope has ONE definition). Every OTHER path (the home read,
// the member read over the link) keeps `ENVELOPE_FIELDS` byte for byte, so `scope`/`deadlineMs` can
// never ride into a read that does not fan out.
const FANOUT_ENVELOPE_FIELDS = Object.freeze([...ENVELOPE_FIELDS, ...memberRead.FANOUT_EXTRA_FIELDS]);
// The envelope the LEDGER op travels in — the ordinary envelope plus `scope`, which
// must be exactly `'members'` (enforced in validateRequest below). The op is fan-out-only: its rows
// live in CTM's own core database, so the one path that serves it is the fan-out (whose per-member leg
// is the same envelope), and a plain home read — which no `scope` accompanies — is refused by name
// rather than forwarded to a home dispatcher that has no ledger handler.
const LEDGER_SCOPE = 'members';
const LEDGER_ENVELOPE_FIELDS = Object.freeze([...ENVELOPE_FIELDS, 'scope']);
// The caller class a LINK-delivered read carries. It is produced ONLY from this
// module's own `LINK_CALLER_TEMPLATE` — the hub-bridge dispatcher hands the op the machine id it
// pinned when the box connected (lib/hub-bridge.js `handleRequest` → `callCtx.machineInstanceId`), and
// the op fills that id into the template and nothing else. Nothing on the wire can spell this source:
// a `ctmAuth` is minted by the transport layer, and no HTTP credential path ever answers it.
const LINK_PEER_SOURCE = 'hub-bridge-link';
const PEER_SOURCES = new Set(['machine-pool', 'sync', 'peer-control', 'sync-peer-token', LINK_PEER_SOURCE]);

// Business code -> HTTP status. This module owns the whole path, so a refusal is always a NAMED code
// with one of these statuses (never an internal message, a URL, a token or a stack).
const BUSINESS_STATUS = Object.freeze({
  unauthorized: 401,
  population_read_request_invalid: 400,
  population_read_payload_invalid: 400,
  population_read_unsupported_version: 400,
  population_read_operation_not_allowed: 400,
  population_read_tool_not_allowed: 400,
  population_read_method_not_allowed: 400,
  population_read_forbidden_field: 400,
  population_read_target_mismatch: 400,
  // The lane-outcome ledger op is a FAN-OUT-only read. Its own wire carries
  // `scope:'members'` on BOTH the fan-out envelope and the per-member leg; a read that names the op
  // WITHOUT that scope (the home/plain path, whose home dispatcher has no ledger handler) is refused
  // here, by name, before dispatch — never forwarded and then refused downstream.
  population_read_scope_required: 400,
  population_read_loopback_required: 403,
  population_read_peer_required: 403,
  // Only a caller proven to be ON this machine may fan out. A peer asking for
  // `scope:'members'` is refused by name, so a member read can never chain into a second fan-out.
  population_read_fanout_local_only: 403,
  population_read_secret_stale: 403,
  population_read_source_unknown: 403,
  population_read_reach_forbidden: 403,
  population_read_not_primary: 403,
  population_read_assignment_mismatch: 409,
  population_read_home_mismatch: 409,
  population_read_role_unavailable: 409,
  population_read_target_changed: 409,
  population_setup_required: 409,
  population_read_request_too_large: 413,
  population_read_response_too_large: 413,
  // The home dispatcher's own spellings, so a refusal passed through verbatim keeps its status.
  population_read_result_too_large: 413,
  population_read_home_unavailable: 503,
  population_read_primary_missing: 503,
  population_read_unavailable: 503,
  population_read_timeout: 503,
  population_read_aborted: 503,
  population_read_transport_unavailable: 503,
  population_read_failed: 502,
});

function statusForCode(code) {
  return BUSINESS_STATUS[String(code || '')] || 500;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The closed shape of the diagnostic sub-code: a short, stable `[a-z0-9_]` token (≤64 chars).
 * It names WHY a `population_read_failed` was emitted, so a box can tell the eight sites apart.
 */
const CAUSE_RE = /^[a-z0-9_]{1,64}$/;

/**
 * A refusal: the NAMED business code plus, at most, one closed value a caller can act on.
 *
 * INSTRUMENTATION ONLY. When the caller passes `extra.cause` (a `[a-z0-9_]`
 * token) and/or `extra.upstreamStatus` (an integer), they are copied onto the body so the box can see
 * WHICH refusal fired and what the upstream hop answered with. Neither changes the top-level `code`,
 * the status, nor which requests succeed — the field set beyond `{ok, code, partial}` is unchanged.
 */
function refuse(code, extra = {}) {
  const status = statusForCode(code);
  const body = { ok: false, code: String(code), partial: true };
  for (const field of ['field', 'operation', 'tool', 'method', 'instanceId']) {
    const value = extra[field];
    if (typeof value === 'string' && value) body[field] = value.slice(0, 160);
  }
  if (typeof extra.cause === 'string' && CAUSE_RE.test(extra.cause)) body.cause = extra.cause;
  if (Number.isInteger(extra.upstreamStatus)) body.upstreamStatus = extra.upstreamStatus;
  return { status, body };
}

function ok(payload) {
  return { status: 200, body: { ok: true, ...payload } };
}

/**
 * A refusal the PINNED PRIMARY sent us. Only a KNOWN business code is propagated — with its own
 * status, so a 409 role/home and a 413 result-cap keep their meaning — and only through `refuse`'s
 * closed field set: an unknown code, a missing code or any other upstream body shape is sanitized to
 * the generic named refusal. A raw upstream body is never echoed and a result is never fabricated.
 *
 * The upstream refusal's own DIAGNOSTIC detail (`cause` sub-code, `upstreamStatus`) is carried
 * across the hop too — otherwise a refusal that ORIGINATED at the home would reach the box stripped of
 * the very sub-code this module exists to expose. Additive: it never changes the propagated `code`/status,
 * and `refuse` itself rejects anything outside the closed cause shape.
 */
function propagatedRefusal(json) {
  const code = json && typeof json.code === 'string' ? json.code : '';
  if (!code || !Object.prototype.hasOwnProperty.call(BUSINESS_STATUS, code)) return null;
  const extra = {};
  for (const field of ['field', 'operation', 'tool', 'method', 'instanceId']) {
    if (typeof json[field] === 'string' && json[field]) extra[field] = json[field];
  }
  for (const field of ['cause', 'upstreamStatus']) {
    if (json[field] !== undefined) extra[field] = json[field];
  }
  return refuse(code, extra);
}

/**
 * A SUCCESS from the pinned primary is only accepted when it answers for THIS request: the exact
 * assignment digest this box pinned (non-empty) AND the exact operation asked for. A primary that
 * answers for another assignment or another operation is a named refusal — its result is never
 * relabelled as ours — so a stale home can never publish a result under the current digest.
 */
function validateUpstreamSuccess(json, validated, resolved) {
  const digest = typeof json.assignmentDigest === 'string' ? json.assignmentDigest : '';
  if (!digest) return refuse('population_read_failed', { cause: 'upstream_missing_digest' });
  if (digest !== resolved.digest) return refuse('population_read_assignment_mismatch');
  const operation = typeof json.operation === 'string' ? json.operation : '';
  if (operation !== validated.operation) return refuse('population_read_failed', { cause: 'upstream_operation_mismatch' });
  return null;
}

function combineSignals(signals) {
  const list = signals.filter((signal) => signal && typeof signal.addEventListener === 'function');
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const controller = new AbortController();
  for (const signal of list) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/** ONE deadline for the WHOLE request: headers AND body. */
function deadlineSignal(budgetMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try {
      controller.abort(new Error('population_read_deadline'));
    } catch {
      /* expected: an already-aborted controller ignores a second abort */
    }
  }, Math.max(1, Math.floor(budgetMs)));
  return {
    signal: controller.signal,
    timedOut: () => controller.signal.aborted,
    dispose: () => {
      try {
        clearTimeout(timer);
      } catch {
        /* expected: nothing to clear */
      }
    },
  };
}

function parseJsonText(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null; // expected: a non-JSON body is a refusal, never a fabricated success
  }
}

/** A response body read with a hard byte cap, streaming and CANCELLED the moment the cap is passed. */
async function readCappedJson(response, maxBytes) {
  const body = response && response.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false, code: 'population_read_response_too_large' };
    return { ok: true, json: parseJsonText(text) };
  }
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value ? value.byteLength : 0;
    if (size > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        /* expected: the reader may already be torn down by the abort we just decided on */
      }
      return { ok: false, code: 'population_read_response_too_large' };
    }
    if (value) chunks.push(Buffer.from(value));
  }
  return { ok: true, json: parseJsonText(Buffer.concat(chunks).toString('utf8')) };
}

/* ----------------------------------------------------------------------------------------------
 * PURE WIRE VALIDATION AND IDENTITY PREDICATES. Each of these takes its own arguments and reads only
 * module constants — the closed field/operation vocabularies, the id shape, the wire version — and
 * never a readthrough instance's dependency object, in-flight count or coalescing map. They therefore
 * live at module scope, shared by every instance, and are pure: the same arguments always give the
 * same verdict, and none of them reaches Memda, the network or the clock.
 * -------------------------------------------------------------------------------------------- */

function hasPeerControl(auth) {
  const scopes = auth && auth.scopes;
  if (scopes instanceof Set) return scopes.has('peer-control');
  if (Array.isArray(scopes)) return scopes.includes('peer-control');
  return false;
}

/**
 * The ONE caller shape a LINK-delivered read carries — this machine's OWN
 * authenticated peer identity, the id the hub pinned when the box connected. It is frozen DATA, so
 * the hub-side op (lib/hub-bridge-population-ops.js) fills in the link id and cannot invent a caller
 * class of its own: the two ends of the lane share this single definition. A loopback flag is
 * deliberately FALSE: what this caller proves is the LINK, not a socket on this machine, and nothing
 * downstream may read it as an on-box principal. `peerInstanceId` is filled from the link, never from
 * a body — `classifyCaller` re-runs the id shape, the peer-control capability and the known+enabled
 * registry-row check on it.
 */
const LINK_CALLER_TEMPLATE = Object.freeze({
  headers: Object.freeze({}),
  ctmAuth: Object.freeze({
    authenticated: true,
    isLoopback: false,
    source: LINK_PEER_SOURCE,
    peerInstanceId: '',
    scopes: Object.freeze(['peer-control', 'read']),
  }),
});

/**
 * May a DIRECT dial use this
 * registry row? Only a row the hub's own probe did not record as anything other than `reachable`
 * (lib/machine-registry.js owns `health`), so the observed box-a case — a hub-row at `health unknown`
 * whose TCP address the network refuses — is not dialled at all, and the read answers a typed refusal
 * instead of spending the whole deadline on it. A row carrying no health field at all (a legacy row,
 * or a hand-built test double) is dialled exactly as before: this gate stops a dial to an address
 * recorded NOT reachable, and never invents the absence of a probe.
 */
function rowProbedDialable(row) {
  const health = row && typeof row.health === 'string' ? row.health : '';
  return !health || health === 'reachable';
}

/**
 * The home's OWN `brain_vv` position (`home_position`) a successful read answer
 * carries. Its shape is fixed — a plain object `{ origin, seq }` where `origin` is the same
 * 1..160-char non-whitespace id shape every instance id obeys (`ID_RE`) and `seq` is a non-negative
 * safe integer. Anything else (missing, another type, a padded origin, an unproven seq) is `null`:
 * the box's `home_position_last_seen` stays null rather than recording a position never proven.
 */
function readHomePosition(json) {
  const value = isPlainObject(json) ? json.home_position : null;
  if (!isPlainObject(value)) return null;
  if (typeof value.origin !== 'string' || !ID_RE.test(value.origin)) return null;
  if (!Number.isSafeInteger(value.seq) || value.seq < 0) return null;
  return { origin: value.origin, seq: value.seq };
}

/**
 * The ONE reading of a HOME answer — over the link and over the direct dial alike, so a box can never
 * be served a different contract on one transport than on the other. `json` is the primary's OWN
 * response body (the read-through's `serveLocally`/`handleRead` produce it): a refusal is passed
 * through verbatim (a KNOWN business code keeps its status), and a success is only accepted when it
 * answers for THIS request's assignment digest and operation.
 */
function interpretHomeBody(json, validated, resolved) {
  if (!isPlainObject(json)) return refuse('population_read_unavailable');
  // EVERY non-redirect answer is read — a 4xx/5xx status is not a reason to throw away the named
  // refusal the primary sent inside it.
  if (json.ok !== true) {
    return propagatedRefusal(json) || refuse('population_read_unavailable');
  }
  const mismatch = validateUpstreamSuccess(json, validated, resolved);
  if (mismatch) return mismatch;
  return ok({
    operation: validated.operation,
    result: json.result === undefined ? null : json.result,
    assignmentDigest: resolved.digest,
    // Carry the home's own position through (CTM used to drop it, so the box's
    // `home_position_last_seen` stayed null in production). Validated, else null.
    home_position: readHomePosition(json),
    provenance: { source: 'population-primary', instanceId: resolved.primaryId, coverage: 'shared-storage' },
  });
}

/* ----------------------------------------------------------------------------------------------
 * 2. Wire validation — the closed operation surface, checked BEFORE any dispatch
 * -------------------------------------------------------------------------------------------- */

function checkForbiddenKeys(value, depth = 0) {
  if (depth > 2) return '';
  // An ARRAY argument list (brain.read / api.read carry positional args) is walked element by
  // element at the same depth, so a `bypass`/`owner`/`context` key cannot ride in behind a list.
  if (Array.isArray(value)) {
    for (const entry of value) {
      const nested = checkForbiddenKeys(entry, depth);
      if (nested) return nested;
    }
    return '';
  }
  if (!isPlainObject(value)) return '';
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_FIELDS.includes(key)) return key;
    // `depth` is at least 1 for every value reached from the payload's own keys (validateRequest
    // seeds the walk with 1), so a dispatch key here is NESTED by construction: `filters.method`,
    // `args[0].operation` and friends. The projected top-level key itself is never walked.
    if (depth >= 1 && NESTED_DISPATCH_FIELDS.includes(key)) return key;
    const nested = checkForbiddenKeys(value[key], depth + 1);
    if (nested) return nested;
  }
  return '';
}

/**
 * Validate the wire envelope into `{v, operation, payload}` — or a NAMED refusal. Every check runs
 * on the ORIGINAL value (nothing is trimmed, coerced or copied into a different operation), and
 * nothing here ever reaches Memda or the network.
 *
 * `options.fanout === true` is the ONE caller that may carry the two extra fields —
 * `scope` (which must be exactly `'members'`) and `deadlineMs` — and is used by `handleMemberFanout`
 * alone. Every other caller keeps the exact envelope it always had, so neither field can ever be
 * smuggled into a home read or a member read over the link.
 */
function validateRequest(body, options = {}) {
  const fanout = isPlainObject(options) && options.fanout === true;
  if (!isPlainObject(body)) return { ok: false, ...refuse('population_read_request_invalid') };
  if (Number(body.v) !== WIRE_VERSION) return { ok: false, ...refuse('population_read_unsupported_version') };
  const operation = typeof body.operation === 'string' ? body.operation : '';
  // A CTM-SERVED op is fan-out-only, so its envelope carries `scope`; every other
  // plain read (the home read, and a member read of any OTHER op) keeps `ENVELOPE_FIELDS` byte for byte,
  // so `scope`/`deadlineMs` can never ride into a read that does not fan out.
  const envelopeFields = fanout ? FANOUT_ENVELOPE_FIELDS : (CORE_READ_OPERATION_SET.has(operation) ? LEDGER_ENVELOPE_FIELDS : ENVELOPE_FIELDS);
  for (const key of Object.keys(body)) {
    if (!envelopeFields.includes(key)) return { ok: false, ...refuse('population_read_forbidden_field', { field: key }) };
  }
  if (fanout && body.scope !== 'members') return { ok: false, ...refuse('population_read_request_invalid', { field: 'scope' }) };
  if (!OPERATION_SET.has(operation)) return { ok: false, ...refuse('population_read_operation_not_allowed', { operation }) };
  const payload = body.payload === undefined ? {} : body.payload;
  if (!isPlainObject(payload)) return { ok: false, ...refuse('population_read_payload_invalid') };
  const allowed = PAYLOAD_KEYS[operation] || [];
  for (const key of Object.keys(payload)) {
    if (!allowed.includes(key)) return { ok: false, ...refuse('population_read_forbidden_field', { field: key }) };
    const nested = checkForbiddenKeys(payload[key], 1);
    if (nested) return { ok: false, ...refuse('population_read_forbidden_field', { field: nested }) };
  }
  if (operation === 'basic.tool') {
    const name = typeof payload.name === 'string' ? payload.name : '';
    if (!BASIC_TOOL_SET.has(name)) return { ok: false, ...refuse('population_read_tool_not_allowed', { tool: name }) };
    if (payload.args !== undefined && !isPlainObject(payload.args)) return { ok: false, ...refuse('population_read_payload_invalid') };
  }
  if (operation === 'brain.read') {
    const method = typeof payload.method === 'string' ? payload.method : '';
    if (!BRAIN_READ_METHOD_SET.has(method)) return { ok: false, ...refuse('population_read_method_not_allowed', { method }) };
    if (payload.args !== undefined && !Array.isArray(payload.args)) return { ok: false, ...refuse('population_read_payload_invalid') };
  }
  if (operation === 'api.read') {
    const inner = typeof payload.operation === 'string' ? payload.operation : '';
    if (!API_READ_OPERATION_SET.has(inner)) return { ok: false, ...refuse('population_read_operation_not_allowed', { operation: inner }) };
    if (payload.payload !== undefined && !isPlainObject(payload.payload)) return { ok: false, ...refuse('population_read_payload_invalid') };
  }
  if (CORE_READ_OPERATION_SET.has(operation)) {
    // A CTM-served read's optional narrowing fields. The LEDGER narrows by `since`
    // (an ISO-8601 floor on `ended_at`); both take `limit`, a bounded page on the ONE core-read ceiling.
    // Anything else — an offset, an order, a column, a WHERE — is refused by the PAYLOAD_KEYS projection
    // above, and a malformed value by NAME, before this block is reached.
    if (operation === LEDGER_OP && payload.since !== undefined && payload.since !== null
        && !(typeof payload.since === 'string' && payload.since.length > 0 && payload.since.length <= 64 && Number.isFinite(Date.parse(payload.since)))) {
      return { ok: false, ...refuse('population_read_payload_invalid', { field: 'since' }) };
    }
    if (payload.limit !== undefined && payload.limit !== null
        && !(Number.isInteger(payload.limit) && payload.limit >= 1 && payload.limit <= LEDGER_LIMIT_MAX)) {
      return { ok: false, ...refuse('population_read_payload_invalid', { field: 'limit' }) };
    }
    // The routing-evidence read's own narrowing axes are bounded strings; an absent/null axis is "no
    // narrowing". A malformed value is named HERE, never silently dropped by the reader. (A ledger body
    // cannot carry these keys, so this runs as a no-op for it.)
    for (const field of ['role', 'job', 'condition_key']) {
      const value = payload[field];
      if (value === undefined || value === null) continue;
      if (!(typeof value === 'string' && value.length > 0 && value.length <= 200)) {
        return { ok: false, ...refuse('population_read_payload_invalid', { field }) };
      }
    }
    // Fan-out-only: neither op has a home dispatcher (their rows are CTM's own core database), so a body
    // without `scope:'members'` is refused HERE, by name, before dispatch — never forwarded to the
    // co-located Memda and refused there.
    if (body.scope !== LEDGER_SCOPE) return { ok: false, ...refuse('population_read_scope_required', { operation }) };
  }
  // The recall/read operations carry an EXPLICIT, already-resolved scope. The session
  // id is the one field that is never optional — without it the home would have to trust an absence,
  // so it is refused HERE, before the network and before any storage read. `repository_id` is either
  // absent/null (a session-only reader) or a plain string; `allow_global` is a strict boolean.
  if (operation === 'agent_memory.recall' || operation === 'agent_memory.read') {
    const sessionId = typeof payload.session_id === 'string' ? payload.session_id : '';
    if (!sessionId || sessionId.length > 160) return { ok: false, ...refuse('population_read_payload_invalid', { field: 'session_id' }) };
    if (payload.repository_id !== undefined && payload.repository_id !== null && typeof payload.repository_id !== 'string') {
      return { ok: false, ...refuse('population_read_payload_invalid', { field: 'repository_id' }) };
    }
    if (payload.allow_global !== undefined && typeof payload.allow_global !== 'boolean') {
      return { ok: false, ...refuse('population_read_payload_invalid', { field: 'allow_global' }) };
    }
    // The portable identity is the one value whose SHAPE is part of the contract —
    // absent/null (a machine with no portable registration) or `memory-repository:v1:<64 hex>`.
    if (payload.memory_repository_id !== undefined && payload.memory_repository_id !== null
        && !(typeof payload.memory_repository_id === 'string' && PORTABLE_REPOSITORY_ID.test(payload.memory_repository_id))) {
      return { ok: false, ...refuse('population_read_payload_invalid', { field: 'memory_repository_id' }) };
    }
    if (operation === 'agent_memory.read') {
      const id = typeof payload.id === 'string' ? payload.id : '';
      if (!id || id.length > 160) return { ok: false, ...refuse('population_read_payload_invalid', { field: 'id' }) };
    }
    // The OPTIONAL knowledge-type filter of a recall. This side bounds its SHAPE only
    // — the closed vocabulary belongs to the module that owns the rule store, and the box has already
    // validated the caller's argument against it (lib/agent-memory-tools.js#_resolveType) before this
    // request was ever built, so a malformed value here is a broken box, not a caller mistake. The home
    // re-checks the value against the same closed set and refuses an unknown one before any handler runs.
    if (operation === 'agent_memory.recall' && payload.type !== undefined && payload.type !== null
        && !(typeof payload.type === 'string' && payload.type.length > 0 && payload.type.length <= 32)) {
      return { ok: false, ...refuse('population_read_payload_invalid', { field: 'type' }) };
    }
  }
  let size = 0;
  try {
    size = Buffer.byteLength(JSON.stringify({ v: WIRE_VERSION, operation, payload }), 'utf8');
  } catch {
    return { ok: false, ...refuse('population_read_payload_invalid') };
  }
  if (size > REQUEST_MAX_BYTES) return { ok: false, ...refuse('population_read_request_too_large') };
  return { ok: true, operation, payload };
}

/**
 * The exact digest + target the CALLER pinned, validated on their ORIGINAL types against the
 * CURRENT cached configuration: a stale digest or a target that is not this pool's primary is a
 * named refusal, never a redirect to another home.
 */
function validatePinned(body, resolved) {
  const digest = typeof body.assignmentDigest === 'string' ? body.assignmentDigest : '';
  if (digest !== resolved.digest) return { ok: false, ...refuse('population_read_assignment_mismatch') };
  const target = typeof body.targetInstanceId === 'string' ? body.targetInstanceId : '';
  if (target !== resolved.primaryId) return { ok: false, ...refuse('population_read_target_mismatch', { instanceId: target }) };
  return { ok: true };
}

function mapTransportCode(err, callerSignal, held) {
  if (callerSignal && callerSignal.aborted) return 'population_read_aborted';
  if (held && held.timedOut()) return 'population_read_timeout';
  const code = String((err && err.code) || '');
  if (code === 'MEMDA_RESPONSE_TOO_LARGE') return 'population_read_response_too_large';
  return 'population_read_unavailable';
}

function payloadHash(payload) {
  try {
    return crypto.createHash('sha256').update(JSON.stringify(payload === undefined ? {} : payload)).digest('hex');
  } catch {
    return ''; // an unserialisable payload is refused by validation; it simply never coalesces
  }
}

/**
 * The ONE row-array shape
 * rule for a machine-registry listing. `lib/machine-registry.listMachines(deps)` — and any injected
 * `deps.machineRegistry.listMachines` — answers `{ machines, hubNetworkSuspect }`, never a bare
 * array; reading it as an array yielded `[]` and made `dialCandidates()` return nothing on every
 * box (the observed `population_read_primary_missing`). Accepts the real object shape, a bare array
 * (a legacy/test double), and nothing else; `{ machines: null }` and `null` both yield `[]`.
 */
function registryMachines(listed) {
  if (Array.isArray(listed)) return listed;
  if (listed && Array.isArray(listed.machines)) return listed.machines;
  return [];
}

/**
 * The core handle that owns `domain` — both the ledger's `program_lane_outcomes` and
 * the routing-evidence tables are domain `core` (lib/db-domain-tables.js). Resolved PER CALL through the
 * db module's own `dbFor`, never captured, so a re-opened database is honoured; `deps[seam]` is the test
 * seam. No database ⇒ null, and the read refuses by name rather than fabricating an empty page.
 */
function resolveCoreDb(deps, domain, seam) {
  if (deps && typeof deps[seam] === 'function') return deps[seam]() || null;
  try {
    const dbModule = require('../db');
    return typeof dbModule.dbFor === 'function' ? dbModule.dbFor(domain) : null;
  } catch {
    // expected: no database in this process
    return null;
  }
}

/**
 * Serve the lane-outcome LEDGER from THIS machine's own core database. The ledger is
 * CTM's, not a Memda brain's, so this path never dials the co-located Memda (`serveOwnBrain` is the
 * brain path and stays untouched). Before reading, `refreshUnsettledLaneOutcomes` runs so a landing job
 * that finished since the last lane end is reflected; a refresh that cannot run (no table yet, a
 * read-only handle) is not a refusal — the read below is still the honest current content.
 *
 * Read-only, ONE fixed SELECT: LEDGER_COLUMNS (narrowed to the columns the table really has),
 * ordered by `ended_at` DESC then `ticket_id` ASC (a stable order the caller cannot steer), bounded by
 * `limit` (default and ceiling LEDGER_LIMIT_MAX) and floored by `since`. There is no write path and no
 * free-form query here. It lives at module scope (`seams` supplies the instance's own `deps` and
 * `selfInstanceId`) so the factory stays inside its own-line budget.
 */
async function serveLedgerReadFor(validated, options, seams) {
  const { deps, selfInstanceId } = seams;
  const payload = isPlainObject(validated.payload) ? validated.payload : {};
  const db = resolveCoreDb(deps, 'program_lane_outcomes', 'ledgerDb');
  if (!db || typeof db.prepare !== 'function') return refuse('population_read_home_unavailable', { cause: 'ledger_unavailable' });
  try {
    const { refreshUnsettledLaneOutcomes } = require('./program/lane-outcome');
    await refreshUnsettledLaneOutcomes({ db }, {});
  } catch {
    // expected: this process may hold no writable ledger (a read-only handle, or no table yet)
  }
  const limit = Number.isInteger(payload.limit) && payload.limit >= 1 ? Math.min(payload.limit, LEDGER_LIMIT_MAX) : LEDGER_LIMIT_MAX;
  const since = typeof payload.since === 'string' && payload.since ? payload.since : null;
  const columns = ledgerProjection(db, LEDGER_COLUMNS); // a pre-v89 member still serves
  const sql = `SELECT ${columns.join(', ')} FROM program_lane_outcomes`
    + `${since ? ' WHERE ended_at >= ?' : ''} ORDER BY ended_at DESC, ticket_id ASC LIMIT ?`;
  let rows = [];
  try {
    rows = db.prepare(sql).all(...(since ? [since, limit] : [limit]));
  } catch {
    // expected: no ledger table yet — a box that has ended no lane answers with an empty page
    rows = [];
  }
  return ok({
    operation: LEDGER_OP,
    result: { columns, machine_id: selfInstanceId(), rows: Array.isArray(rows) ? rows : [] },
    servedBy: 'member',
    instanceId: selfInstanceId(),
  });
}

/**
 * The scoped factory every composition wires once. It closes over its OWN dependency object and its
 * OWN in-flight/coalescing state, so a test (or a second instance) never disturbs the process-wide
 * singleton the route uses — and the singleton never leaks a bound dep back into a caller.
 */
function createPopulationReadthrough(initialDeps = {}) {
  // SPARSE: a `null`/`undefined` dep is a MISSING dep (the lazy default survives), never an override.
  let deps = {};
  let globalInFlight = 0;
  const perSourceInFlight = new Map();
  const coalesced = new Map();

  function configure(next = {}) {
    if (!isPlainObject(next)) return deps;
    for (const key of Object.keys(next)) {
      if (next[key] !== undefined && next[key] !== null) deps[key] = next[key];
    }
    return deps;
  }
  configure(initialDeps);

  function resetForTests() {
    deps = {};
    globalInFlight = 0;
    perSourceInFlight.clear();
    coalesced.clear();
  }

  function call(dep, args, fallback) {
    const fn = deps[dep];
    if (typeof fn !== 'function') return fallback;
    try {
      const value = fn(...args);
      return value === undefined ? fallback : value;
    } catch {
      return fallback; // expected: an unreadable facade admits nothing (fail closed)
    }
  }

  /** The owner-pinned assignment view (`{configured, revision, assignment}`), never a read of our own. */
  function configuration() {
    const injected = deps.config;
    if (typeof injected === 'function') {
      const view = call('config', [], null);
      return isPlainObject(view) ? view : { configured: false, assignment: null };
    }
    if (isPlainObject(injected)) return injected;
    try {
      return require('./population-configuration').currentPopulationConfiguration();
    } catch {
      return { configured: false, assignment: null };
    }
  }

  /** This machine's own identity — the ACTUAL cached id, never a body field. */
  function selfInstanceId() {
    const injected = deps.identity;
    if (typeof injected === 'function') return String(call('identity', [], '') || '');
    if (typeof injected === 'string') return injected;
    try {
      return String(require('./instance-identity-access').getCachedInstanceId() || '');
    } catch {
      return '';
    }
  }

  /** The pool this box ACTUALLY holds (its secret is what authenticates a peer). */
  function poolStore() {
    const injected = deps.pool;
    if (injected && typeof injected === 'object') return injected;
    if (typeof injected === 'function') {
      const value = call('pool', [], null);
      if (value) return value;
    }
    try {
      return require('./machine-pool').getMachinePool();
    } catch {
      return null;
    }
  }

  function poolId() {
    const pool = poolStore();
    if (!pool || typeof pool.poolId !== 'function') return '';
    try {
      return String(pool.poolId() || '');
    } catch {
      return '';
    }
  }

  /** The target-owned hub role (`{configured, enabled, state, ...}`) of THIS machine. */
  function hubRole() {
    const injected = deps.role;
    if (typeof injected === 'function') {
      const view = call('role', [], null);
      return isPlainObject(view) ? view : { configured: false, enabled: false, state: 'unconfigured' };
    }
    if (isPlainObject(injected)) return injected;
    try {
      return require('./hub-role').currentHubRole();
    } catch {
      return { configured: false, enabled: false, state: 'unconfigured' };
    }
  }

  /** The two target-owned responsibilities (`memory-home` / `fleet-updates`) as last read. */
  function machineResponsibilities() {
    const injected = deps.responsibilities;
    if (typeof injected === 'function') {
      const view = call('responsibilities', [], null);
      return isPlainObject(view) ? view : {};
    }
    if (isPlainObject(injected)) return injected;
    try {
      return require('./hub-role').currentMachineResponsibilities() || {};
    } catch {
      return {};
    }
  }

  /** The cached machine rows (this box's own registry facade), never a roster scan on this path. */
  function machineRows() {
    const injected = deps.machineRegistry;
    if (injected && typeof injected.listMachines === 'function') {
      try {
        return registryMachines(injected.listMachines());
      } catch {
        return [];
      }
    }
    if (typeof injected === 'function') {
      return registryMachines(call('machineRegistry', [], null));
    }
    try {
      return registryMachines(require('./machine-registry').listMachines());
    } catch {
      return [];
    }
  }

  function fetchImpl() {
    const injected = deps.fetch;
    if (typeof injected === 'function') return injected;
    // The fallback dials a member row (whose LAN https url is self-signed) —
    // the row-pinned fetch, never plain global.fetch. An injected fetch still wins.
    return require('./peer-row-fetch').peerRowFetch;
  }

  /** The co-located Memda client (`lib/memda-client.js` by default). */
  function memdaClient() {
    const injected = deps.memda;
    if (injected && typeof injected.requestJson === 'function') return injected;
    try {
      return require('./memda-client');
    } catch {
      return null;
    }
  }

  /** The per-target peer credential builder — the SAME seam every other peer call uses. */
  function peerHeadersFor(instanceId) {
    const injected = deps.peerHeadersFor;
    if (typeof injected === 'function') {
      const value = call('peerHeadersFor', [instanceId], null);
      return isPlainObject(value) ? value : {};
    }
    try {
      return require('./remote-machine-create').buildPeerControlHeaders(process.env, { instanceId }) || {};
    } catch {
      return {};
    }
  }

  /** The caller's presented bearer, verbatim ('' when none). Never logged, never echoed. */
  function bearerOf(req) {
    if (typeof deps.bearerOf === 'function') {
      const value = call('bearerOf', [req], '');
      return typeof value === 'string' ? value : '';
    }
    const header = String((req && req.headers && req.headers.authorization) || '');
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    return match ? match[1] : '';
  }

  /** The REAL provenance test (packages/shared/request-provenance.js) — never `auth.isLoopback` alone. */
  function isLoopback(req) {
    if (typeof deps.isLoopbackRequest === 'function') return call('isLoopbackRequest', [req], false) === true;
    try {
      return require('@memda/shared/request-provenance').isLoopbackRequest(req) === true;
    } catch {
      return false;
    }
  }

  function nowMs() {
    const value = Number(call('now', [], Date.now()));
    return Number.isFinite(value) ? value : Date.now();
  }

  /* ----------------------------------------------------------------------------------------------
   * 1. Caller classification — the independent guards
   * -------------------------------------------------------------------------------------------- */

  /**
   * A known, ENABLED, registered POOL member of the pool this box holds — read off the cached rows.
   * A disabled row, a row for another pool or an unreadable registry is `false`: an unknown source is
   * never admitted, and no directory lookup or roster scan happens on this path.
   */
  function knownEnabledPoolSource(instanceId) {
    const id = String(instanceId || '');
    if (!ID_RE.test(id)) return false;
    const pool = poolStore();
    if (!pool || typeof pool.isMember !== 'function') return false;
    let member = false;
    try {
      member = pool.isMember(id) === true;
    } catch {
      return false;
    }
    if (!member) return false;
    const row = machineRows().find((candidate) => String((candidate && candidate.instanceId) || '') === id) || null;
    if (!row) return false;
    return Number(row.enabled ?? 1) !== 0;
  }

  /**
   * One authenticated caller class, or a NAMED refusal. The guards are deliberately independent:
   * `authenticated`, then the provenance test, then the credential, then the registry row.
   */
  function classifyCaller(req) {
    const auth = req && req.ctmAuth;
    if (!auth || auth.authenticated !== true) return { ok: false, ...refuse('unauthorized') };
    const source = String(auth.source || '');
    const peerId = typeof auth.peerInstanceId === 'string' ? auth.peerInstanceId : '';
    // A request that arrived on a reach link is never an ordinary reader — the read path is not
    // reachable through a link, whatever the grant says.
    if (source === 'reach-grant') return { ok: false, ...refuse('population_read_reach_forbidden') };
    const isPeer = PEER_SOURCES.has(source) || !!peerId;
    if (!isPeer) {
      if (!isLoopback(req)) return { ok: false, ...refuse('population_read_loopback_required') };
      return { ok: true, kind: 'local', sourceId: selfInstanceId(), peerInstanceId: '' };
    }
    // A PEER caller, in order: the strict id shape, the peer-control capability, the CURRENT pool
    // secret (never the rotation grace, never an env/owner credential), then the registry row.
    if (!ID_RE.test(peerId)) return { ok: false, ...refuse('population_read_peer_required') };
    if (!hasPeerControl(auth)) return { ok: false, ...refuse('population_read_peer_required') };
    // A LINK caller has no bearer to present — the hub-bridge CONTROL socket IS
    // the credential (this machine dialed the box and pinned its id; there is no third party on that
    // socket). Only the secret check is skipped for that ONE source, and only because it cannot be
    // satisfied on the link at all: the id shape, the capability and the known+ENABLED pool-member row
    // below still run, unchanged, on the id the link authenticated.
    if (source !== LINK_PEER_SOURCE) {
      const pool = poolStore();
      let current = false;
      if (pool && typeof pool.isCurrent === 'function') {
        try {
          current = pool.isCurrent(bearerOf(req)) === true;
        } catch {
          current = false;
        }
      }
      if (!current) return { ok: false, ...refuse('population_read_secret_stale') };
    }
    if (!knownEnabledPoolSource(peerId)) return { ok: false, ...refuse('population_read_source_unknown') };
    return { ok: true, kind: 'peer', sourceId: peerId, peerInstanceId: peerId };
  }

  /* ----------------------------------------------------------------------------------------------
   * 3. The pinned target — the assignment's primary, and the row that proves its dial URL
   * -------------------------------------------------------------------------------------------- */

  /**
   * The CURRENT cached assignment of the pool this box ACTUALLY holds. `{ok:true, assignment, digest,
   * self, primaryId, isPrimary}` or a NAMED refusal (unconfigured / a pool this box does not hold /
   * no identity). No election, no migration and no caller-supplied root.
   */
  function resolveAssignment() {
    const view = configuration();
    if (!view || view.configured !== true || !isPlainObject(view.assignment)) return { ok: false, ...refuse('population_setup_required') };
    const assignment = view.assignment;
    const roots = Array.isArray(assignment.coordinatorIds) ? assignment.coordinatorIds : [];
    const primaryId = typeof roots[0] === 'string' ? roots[0] : '';
    if (!ID_RE.test(primaryId)) return { ok: false, ...refuse('population_setup_required') };
    // The configuration view's AUTHORITY digest, else today's hash of the assignment.
    const digest = storedAssignmentDigest(view);
    if (!digest) return { ok: false, ...refuse('population_setup_required') };
    const held = poolId();
    if (!held || held !== String(assignment.poolId || '')) return { ok: false, ...refuse('population_setup_required') };
    const self = selfInstanceId();
    if (!ID_RE.test(self)) return { ok: false, ...refuse('population_setup_required') };
    return { ok: true, assignment, digest, roots, self, primaryId, isPrimary: primaryId === self };
  }

  /**
   * The dial candidates for ONE exact machine id: its own cached, ENABLED row's bounded URL list. A
   * caller can never supply a URL, and a candidate with userinfo, a query or a fragment is dropped
   * (it is not the registered address). Nothing here searches the fleet. `options.reachableOnly` is
   * The direct-dial gate (`rowProbedDialable`), used by the forward below; every other caller keeps
   * the ungated list it always got.
   */
  function dialCandidates(instanceId, options = {}) {
    const id = String(instanceId || '');
    if (!ID_RE.test(id)) return [];
    const row = machineRows().find((candidate) => String((candidate && candidate.instanceId) || '') === id) || null;
    if (!row || Number(row.enabled ?? 1) === 0) return [];
    if (options.reachableOnly === true && !rowProbedDialable(row)) return [];
    const list = Array.isArray(row.urls) && row.urls.length ? row.urls : (row.url ? [row.url] : []);
    const out = [];
    for (const entry of list) {
      if (out.length >= MAX_URL_CANDIDATES) break;
      if (typeof entry !== 'string') continue;
      const raw = entry.trim().replace(/\/+$/, '');
      if (!raw || out.includes(raw)) continue;
      let parsed = null;
      try {
        parsed = new URL(raw);
      } catch {
        continue; // expected: an unparseable address is not this machine's dial URL
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      if (parsed.username || parsed.password) continue; // never export a credential to a userinfo URL
      if (parsed.search || parsed.hash) continue; // a query/hash is not a registration
      out.push(raw);
    }
    return out;
  }

  /* ----------------------------------------------------------------------------------------------
   * 4. The two serving paths
   * -------------------------------------------------------------------------------------------- */

  /**
   * The PRIMARY's own serving authority: this machine really is the assignment's primary, its hub
   * role is configured+enabled in a coordinating state, and the target-owned `memory-home`
   * responsibility names THIS machine. Nothing here elects, migrates or promotes anything.
   */
  function servingAuthority(resolved) {
    if (!resolved.isPrimary) return { ok: false, ...refuse('population_read_not_primary') };
    const role = hubRole();
    if (!role || role.configured !== true || role.enabled !== true) {
      return { ok: false, ...refuse('population_read_role_unavailable') };
    }
    if (!COORDINATOR_STATES.includes(String(role.state || ''))) {
      return { ok: false, ...refuse('population_read_role_unavailable') };
    }
    const responsibilities = machineResponsibilities();
    const home = isPlainObject(responsibilities) ? responsibilities['memory-home'] : null;
    const assignee = home && typeof home.assigneeInstanceId === 'string' ? home.assigneeInstanceId : '';
    if (assignee !== resolved.self) return { ok: false, ...refuse('population_read_home_mismatch') };
    return { ok: true };
  }

  // The shared serving body — lib/population-member-read.js (bound to THIS instance's own seams).
  const serveOwnBrain = memberRead.createServeOwnBrain({
    memdaClient, selfInstanceId, readHomePosition, refuse, ok, isPlainObject, deadlineSignal, combineSignals,
    mapTransportCode, MEMDA_READ_PATH, WIRE_VERSION, READ_DEADLINE_MS, RESPONSE_MAX_BYTES,
  });

  /** The PRIMARY's serving path: `serveOwnBrain` + the assignment stamp — output byte-identical to before, no servedBy/instanceId. */
  async function serveLocally(resolved, validated, options) {
    const outcome = await serveOwnBrain(validated, options);
    if (outcome.body.ok !== true) return outcome;
    return ok({
      operation: outcome.body.operation,
      result: outcome.body.result,
      assignmentDigest: resolved.digest,
      home_position: outcome.body.home_position,
      provenance: { source: 'population-primary', instanceId: resolved.primaryId, coverage: 'shared-storage' },
    });
  }

  /** ONE identity probe against a candidate base's OWN manifest route (64 KiB, redirects refused). */
  async function probeManifest(base, targetId, headers, budgetMs, doFetch, callerSignal) {
    const held = deadlineSignal(budgetMs);
    const combined = combineSignals([callerSignal, held.signal]);
    try {
      // Dial a <name>.localhost forward row on loopback (lib/loopback-dial.js)
      const response = await doFetch(loopbackDialUrl(`${base}${MANIFEST_PATH}`), {
        method: 'GET',
        redirect: 'error',
        headers: { Accept: 'application/json', ...headers },
        ...(combined ? { signal: combined } : {}),
      });
      if (!response || !response.ok) return { ok: false, code: 'population_read_unavailable' };
      const read = await readCappedJson(response, MANIFEST_MAX_BYTES);
      if (!read.ok) return { ok: false, code: read.code };
      const manifest = read.json;
      if (!isPlainObject(manifest) || String(manifest.instanceId || '') !== String(targetId)) {
        return { ok: false, code: 'population_read_target_mismatch' };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, code: mapTransportCode(err, callerSignal, held) };
    } finally {
      held.dispose();
    }
  }

  /**
   * Forward to the EXACT pinned primary, LINK FIRST: when the pinned primary IS the hub this
   * box holds a hub-bridge CONTROL link to — the SAME choice the box-side client makes for
   * `session.search` (lib/hub-bridge-box.js `listHubs()`), so the two lanes can never name two
   * different hubs — the read travels over that link as `population.read` and the hub runs this very
   * read-through on its own side (`handleRequest` → `runLocalOp`), on the identity the link
   * authenticated.
   *
   * The direct dial stays as the SECOND transport, and only for a row `rowProbedDialable` accepts: on
   * a link refusal that proves the hub never ran the op (an older hub's `op_unknown`, a busy/full hub,
   * a frame it refused) the read is still tried there, bounded by the SAME whole-request deadline.
   * Once the hub ACCEPTED the call — any answer it produced — the read is never sent a second time
   * anywhere.
   *
   * The direct path itself is unchanged: for each registered dial candidate (at most three) ONE GET
   * identity probe runs; the first base whose manifest reports the exact target id is pinned, and
   * EXACTLY ONE POST follows it. A POST is never retried, and the candidates are alternative addresses
   * of the SAME machine — never another hub.
   */
  async function forwardToPrimary(resolved, validated, body, options) {
    const startedAt = nowMs();
    // The WHOLE-request deadline, read as actual elapsed time. It is never floored into a fresh
    // millisecond of life: once the budget is spent the loop stops with a named timeout instead of
    // dialling a fourth time out of a fudged `Math.max(1, …)`.
    const remaining = () => READ_DEADLINE_MS - (nowMs() - startedAt);

    if (populationLink.isLinkedHub(resolved.primaryId, deps)) {
      const budget = remaining();
      if (budget <= 0) return refuse('population_read_timeout');
      const verdict = await populationLink.callLinkedHub(populationLink.READ_OP, body, resolved.primaryId, budget, deps);
      if (verdict.ok === true) return interpretHomeBody(verdict.result, validated, resolved);
      if (populationLink.linkCallAccepted(verdict)) {
        // The hub took the call and answered something that is not a read body (a transport-level
        // code, e.g. an op-level fault). That answer is FINAL: a read is never sent twice once the
        // home accepted it, whatever it answered.
        return refuse('population_read_unavailable');
      }
      // PRE-DISPATCH (`op_unknown` from a hub that predates this change, `hub_busy`, `args_too_large`,
      // a refused frame, …): nothing ran on the hub, so the direct path below may still try — still
      // bounded by the SAME whole-request deadline.
    }

    const candidates = dialCandidates(resolved.primaryId, { reachableOnly: true });
    if (!candidates.length) return refuse('population_read_primary_missing');
    const doFetch = fetchImpl();
    if (typeof doFetch !== 'function') return refuse('population_read_transport_unavailable');
    const headers = peerHeadersFor(resolved.primaryId);
    if (!isPlainObject(headers) || !Object.keys(headers).length) return refuse('population_read_transport_unavailable');

    let pinned = '';
    for (const base of candidates) {
      const budget = remaining();
      if (budget <= 0) return refuse('population_read_timeout');
      const probe = await probeManifest(base, resolved.primaryId, headers, budget, doFetch, options.signal);
      if (probe.ok) {
        pinned = base;
        break;
      }
      // A candidate that did not answer is simply not the pinned base; the next registered address is
      // tried. A caller abort or the whole-request deadline ends the loop with a named refusal.
      if (probe.code === 'population_read_aborted' || probe.code === 'population_read_timeout') return refuse(probe.code);
    }
    if (!pinned) return refuse('population_read_unavailable');

    // The caller may have gone away while the identity probe was in flight (the probe's own abort
    // handling cannot see an abort that lands between the probe's promise settling and this line), so
    // an abort is decided HERE, before the POST, never turned into a request nobody is waiting for.
    if (options.signal && options.signal.aborted) return refuse('population_read_aborted');

    // The LAST fence before anything is written: the assignment that the identity probe was made
    // against must still be the current one. A change here is a named stop, never a POST to a home
    // this box no longer holds.
    const stillCurrent = resolveAssignment();
    if (!stillCurrent.ok || stillCurrent.digest !== resolved.digest || stillCurrent.primaryId !== resolved.primaryId) {
      return refuse('population_read_target_changed');
    }

    const postBudget = remaining();
    if (postBudget <= 0) return refuse('population_read_timeout');
    const held = deadlineSignal(postBudget);
    const combined = combineSignals([options.signal, held.signal]);
    let response = null;
    try {
      // Dial a <name>.localhost forward row on loopback (lib/loopback-dial.js)
      response = await doFetch(loopbackDialUrl(`${pinned}${READ_PATH}`), {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
        body: JSON.stringify(body),
        ...(combined ? { signal: combined } : {}),
      });
    } catch (err) {
      held.dispose();
      return refuse(mapTransportCode(err, options.signal, held));
    }
    try {
      if (!response) return refuse('population_read_unavailable');
      // EVERY non-redirect response is read (bounded) — a 4xx/5xx status is not a reason to throw away
      // the named refusal the primary sent inside it. A redirect never reaches here: `redirect: 'error'`
      // rejects it above, so this path is always this exact home answering this exact request.
      const read = await readCappedJson(response, RESPONSE_MAX_BYTES);
      if (!read.ok) return refuse(read.code || 'population_read_response_too_large');
      return interpretHomeBody(read.json, validated, resolved);
    } catch (err) {
      return refuse(mapTransportCode(err, options.signal, held));
    } finally {
      held.dispose();
    }
  }

  /* ----------------------------------------------------------------------------------------------
   * 5. Bounds + coalescing, and the one entry point the route calls
   * -------------------------------------------------------------------------------------------- */

  function perSourceCount(sourceId) {
    return perSourceInFlight.get(sourceId) || 0;
  }

  /* --- 5b. The member read + the fan-out — lib/population-member-read.js ------------------- */

  function buildMemberRead() {
    /**
     * The one leg transport. In production it is `callLinkedHub` over the hub-bridge CONTROL link this
     * machine already holds (lib/hub-bridge-population-ops.js), resolved through the SAME `deps` object
     * `forwardToPrimary`/`isLinkedHub` use, so both lanes can never name two different links. A test
     * injects its own through `configure({ callMember })` and dials nothing.
     */
    function callMemberFor() {
      const injected = deps.callMember;
      if (typeof injected === 'function') {
        return (op, envelope, memberId, deadlineMs) => call('callMember', [op, envelope, memberId, deadlineMs], null);
      }
      return (op, envelope, memberId, deadlineMs) => populationLink.callLinkedHub(op, envelope, memberId, deadlineMs, deps);
    }

    // The member read (what a peer asks a member for) and the fan-out
    // (what a LOCAL caller asks every other member for) live in lib/population-member-read.js. This
    // block hands that module THIS instance's own seams — the live definitions, never copies of state —
    // so a later `configure({...})` still wins and the caller identity stays the one this instance
    // proved. `callMember` is resolved PER CALL, so a later `configure({ callMember })` still wins too.
    return memberRead.createMemberRead({
      classifyCaller, validateRequest, runBounded, payloadHash, machineRows, selfInstanceId, serveOwnBrain,
      // The ledger's own server, bound PER CALL so a later `configure({...})` wins.
      serveLedgerRead: (validated, options = {}) => serveLedgerReadFor(validated, options, { deps, selfInstanceId }),
      // The routing-evidence read's core handle, resolved per call like the ledger's.
      routingDb: () => resolveCoreDb(deps, 'routing_measurements', 'routingDb'),
      // The FAN-OUT leg list uses the SAME admission predicate the inbound path
      // proves a peer with — the live function, never a copy, so one rule decides both directions.
      isFanoutMember: knownEnabledPoolSource,
      isDialable: rowProbedDialable, // The home read's own dial predicate
      readHomePosition, nowMs, refuse, ok, ID_RE, WIRE_VERSION, RESPONSE_MAX_BYTES,
      MEMBER_READ_OP: populationLink.MEMBER_READ_OP,
      callMember: (op, envelope, instanceId, deadlineMs) => callMemberFor()(op, envelope, instanceId, deadlineMs),
    });
  }

  const members = buildMemberRead();

  /**
   * One bounded read. The identity of a coalesced entry includes the source, the pinned digest, the
   * operation and the payload hash — so two callers can never share a result across principals, and a
   * configuration change can never be answered from an older read's promise.
   */
  function runBounded(sourceId, key, work) {
    const existing = coalesced.get(key);
    if (existing) return existing;
    if (globalInFlight >= MAX_INFLIGHT) return Promise.resolve(refuse('population_read_unavailable'));
    if (perSourceCount(sourceId) >= MAX_INFLIGHT_PER_SOURCE) return Promise.resolve(refuse('population_read_unavailable'));
    globalInFlight += 1;
    perSourceInFlight.set(sourceId, perSourceCount(sourceId) + 1);
    const promise = Promise.resolve()
      .then(work)
      .finally(() => {
        globalInFlight -= 1;
        const next = perSourceCount(sourceId) - 1;
        if (next > 0) perSourceInFlight.set(sourceId, next);
        else perSourceInFlight.delete(sourceId);
        coalesced.delete(key);
      });
    coalesced.set(key, promise);
    return promise;
  }

  /**
   * The ONE entry point the route calls. `req` supplies ONLY the identity context (`req.ctmAuth`, the
   * socket provenance) and `options.signal` the caller's abort; `body` is the wire envelope.
   */
  async function handleRead(req, body, options = {}) {
    // The fan-out is decided FIRST — before any caller class, assignment or authority
    // check — because a `scope:'members'` request carries no digest and no target at all. Every other
    // request takes the unchanged home path below, byte for byte.
    if (isPlainObject(body) && body.scope === 'members') return members.handleMemberFanout(req, body, options);
    const caller = classifyCaller(req);
    if (!caller.ok) return caller;
    const validated = validateRequest(body);
    if (!validated.ok) return validated;
    const resolved = resolveAssignment();
    if (!resolved.ok) return resolved;
    const pinned = validatePinned(body, resolved);
    if (!pinned.ok) return pinned;

    const signal = options.signal || null;
    const key = `${caller.sourceId}\u0000${resolved.digest}\u0000${validated.operation}\u0000${payloadHash(validated.payload)}`;
    const outcome = await runBounded(caller.sourceId, key, async () => {
      const before = resolveAssignment();
      if (!before.ok) return before;
      if (before.digest !== resolved.digest || before.primaryId !== resolved.primaryId) {
        // The assignment moved between validation and dispatch: a named change, never a redirect.
        return refuse('population_read_target_changed');
      }
      if (before.isPrimary) {
        const authority = servingAuthority(before);
        if (!authority.ok) return authority;
        return serveLocally(before, validated, { signal });
      }
      // A REMOTE peer may only ask the primary: a non-primary never proxies further, so no request
      // can loop through a chain of hubs.
      if (caller.kind !== 'local') return refuse('population_read_not_primary');
      return forwardToPrimary(before, validated, {
        v: WIRE_VERSION,
        operation: validated.operation,
        payload: validated.payload,
        assignmentDigest: before.digest,
        targetInstanceId: before.primaryId,
      }, { signal });
    });
    // Fence AFTER the await: a result is only published while the assignment it answered for is still
    // the current one AND this box still holds the serving authority it needed to answer. A moved
    // assignment or a lost home/role is a named refusal, never a silent answer from another home and
    // never a result published by a box that just stopped being the home.
    const after = resolveAssignment();
    if (!after.ok || after.digest !== resolved.digest) return refuse('population_read_target_changed');
    if (after.isPrimary) {
      const authority = servingAuthority(after);
      if (!authority.ok) return authority;
    }
    return outcome;
  }

  return {
    configure,
    _resetForTests: resetForTests,
    handleRead,
    // The member read + the fan-out, both wired in the 5b block above.
    handleMemberRead: members.handleMemberRead,
    handleMemberFanout: members.handleMemberFanout,
    classifyCaller,
    validateRequest,
    validatePinned,
    resolveAssignment,
    servingAuthority,
    dialCandidates,
    pendingCount: () => globalInFlight,
  };
}

/* ------------------------------------------------------------------------------------------------
 * The process-wide singleton the route uses. Lazily created from the overrides the composition (or a
 * test) passed to `configure`, so nothing has to be wired at boot for the route to exist.
 * ---------------------------------------------------------------------------------------------- */

let _singleton = null;
let _overrides = {};

function _instance() {
  if (!_singleton) _singleton = createPopulationReadthrough(_overrides);
  return _singleton;
}

function configure(deps = {}) {
  if (isPlainObject(deps)) _overrides = { ..._overrides, ...deps };
  if (_singleton) _singleton.configure(deps);
  return deps;
}

function _resetForTests() {
  _singleton = null;
  _overrides = {};
}

module.exports = {
  WIRE_VERSION,
  READ_PATH,
  MEMDA_READ_PATH,
  MANIFEST_PATH,
  READ_DEADLINE_MS,
  REQUEST_MAX_BYTES,
  RESPONSE_MAX_BYTES,
  MANIFEST_MAX_BYTES,
  MAX_URL_CANDIDATES,
  MAX_INFLIGHT,
  MAX_INFLIGHT_PER_SOURCE,
  POPULATION_READ_OPERATIONS,
  REMOTE_BASIC_TOOLS,
  BRAIN_READ_METHODS,
  API_READ_OPERATIONS,
  // The CTM-served read ops and the ledger's fixed projection/ceiling.
  LEDGER_OP,
  MEASUREMENTS_OP,
  LEDGER_LIMIT_MAX,
  LEDGER_COLUMNS,
  // The fan-out's closed operation set, its per-leg deadline and its per-leg row ceiling
  // — owned by lib/population-member-read.js and re-exported here under the names this module always
  // published.
  FANOUT_OPERATIONS: memberRead.FANOUT_OPERATIONS,
  MEMBER_READ_DEADLINE_MS: memberRead.MEMBER_READ_DEADLINE_MS,
  MEMBER_LEG_LIMIT_MAX: memberRead.MEMBER_LEG_LIMIT_MAX,
  FANOUT_ENVELOPE_FIELDS,
  ENVELOPE_FIELDS,
  FORBIDDEN_FIELDS,
  NESTED_DISPATCH_FIELDS,
  PAYLOAD_KEYS,
  BUSINESS_STATUS,
  statusForCode,
  createPopulationReadthrough,
  configure,
  _resetForTests,
  pendingCount: () => _instance().pendingCount(),
  classifyCaller: (...args) => _instance().classifyCaller(...args),
  validateRequest: (...args) => _instance().validateRequest(...args),
  validatePinned: (...args) => _instance().validatePinned(...args),
  resolveAssignment: (...args) => _instance().resolveAssignment(...args),
  servingAuthority: (...args) => _instance().servingAuthority(...args),
  dialCandidates: (...args) => _instance().dialCandidates(...args),
  handleRead: (...args) => _instance().handleRead(...args),
  // The member read. The LINK op (lib/hub-bridge-population-ops.js) resolves the
  // readthrough facade by module identity, so this ONE callable has to be here — it dispatches to the
  // process-wide instance exactly as `handleRead` does. The fan-out needs no export: the route reaches
  // it through `handleRead`'s own `scope:'members'` branch.
  handleMemberRead: (...args) => _instance().handleMemberRead(...args),
  // The pure registry-listing unwrap machineRows() uses (pinned directly by a unit test).
  registryMachines,
  // The caller class + the caller SHAPE a LINK-delivered read carries — the ONE
  // definition the hub-side op (lib/hub-bridge-population-ops.js) fills in the link id from.
  LINK_PEER_SOURCE,
  LINK_CALLER_TEMPLATE,
};

/* ------------------------------------------------------------------------------------------------
 * Install this module and the box-side link client into the (dependency-free)
 * link module. Doing it HERE — rather than at the composition site — is what keeps the hub-bridge lane
 * out of the population cluster's require graph: the lane registers the ops, the population modules
 * hand it the handles. `hub-bridge-box` is required lazily inside the resolver, so a process that
 * never sends a read never loads the socket client.
 * ---------------------------------------------------------------------------------------------- */
require('./hub-bridge-population-ops').configureProviders({
  readthrough: module.exports,
  linkClient: () => require('./hub-bridge-box'),
});
