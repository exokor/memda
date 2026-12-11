'use strict';

// The MEMBER-side memory READ-THROUGH client plus the closed operation vocabulary the two ends share.
//
// WHAT THIS MODULE IS. One process-wide client that (a) asks the LOCAL CTM what this machine's
// population role is (GET /api/population/status) and (b) — only when this machine is a
// configured NON-primary — reads memory from the assignment's EXACT primary through the local CTM
// (POST /api/population/read). Memda never dials a peer itself, never reads a roster and never
// sees a peer credential: CTM owns the peer credential and the pinning, and the only identity this
// client sends is the primary instance id its own CTM status reported.
//
// NO WHOLE-BRAIN COPY. A read-through member answers from the home ON DEMAND: nothing is
// replicated here, an offline replica elsewhere in the pool is never read, and a machine whose
// status cannot be read does NOT quietly serve its own (possibly empty, possibly stale) brain as
// if it were complete — it answers the typed `population_read_unavailable`/partial instead (see
// `read()` below). The three local modes are:
//   * legacy       — no CTM credential, or CTM says this machine holds no population assignment.
//                    Every read stays local: today's standalone Memda behaviour, unchanged.
//   * primary      — this machine IS the assignment's `roots[0]`. Every read stays local: it is
//                    the home.
//   * readthrough  — configured and this machine is not `roots[0]`: memory reads go home.
//
// NO AMBIENT POLL, NO TIMER. The routing snapshot is cached for ROUTE_TTL_MS and concurrent
// callers share ONE in-flight status read (singleflight). Nothing here starts work on its own.
//
// INTERNAL BYPASS (never a wire grant). `runHomeRead()` marks the async context of the LOCAL
// `/api/memda/mcp/population-read` handler. Inside that context every helper below answers
// "local" without dialing CTM at all, which is what keeps a home from reading through to itself
// (zero recursive requests) — the flag is an in-process AsyncLocalStorage value and is never
// parsed from a request body, header or query. There is no exported way to mint it from the wire.

const { ctmBaseUrl } = require('./ctm-endpoint');
const { createEnvFlags, strFlag, registerFlag } = require('./env-flags');
const runtimeExecutionContext = require('./runtime-execution-context');
// The durable member-outcome ledger's ONE recorder. Recording is a plain
// in-memory increment here (the usage writer flushes it on its own 60 s interval), so no read path
// gains a database write — see lib/mcp-usage.js.
const { recordMemberOutcome } = require('./mcp-usage');
// The fan-out's PURE half: the operation vocabulary, the row extractors, the
// reciprocal-rank merge and the coverage, kept in a dependency-free leaf module of their own.
const {
  FANOUT_OPERATIONS,
  FANOUT_OPERATION_SET,
  MEMBER_READ_DEADLINE_MS,
  FANOUT_RECALL_RESERVE_MS,
  FANOUT_STATUS_MAX_MEMBERS,
  MEMBER_ROW_EXTRACTORS,
  mergeMemberLegs,
  memberCoverage,
  _fanoutLegs,
  _fanoutCoverage,
  _fanoutProvenance,
} = require('./population-fanout');

const WIRE_VERSION = 1;
const READ_PATH = '/api/population/read';
const STATUS_PATH = '/api/population/status';
const DEFAULT_DEADLINE_MS = 15000;
// The agent-memory recall/read read-through's WHOLE-CALL budget — the
// routing status read AND the forward together. Past it the caller's own local recall answers,
// marked partial, so a prompt is never delayed beyond it.
const RECALL_BUDGET_MS = 1500;
const ROUTE_TTL_MS = 1000;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
// A credential may only travel to an on-box CTM: a non-loopback base would export the owner's
// CTM token to another host, so it is refused before any request is built.
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', '::1', 'localhost']);

// ---- pool-wide memory and box debug ----------
//
// THE FEDERATED READ. No single brain holds the pool's union (a pool's members can hold very different
// row counts), so the FOUR list-shaped reads below answer local ∪ every OTHER enabled pool
// member: the local leg is this box's own read and each member leg is that member's OWN brain,
// fanned out by the local CTM (`scope:'members'`). Anything outside these four keeps today's
// home-XOR-local read-through — a single-document answer (profile, brief, diary, writing pack) has
// no merge rule, while a list merges cleanly by reciprocal rank.
//
// The vocabulary, the deadlines and the merge + coverage are `./population-fanout`'s
// (the pure leaf, required above). What lives HERE is the stateful rest: the flag below, the
// per-member status memory, the client and the mcp-server entry points.

// The fan-out flag, default ON. `MEMDA_POOL_MEMORY_FANOUT=0` restores today's
// home-XOR-local reads for the four operations (byte for byte — the earlier path). It is read
// through `_flagsFor(env)` like every other flag here, so an INJECTED env (tests, embedding)
// resolves it without touching process.env.
try {
  registerFlag('MEMDA_POOL_MEMORY_FANOUT', {
    kind: 'bool',
    default: true,
    desc: 'Fan the four list-shaped memory reads (memory.search, agent_memory.recall, '
      + 'context.knowledge, context.entities) out to every other pool member and merge the legs by '
      + 'reciprocal rank fusion. Default ON; 0 restores today\'s home-XOR-local reads.',
  });
} catch {
  /* expected: only a CONFLICTING re-register throws, and that disagreement is another owner's bug to surface, never a reason to fail a read */
}

function fanoutEnabled(env) {
  return String(_flagsFor(env).strFlag('MEMDA_POOL_MEMORY_FANOUT', '')) !== '0';
}

// THE CLOSED VOCABULARY (one copy, shared with memory/population-storage-reads.js — the home-side
// dispatcher re-exports these rather than re-declaring them). Anything outside these sets is
// refused BEFORE any dispatch: no `ask_memda`, no `memda_lookup_context`, no `hub_*`, no notes,
// no create/remember, no `brain_stats`, no raw SQL, no plugin forwarding, no generic "method"
// pass-through. The recall/read operations and the three remaining READ-ONLY
// surfaces (`memda_diary_read`, `memda_writing_pack`, `get_brief`) — every writer stays out.
const POPULATION_READ_OPERATIONS = Object.freeze([
  'memory.search',
  'context.entities',
  'context.knowledge',
  'basic.tool',
  'brain.read',
  'api.read',
  // The routing-EVIDENCE read —
  // the studies/labels/measurements, CTM's own core data like the ledger's. Mirrored at the same
  // position as CTM's list (tests-integration/population-readthrough-read-surfaces.test.js reads both source
  // files) and, like the ledger, fan-out-only: this side names it and fans it out, CTM serves it.
  'routing_measurements.list',
  // The lane-outcome LEDGER's one closed READ,
  // mirrored here so the two projects' vocabularies stay the same list in the same order
  // (tests-integration/population-readthrough-read-surfaces.test.js). The ledger lives in CTM's own core database,
  // so this side only NAMES it and fans it out (`readMembers`); the serving is CTM's
  // (packages/ctm/lib/population-member-read.js). Inserted BEFORE the two recall ops so the
  // mirrored list's `-2` tail (the recall/read pair) is unchanged.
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

// Envelope keys that would turn a closed read into an arbitrary dispatch. They are refused on the
// home side before any handler runs (see population-storage-reads.js) — a caller cannot smuggle a
// method/URL/token/write through `payload`.
const FORBIDDEN_ENVELOPE_FIELDS = Object.freeze([
  'method',
  'path',
  'url',
  'headers',
  'authorization',
  'token',
  'tool',
  'tools',
  'sql',
  'write',
  'mutate',
  'instanceId',
  'home',
  'ask_memda',
  'notes',
]);
const OPERATION_SET = new Set(POPULATION_READ_OPERATIONS);
// `lane_outcomes.list` rides the member
// FAN-OUT (`readMembers`) but is NOT one of the four ROW-MERGED operations `./population-fanout.js`
// owns — that frozen list (`FANOUT_OPERATIONS`) and its row extractors stay untouched (it is pinned
// exactly by tests-integration/mcp-usage-member-outcomes.test.js, and a ledger row has no merge rule).
// The caller reads each member's `result.rows` directly, so the one gate that must know the op is the
// fan-out's own admission check below.
const LEDGER_FANOUT_OPERATIONS = Object.freeze(['lane_outcomes.list']);
// The routing-evidence read is
// CTM-served like the ledger, so it rides the SAME fan-out admission check. It is a SEPARATE union so
// the pinned `LEDGER_FANOUT_OPERATIONS` literal above stays exactly `['lane_outcomes.list']`
// (tests/population-readthrough.test.js). `FANOUT_OPERATIONS` (the four row-merged ops) is untouched.
const CORE_READ_FANOUT_OPERATIONS = Object.freeze([...LEDGER_FANOUT_OPERATIONS, 'routing_measurements.list']);
const CORE_READ_FANOUT_OPERATION_SET = new Set(CORE_READ_FANOUT_OPERATIONS);
const BASIC_TOOL_SET = new Set(REMOTE_BASIC_TOOLS);
const BRAIN_READ_METHOD_SET = new Set(BRAIN_READ_METHODS);
const API_READ_OPERATION_SET = new Set(API_READ_OPERATIONS);

class PopulationReadError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'PopulationReadError';
    this.code = String(code);
    for (const [key, value] of Object.entries(extra)) if (value !== undefined) this[key] = value;
  }
}

function isHomeRead(context) {
  const current = context === undefined ? runtimeExecutionContext.current() : context;
  return Boolean(current && current.populationHomeRead === true);
}

// The ONLY way the internal flag is set: an in-process wrapper around the home handler's own
// dispatch. It copies the caller's context (so a runtime signal/deadline survives) and adds the
// one flag; it takes no request-derived input.
function runHomeRead(fn, extra = {}) {
  const base = runtimeExecutionContext.current() || {};
  return runtimeExecutionContext.run({ ...base, ...extra, populationHomeRead: true }, fn);
}

function _flagsFor(env) {
  if (!env || env === process.env) return { strFlag };
  return createEnvFlags({ env, warn: () => {} });
}

function _trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

// CTM base URL, through lib/ctm-endpoint (the single source of the `|| 3456` fallback) — an
// injected env (tests) resolves the same precedence without touching process.env.
function resolveCtmBaseUrl(env) {
  const explicit = _trimmed(_flagsFor(env).strFlag('CTM_BASE_URL', ''));
  if (explicit) return explicit.replace(/\/+$/, '');
  if (!env || env === process.env) return ctmBaseUrl();
  return `http://127.0.0.1:${_flagsFor(env).strFlag('CTM_PORT', '') || _flagsFor(env).strFlag('DEV_CTM_PORT', '') || '3456'}`;
}

// Token precedence: CTM_TOKEN, then MEMDA_CTM_TOKEN, then CTM_API_TOKEN. NO token means
// standalone/legacy-local — there is no CTM-managed session to read through.
function resolveCtmToken(env) {
  const flags = _flagsFor(env);
  return _trimmed(flags.strFlag('CTM_TOKEN', ''))
    || _trimmed(flags.strFlag('MEMDA_CTM_TOKEN', ''))
    || _trimmed(flags.strFlag('CTM_API_TOKEN', ''));
}

function isLoopbackBaseUrl(base) {
  try {
    const parsed = new URL(String(base));
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && LOOPBACK_HOSTNAMES.has(parsed.hostname);
  } catch {
    return false;
  }
}

// The process-wide "this process has no CTM" switches every other Memda CTM client already honours
// (lib/ctm-endpoint's readers, memory/ctm-context-client.apiDisabled): a process that was started
// with no CTM at all is STANDALONE — it never dials a default 3456, which is also what keeps a
// hermetic test child (MEMDA_CTM_API=0, set by tools/lib-test-env.js) off the developer's live
// primary. An explicitly injected endpoint (DI for tests/embedding) bypasses the switch.
function ctmApiDisabled(flags) {
  return flags.strFlag('MEMDA_CTM_API', '') === '0' || flags.strFlag('MEMDA_CTM_API_DISABLED', '') === '1';
}

function combineSignals(signals) {
  const list = signals.filter((signal) => signal && typeof signal.addEventListener === 'function');
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const controller = new AbortController();
  for (const signal of list) {
    if (signal.aborted) { controller.abort(signal.reason); break; }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

function _parseJsonText(text) {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new PopulationReadError('population_read_malformed_response', 'population read response was not JSON');
  }
}

// One mapping from a raw transport failure to the typed refusal the callers report. A caller abort
// is propagated (never replayed, never retried); a deadline that fired while the BODY was still
// streaming is a timeout like any other.
function mapTransportError(err, { callerSignal, timer, deadlineMs }) {
  if (err instanceof PopulationReadError) return err;
  if (callerSignal && callerSignal.aborted) return new PopulationReadError('population_read_aborted', 'population read was aborted by the caller', { cause: err });
  if (timer.signal.aborted) return new PopulationReadError('population_read_timeout', `population read exceeded ${deadlineMs}ms`, { cause: err });
  if (/redirect/i.test(String(err && err.message))) return new PopulationReadError('population_read_redirect_refused', 'population read refusal: redirect', { cause: err });
  return new PopulationReadError('population_read_unavailable', String((err && err.message) || err || 'population read failed'), { cause: err });
}

/**
 * The DETAIL a CTM refusal carried — the refusal body's `cause` (a short stable sub-code) and
 * `upstreamStatus`, plus the refusal's own HTTP status — as outcome fields. `{}` when the error has
 * none of them (a genuinely local/synthetic refusal), so `partialFields` renders `null` rather than an
 * object of three nulls. Only the fields the CTM refusal actually carried are set.
 */
function _refusalDetail(err) {
  const body = err && err.body && typeof err.body === 'object' ? err.body : null;
  const cause = body && typeof body.cause === 'string' && body.cause ? body.cause : null;
  const upstream = body && Number.isInteger(body.upstreamStatus) ? body.upstreamStatus : null;
  const http = err && Number.isInteger(err.status) ? err.status : null;
  if (cause === null && upstream === null && http === null) return {};
  return { refusalCause: cause, refusalUpstreamStatus: upstream, refusalHttpStatus: http };
}

// Streaming cap: the body is read chunk by chunk and the reader is cancelled the moment the
// accumulated size crosses the limit, so an oversize answer is never buffered whole.
async function readCappedJson(response, maxBytes) {
  const reader = response && response.body && typeof response.body.getReader === 'function' ? response.body.getReader() : null;
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new PopulationReadError('population_read_response_too_large', `population read response exceeded ${maxBytes} bytes`);
    }
    return _parseJsonText(text);
  }
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value ? value.byteLength : 0;
    if (size > maxBytes) {
      try { await reader.cancel(); } catch { /* expected: the reader is already being torn down by the abort we just decided on */ }
      throw new PopulationReadError('population_read_response_too_large', `population read response exceeded ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return _parseJsonText(Buffer.concat(chunks).toString('utf8'));
}

/**
 * The routing snapshot a CTM status read implies. `mode` is one of legacy | primary | readthrough
 * | unknown; `unknown` is a REFUSAL (a status that could not be read or parsed, or a non-primary
 * assignment with no pinned digest to verify an answer against), never a licence to answer from
 * local data.
 */
function interpretStatus(body, fallbackReason) {
  const runtime = body && typeof body === 'object' ? body.runtime : null;
  if (!runtime || typeof runtime !== 'object' || Array.isArray(runtime)) {
    return { mode: 'unknown', reason: fallbackReason || 'population_status_malformed' };
  }
  if (runtime.configured !== true) return { mode: 'legacy', reason: 'population_unconfigured' };
  const roots = Array.isArray(runtime.roots) ? runtime.roots.filter((id) => typeof id === 'string' && id) : [];
  const self = typeof runtime.self === 'string' ? runtime.self : '';
  if (!self || roots.length === 0) return { mode: 'unknown', reason: 'population_assignment_incomplete' };
  const assignmentDigest = typeof runtime.assignmentDigest === 'string' && runtime.assignmentDigest ? runtime.assignmentDigest : null;
  const revision = Number.isSafeInteger(Number(runtime.revision)) ? Number(runtime.revision) : 0;
  if (roots[0] === self) return { mode: 'primary', reason: 'population_self_is_primary', self, primaryInstanceId: self, roots, assignmentDigest, revision };
  // A non-primary read is only safe against a PINNED assignment: without a digest there is nothing
  // to verify the answer against, so this is an unreadable configuration, never a licence to read.
  if (!assignmentDigest) return { mode: 'unknown', reason: 'population_assignment_unpinned' };
  return { mode: 'readthrough', reason: 'population_remote_primary', self, primaryInstanceId: roots[0], roots, assignmentDigest, revision };
}

function createPopulationReadClient(deps = {}) {
  const env = deps.env || null;
  const fetchImpl = deps.fetch
    || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const deadlineMs = Number.isFinite(deps.deadlineMs) && deps.deadlineMs > 0 ? Number(deps.deadlineMs) : DEFAULT_DEADLINE_MS;
  const maxResponseBytes = Number.isFinite(deps.maxResponseBytes) && deps.maxResponseBytes > 0 ? Number(deps.maxResponseBytes) : MAX_RESPONSE_BYTES;
  const maxRequestBytes = Number.isFinite(deps.maxRequestBytes) && deps.maxRequestBytes > 0 ? Number(deps.maxRequestBytes) : MAX_REQUEST_BYTES;
  const routeTtlMs = Number.isFinite(deps.routeTtlMs) && deps.routeTtlMs >= 0 ? Number(deps.routeTtlMs) : ROUTE_TTL_MS;
  // The whole-call budget, overridable exactly like every other bound above (a focused test proves
  // the expiry without waiting 1.5 s; production keeps the constant).
  const recallBudgetMs = Number.isFinite(deps.recallBudgetMs) && deps.recallBudgetMs > 0 ? Number(deps.recallBudgetMs) : RECALL_BUDGET_MS;
  const baseUrlOverride = _trimmed(deps.baseUrl);
  const tokenOverride = deps.token === undefined ? null : _trimmed(deps.token);

  let routeSnapshot = null;
  let routeInflight = null;
  let lastRoute = null;

  function endpoint() {
    const base = (baseUrlOverride || resolveCtmBaseUrl(env)).replace(/\/+$/, '');
    const token = tokenOverride === null ? resolveCtmToken(env) : tokenOverride;
    if (!base) return { ok: false, reason: 'population_ctm_base_missing', base: '', token: '' };
    if (!isLoopbackBaseUrl(base)) return { ok: false, reason: 'population_ctm_base_not_loopback', base: '', token: '' };
    return { ok: true, reason: '', base, token };
  }

  async function requestJson(url, { method, body, token, signal }) {
    if (!fetchImpl) throw new PopulationReadError('population_read_transport_unavailable', 'no fetch implementation is available');
    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined && Buffer.byteLength(payload, 'utf8') > maxRequestBytes) {
      throw new PopulationReadError('population_read_request_too_large', `population read request exceeded ${maxRequestBytes} bytes`);
    }
    const timer = new AbortController();
    const timerId = setTimeout(() => timer.abort(new Error('population_read_deadline')), deadlineMs);
    const combined = combineSignals([signal, timer.signal]);
    try {
      const response = await fetchImpl(url, {
        method,
        // A redirect would re-send the CTM credential to whatever Location names — refused.
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(payload === undefined ? {} : { body: payload }),
        ...(combined ? { signal: combined } : {}),
      });
      // The WHOLE body is read inside the deadline (15 s covers headers and payload alike).
      const parsed = await readCappedJson(response, maxResponseBytes);
      if (!response.ok || (parsed && parsed.ok === false)) {
        const code = _trimmed(parsed && (parsed.code || parsed.error || parsed.reason)) || `population_read_http_${response.status}`;
        throw new PopulationReadError(code, `population read refused by CTM (${response.status})`, { status: response.status, body: parsed });
      }
      return parsed;
    } catch (err) {
      throw mapTransportError(err, { callerSignal: signal, timer, deadlineMs });
    } finally {
      clearTimeout(timerId);
    }
  }

  async function fetchRoute() {
    if (!baseUrlOverride && tokenOverride === null && ctmApiDisabled(_flagsFor(env))) {
      return { mode: 'legacy', reason: 'population_ctm_api_disabled' };
    }
    const ep = endpoint();
    if (!ep.ok) return { mode: 'unknown', reason: ep.reason };
    if (!ep.token) return { mode: 'legacy', reason: 'population_no_ctm_credential' };
    try {
      const body = await requestJson(`${ep.base}${STATUS_PATH}`, { method: 'GET', token: ep.token });
      return interpretStatus(body, 'population_status_malformed');
    } catch (err) {
      return { mode: 'unknown', reason: (err && err.code) || 'population_status_unavailable', error: String((err && err.message) || err) };
    }
  }

  // Singleflight with a TTL, no timer: concurrent callers share ONE status read and a cached
  // snapshot is reused for routeTtlMs.
  async function route({ refresh = false } = {}) {
    const nowMs = now();
    if (!refresh && routeSnapshot && (nowMs - routeSnapshot.at) < routeTtlMs) return routeSnapshot.value;
    if (routeInflight) return routeInflight;
    routeInflight = fetchRoute()
      .then((value) => {
        routeSnapshot = { at: now(), value };
        lastRoute = value;
        return value;
      })
      .finally(() => { routeInflight = null; });
    return routeInflight;
  }

  function invalidate() {
    routeSnapshot = null;
  }

  // The LAST routing snapshot this client saw, WITHOUT dialling. A status call is a
  // passive read of process state — it must never trigger a population status request — so this
  // returns the snapshot the TTL still holds when there is one, else the last completed status read,
  // else `null` ("this process has never read a routing status").
  function cachedRoute() {
    if (routeSnapshot) return routeSnapshot.value;
    return lastRoute || null;
  }

  /**
   * One read. `handled: false` means "this machine is local for this read" (legacy, primary, or an
   * internal home-read context) — the caller runs its local path. `handled: true` means the home
   * owns the answer: `ok: true` carries `result`, and `ok: false` carries a TYPED refusal the
   * caller must surface as partial/error rather than substituting local data.
   *
   * Every outcome of THIS function is what `memda_memory_status`'s `population` block
   * reports (`last_readthrough_ok_at` / `last_refusal`), so the one wrapper below is the single
   * recording point — no helper needs to remember to stamp anything.
   */
  async function read(operation, payload = {}, options = {}) {
    // The wall clock around the WHOLE read, so the ledger row can carry the
    // real elapsed time. A no-dial refusal (route snapshot unusable, endpoint unusable) is quick but
    // not free — `ms: 0` claimed every one of them cost nothing, which is what made the home-
    // unavailable class invisible.
    const startedAt = now();
    const outcome = await readOnce(operation, payload, options);
    const finishedAt = now();
    noteReadthroughOutcome(operation, outcome, finishedAt, finishedAt - startedAt);
    return outcome;
  }

  async function readOnce(operation, payload = {}, options = {}) {
    if (isHomeRead()) return { handled: false, ok: true, reason: 'population_home_read', route: lastRoute };
    if (!OPERATION_SET.has(operation)) {
      return { handled: true, ok: false, code: 'population_read_operation_not_allowed', error: `operation not allowed: ${operation}`, route: lastRoute };
    }
    const snapshot = await route();
    if (snapshot.mode === 'legacy' || snapshot.mode === 'primary') return { handled: false, ok: true, route: snapshot };
    if (snapshot.mode === 'unknown') {
      return { handled: true, ok: false, code: 'population_read_unavailable', reason: snapshot.reason, error: snapshot.error || snapshot.reason || '', route: snapshot };
    }
    const ep = endpoint();
    if (!ep.ok) return { handled: true, ok: false, code: 'population_read_unavailable', reason: ep.reason, error: ep.reason, route: snapshot };
    const envelope = {
      v: WIRE_VERSION,
      operation,
      payload,
      assignmentDigest: snapshot.assignmentDigest || null,
      targetInstanceId: snapshot.primaryInstanceId,
    };
    try {
      const body = await requestJson(`${ep.base}${READ_PATH}`, { method: 'POST', body: envelope, token: ep.token, signal: options.signal });
      // The response is only trustworthy when CTM stamps the digest it pinned (and, when it names
      // one, the operation this read was for). A missing, wrong-typed or mismatched digest is a
      // refusal — never a clean result from an unverifiable answer — and it invalidates the cached
      // routing snapshot so the next call re-reads the current assignment.
      const digest = typeof body.assignmentDigest === 'string' ? body.assignmentDigest.trim() : '';
      if (!digest) {
        invalidate();
        return { handled: true, ok: false, code: 'population_read_digest_missing', error: 'population read response carried no assignment digest', route: snapshot };
      }
      if (digest !== snapshot.assignmentDigest) {
        invalidate();
        return { handled: true, ok: false, code: 'population_read_digest_mismatch', error: 'population assignment changed while the read was in flight', route: snapshot };
      }
      const responseOperation = typeof body.operation === 'string' ? body.operation.trim() : '';
      if (responseOperation && responseOperation !== operation) {
        invalidate();
        return { handled: true, ok: false, code: 'population_read_operation_mismatch', error: `population read answered ${responseOperation}, not ${operation}`, route: snapshot };
      }
      // Remember the home's own position (`home_position`) for the NEXT refusal's
      // `home_position_last_seen`. CTM currently re-stamps the response without this field, so the
      // value stays null until the CTM side forwards it.
      recordHomePosition(body);
      return { handled: true, ok: true, result: body.result, response: body, route: snapshot };
    } catch (err) {
      const code = (err && err.code) || 'population_read_unavailable';
      if (code === 'population_read_digest_mismatch' || code === 'population_read_digest_missing') invalidate();
      // Carry the CTM refusal's own detail (its `cause` sub-code, the `upstreamStatus` it
      // reported and the HTTP status of the refusal) so `partialFields` can surface
      // `home_refusal_detail`. Additive: `code` is exactly what it was.
      return { handled: true, ok: false, code, error: String((err && err.message) || err || ''), route: snapshot, ..._refusalDetail(err) };
    }
  }

  /**
   * The FAN-OUT, beside `read()`. `handled: false` means "this machine is local for this
   * read" (the flag is off, we are inside a home read, the operation is not one of the four, or this
   * machine has no assignment) — the caller runs today's path unchanged. `handled: true, ok: true`
   * carries the CTM's `members` legs; `handled: true, ok: false` is a TYPED refusal of the fan-out
   * itself, under which every member counts as unavailable.
   *
   * NO DIGEST CHECK. A `scope:'members'` request is addressed to nobody in particular and carries no
   * assignment digest, so the digest/operation verification `read()` applies does not apply —
   * there is no single pinned answer to verify.
   */
  async function readMembers(operation, payload = {}, options = {}) {
    const outcome = await readMembersOnce(operation, payload, options);
    noteFanoutOutcome(operation, outcome, now());
    return outcome;
  }

  async function readMembersOnce(operation, payload = {}, options = {}) {
    if (!fanoutEnabled(env)) return { handled: false, reason: 'population_fanout_disabled' };
    if (isHomeRead()) return { handled: false, reason: 'population_home_read' };
    if (!FANOUT_OPERATION_SET.has(operation) && !CORE_READ_FANOUT_OPERATION_SET.has(operation)) {
      return { handled: false, reason: 'population_fanout_operation_not_allowed' };
    }
    const snapshot = await route();
    if (snapshot.mode === 'legacy' || snapshot.mode === 'unknown') return { handled: false, reason: snapshot.reason || snapshot.mode };
    const ep = endpoint();
    if (!ep.ok) return { handled: true, ok: false, code: 'population_read_unavailable', reason: ep.reason, error: ep.reason, members: [], route: snapshot };
    const requested = Number.isFinite(options.deadlineMs) && options.deadlineMs > 0 ? Number(options.deadlineMs) : MEMBER_READ_DEADLINE_MS;
    const envelope = { v: WIRE_VERSION, operation, payload, scope: 'members', deadlineMs: requested };
    try {
      const body = await requestJson(`${ep.base}${READ_PATH}`, { method: 'POST', body: envelope, token: ep.token, signal: options.signal });
      // Only an answer that actually CARRIES member legs is a fan-out answer. A CTM that predates the
      // fan-out (or is mid-restart) answers an ordinary home read here — its body carries a `result`
      // and no `members` — and counting that as "zero members" would silently drop the home's rows
      // and call the answer complete. It is refused as "not a fan-out answer" instead, so the caller
      // keeps today's read-through path.
      if (!body || typeof body !== 'object' || !Array.isArray(body.members)) {
        if (body && body.ok !== false) return { handled: false, ok: true, reason: 'population_fanout_unsupported', route: snapshot };
        const code = _trimmed(body && (body.code || body.error || body.reason)) || 'population_read_unavailable';
        return { handled: true, ok: false, code, error: 'population read refused the member fan-out', members: [], route: snapshot };
      }
      return { handled: true, ok: true, members: body.members, route: snapshot };
    } catch (err) {
      return { handled: true, ok: false, code: (err && err.code) || 'population_read_unavailable', error: String((err && err.message) || err || ''), members: [], route: snapshot };
    }
  }

  function describeRoute(snapshot) {
    if (!snapshot) return null;
    return {
      mode: snapshot.mode,
      reason: snapshot.reason || '',
      primaryInstanceId: snapshot.primaryInstanceId || '',
      assignmentDigest: snapshot.assignmentDigest || null,
      revision: snapshot.revision || 0,
    };
  }

  return {
    read,
    readMembers,
    route,
    invalidate,
    cachedRoute,
    endpoint,
    describeRoute,
    recallBudgetMs,
    constants: { WIRE_VERSION, READ_PATH, STATUS_PATH, DEFAULT_DEADLINE_MS, ROUTE_TTL_MS, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES },
  };
}

let singleton = null;

function configureForTests(deps = {}) {
  singleton = createPopulationReadClient(deps);
  return singleton;
}

function _resetForTests() {
  singleton = null;
  lastHomePositionSeen = null;
  lastReadthroughOkAt = null;
  lastRefusal = null;
  lastNamedTransport = '';
  fanoutLastAt = null;
  fanoutMembers.clear();
}

function getClient() {
  if (!singleton) singleton = createPopulationReadClient();
  return singleton;
}

function provenance(operation, outcome, extra = {}) {
  const route = (outcome && outcome.route) || null;
  return {
    operation,
    ok: Boolean(outcome && outcome.ok),
    code: (outcome && outcome.code) || '',
    instanceId: (route && route.primaryInstanceId) || '',
    assignmentDigest: (route && route.assignmentDigest) || null,
    ...extra,
  };
}

// ---- The LOCAL PARTIAL fallback -------------------------------------------------
//
// When the home cannot be reached, the SAME local handler the legacy/primary
// path would run answers, WRAPPED AS PARTIAL — `partial: true` says the rows are this box's replica,
// `home_refusal` names why the home did not answer, `replica_position` is this box's local `brain_vv`
// (per origin) and `home_position_last_seen` is the last home position this process saw. NEVER zero
// rows for a query the replica can answer, and NEVER presented as the home's answer. The mode gate is
// untouched: `legacy` (unconfigured) and `primary` boxes never reach here (their reads stay local).

// The last `home_position` a home answer carried (`home_position_last_seen`). Process memory by
// design — the position is a hint about the replica's lag, not durable state.
let lastHomePositionSeen = null;

// ---- The last READ OUTCOME, for `memda_memory_status`'s `population` block ----------
//
// The "one status call answers 'what is this box seeing?'" needs no new probe: the client
// already observes every read-through outcome, so `last_readthrough_ok_at` is stamped on every
// SUCCESSFUL home answer and `last_refusal` on every TYPED refusal, both from `noteReadthroughOutcome`
// (the ONE recording point, called by the client's `read()` wrapper and by the whole-call budget).
// Process memory by design — this is what this box has SEEN, not durable state.
let lastReadthroughOkAt = null;
let lastRefusal = null;
// The transport the last CTM answer NAMED ('' when it named none). Today no path names one — see
// `_namedTransport` — so this stays '' in production and `_transportFor` reports the honest fallback.
let lastNamedTransport = '';

// ---- durable member-outcome recording --------------
//
// The DURABLE half of the same two recording points. Measurements showed every member/home
// outcome above lived ONLY in this process's memory, so a home that is unreachable for a while —
// returning `internal_caller_proof_required` — left no trace a later reader could find. Both functions below
// now also hand each outcome to the usage ledger (`.memory_read_member_outcomes`, migration 111,
// through lib/mcp-usage.js's recordMemberOutcome), which flushes on the daemon's existing 60 s
// usage writer. Recording is best-effort by construction (recordMemberOutcome never throws) and
// changes nothing about what these functions report or return.

/** The routing home this process currently believes in — the SAME value `populationStatus()` reports
 * as `home`. The outcome's own routing snapshot wins; an outcome produced by the whole-call budget
 * race (which carries `route: null`) falls back to the client's cached route. Never dials. */
function _routingHome(outcome) {
  const route = (outcome && outcome.route) || null;
  const named = route && typeof route.primaryInstanceId === 'string' ? route.primaryInstanceId : '';
  if (named) return named;
  try {
    const client = getClient();
    const cached = client && typeof client.cachedRoute === 'function' ? client.cachedRoute() : null;
    return cached && typeof cached.primaryInstanceId === 'string' ? cached.primaryInstanceId : '';
  } catch {
    return ''; // expected: an injected client without cachedRoute() — an unknown home is reported as unknown, never guessed
  }
}

/** The outcome dimension of one leg: a deadline/timeout code is `timeout`, any other refusal is
 * `refused`, and a success is `empty` when the leg carried no rows. */
function _memberOutcomeFor(ok, count, code) {
  if (ok === true) return count > 0 ? 'ok' : 'empty';
  return code === 'member_deadline' || code === 'population_read_timeout' ? 'timeout' : 'refused';
}

function noteReadthroughOutcome(operation, outcome, at, ms) {
  // `handled !== true` is not a read-through outcome at all: a legacy/primary box (or the internal
  // home-read context) keeps everything local, so it neither stamps an ok time nor records a refusal.
  if (!outcome || outcome.handled !== true) return;
  const named = _namedTransport(outcome);
  if (named) lastNamedTransport = named;
  const ok = outcome.ok === true;
  // A refusal decided BEFORE any dial carries the routing snapshot's own
  // reason as its code (the cause was thrown away, so the hub's `unknown` mode could not be
  // read back), falling back to the protocol code for a post-dial refusal, which names none.
  const code = ok ? '' : String(outcome.reason || outcome.code || 'population_read_unavailable');
  // The duration the caller measured around the whole read; an unmeasured caller (the whole-call
  // budget race in lib/population-recall.js) passes none and keeps today's 0.
  const measuredMs = Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
  recordMemberOutcome({
    operation,
    // The home is who this read was addressed to; `unknown` is the honest answer when no routing
    // snapshot named one, and never a substituted local id.
    member: _routingHome(outcome) || 'unknown',
    role: 'home',
    outcome: ok ? 'ok' : _memberOutcomeFor(false, 0, code),
    code,
    ms: measuredMs,
  });
  if (ok) {
    lastReadthroughOkAt = new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
    return;
  }
  lastRefusal = code;
}

// ---- The last FAN-OUT outcome, for the same `population` block --------------------
//
// `fanout: { enabled, last_at, members: [{ instanceId, last_ok_at, last_code }] }` — the last outcome
// PER MEMBER this process saw, recorded by `readMembers`' own wrapper (the ONE recording point), plus
// at most FANOUT_STATUS_MAX_MEMBERS entries. Process memory by design; nothing here dials.
let fanoutLastAt = null;
// instanceId -> { instanceId, last_ok_at, last_code }, insertion order = most recently reported first.
const fanoutMembers = new Map();

/** How many rows one member leg carried. The CTM's own `count` wins when present; otherwise
 * the member's raw answer is measured with the operation's own extractor, so an `ok` leg that carried
 * nothing is honestly `empty` rather than a guessed `ok`. */
function _memberRowCount(operation, member) {
  if (Number.isFinite(member && member.count)) return Number(member.count);
  const extract = MEMBER_ROW_EXTRACTORS[operation];
  if (typeof extract !== 'function') return 0;
  try {
    const rows = extract(member && member.result);
    return Array.isArray(rows) ? rows.length : 0;
  } catch {
    return 0; // expected: a member answer of an unexpected shape is "no rows I can count", never a thrown read
  }
}

/** Record one `readMembers` outcome for `memda_memory_status`. Non-events (`handled !== true`) are
 * ignored; a CTM-wide refusal names no per-member outcome, so only `last_at` moves for it.
 *
 * Every leg is ALSO handed to the durable member ledger, and a CTM-wide refusal (no `members[]`
 * at all) records ONE row under member `ctm` / role `home` — that refusal is exactly the case that
 * would otherwise go unrecorded, so it must not be the one case with no row. */
function noteFanoutOutcome(operation, outcome, at) {
  if (!outcome || outcome.handled !== true) return;
  const iso = new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
  fanoutLastAt = iso;
  // The route's own member list — what the assignment says the pool IS.
  // `null` when the outcome carried no snapshot (or one without roots), in which case no row can be
  // called unlisted and every leg keeps its own code.
  const route = (outcome && outcome.route) || null;
  const routeMembers = route && Array.isArray(route.roots) ? route.roots : null;
  if (outcome.ok !== true || !Array.isArray(outcome.members)) {
    // The fan-out itself was refused: no member answered, and the refusal is the whole-call outcome.
    // The row names THIS instance — `_selfInstanceId()`, blank when identity is
    // unknown, which recordMemberOutcome files as `unknown`. The literal `'ctm'` was not a machine,
    // so every such row collapsed onto one fake peer (`g1`-style rows were unreadable).
    const code = String(outcome.code || 'population_read_unavailable');
    recordMemberOutcome({ operation, member: _selfInstanceId(), role: 'home', outcome: _memberOutcomeFor(false, 0, code), code, ms: 0 });
    return;
  }
  const home = _routingHome(outcome);
  for (const member of outcome.members) {
    if (!member || typeof member !== 'object') continue;
    const instanceId = member.instanceId === undefined || member.instanceId === null ? '' : String(member.instanceId);
    if (!instanceId) continue;
    const ok = member.ok === true;
    // The home-leg is the member the pool routes home to; every other leg is a peer. One
    // value, read from the same snapshot `populationStatus()` reports.
    // A leg naming a machine the route does not list is flagged — a stale or
    // foreign member id is the anomaly this code could not name, and it must not blend into the pool's own
    // rows. The row is still written (the read really happened); only its code changes.
    const listed = routeMembers === null || routeMembers.includes(instanceId);
    const code = listed ? (ok ? '' : String(member.code || 'member_unavailable')) : 'member_unlisted';
    recordMemberOutcome({
      operation,
      member: instanceId,
      role: home && instanceId === home ? 'home' : 'peer',
      outcome: _memberOutcomeFor(ok, _memberRowCount(operation, member), code),
      code,
      ms: Number.isFinite(member.ms) ? Number(member.ms) : 0,
    });
    const previous = fanoutMembers.get(instanceId);
    // Re-insert so the cap below drops the LEAST recently reported member.
    fanoutMembers.delete(instanceId);
    fanoutMembers.set(instanceId, {
      instanceId,
      last_ok_at: ok ? iso : ((previous && previous.last_ok_at) || null),
      last_code: ok ? '' : String(member.code || 'member_unavailable'),
    });
  }
  while (fanoutMembers.size > FANOUT_STATUS_MAX_MEMBERS) {
    const oldest = fanoutMembers.keys().next();
    if (oldest.done) break;
    fanoutMembers.delete(oldest.value);
  }
}

/** The `fanout` block. Passive: it reports the flag and what this process has seen, never a dial. */
function fanoutStatus(env) {
  return {
    enabled: fanoutEnabled(env),
    last_at: fanoutLastAt,
    members: [...fanoutMembers.values()].map((entry) => ({ ...entry })),
  };
}

// This box's own `brain_vv` — `{origin: max_seq}`. Read through lib/brain-events (the sanctioned
// seam back into brain.js: this module is `packages/agent/lib`, which may not require brain.js directly).
function _readReplicaVv() {
  try {
    const db = require('./brain-events').getDb();
    const rows = db.prepare('SELECT origin_instance_id, max_seq FROM brain_vv ORDER BY origin_instance_id ASC').all();
    const position = {};
    for (const row of rows) {
      const origin = String((row && row.origin_instance_id) || '');
      if (origin) position[origin] = Number(row && row.max_seq) || 0;
    }
    return position;
  } catch {
    return {}; // expected: no brain handle yet (bootstrap) or a brain without brain_vv — make no position claim rather than fail a read
  }
}

// Report the HOME origin's row when the home origin is known, else every origin the replica
// holds. The home origin is known once a home answer has named it (`home_position_last_seen`).
function _replicaPosition() {
  const vv = _readReplicaVv();
  if (lastHomePositionSeen) {
    const scoped = {};
    for (const origin of Object.keys(lastHomePositionSeen)) {
      if (Object.prototype.hasOwnProperty.call(vv, origin)) scoped[origin] = vv[origin];
    }
    if (Object.keys(scoped).length) return scoped;
  }
  return vv;
}

/** The HOME's OWN position `{origin, seq}` (or null) — the home serve path stamps this. The
 * origin is the identity this brain's capture triggers stamp (`brain_local_identity.instance_id`). */
function homePosition() {
  try {
    const db = require('./brain-events').getDb();
    const identity = db.prepare('SELECT instance_id FROM brain_local_identity WHERE id = 1').get();
    const origin = String((identity && identity.instance_id) || '');
    if (!origin) return null;
    const row = db.prepare('SELECT max_seq FROM brain_vv WHERE origin_instance_id = ?').get(origin);
    if (!row) return null;
    return { origin, seq: Number(row.max_seq) || 0 };
  } catch {
    return null; // expected: no brain handle, or a pre-identity brain with no brain_local_identity — the home simply omits its position
  }
}

// Remember the home's own position from a home answer. Tolerant: a home (or a CTM layer) that omits
// the field leaves the last-seen value untouched.
function recordHomePosition(body) {
  const position = body && typeof body === 'object' ? body.home_position : null;
  if (!position || typeof position !== 'object' || Array.isArray(position)) return;
  if (typeof position.origin !== 'string' || !position.origin) return;
  lastHomePositionSeen = { [position.origin]: Number(position.seq) || 0 };
}

// ---- The `memda_memory_status.population` block -------------------------------------
//
// ONE status call answers "what is this box seeing?". It reads ONLY in-process state (the cached
// routing snapshot, the last read outcome, the last home position) plus this box's own `brain_vv` —
// it never dials CTM to observe, so a status call can neither start a read-through nor be delayed by
// one. A process with no CTM credential, no cached route and no brain still renders the FULL shape.

const KNOWN_TRANSPORTS = new Set(['link', 'direct', 'none']);

/**
 * The transport the CTM answer NAMES, when it names one ('' otherwise). Today it never does: the link
 * and direct paths both return the SAME body (`provenance: { source: 'population-primary', … }`, no
 * transport field), so Memda cannot observe which one served a read — this is a forward-compatible
 * hook, and the value `populationStatus()` reports today is the honest `_transportFor` fallback.
 */
function _namedTransport(outcome) {
  const body = outcome && outcome.response;
  if (!body || typeof body !== 'object') return '';
  const direct = typeof body.transport === 'string' ? body.transport.trim().toLowerCase() : '';
  if (KNOWN_TRANSPORTS.has(direct)) return direct;
  const provenance = body.provenance && typeof body.provenance === 'object' ? body.provenance : null;
  const viaProvenance = provenance && typeof provenance.transport === 'string' ? provenance.transport.trim().toLowerCase() : '';
  return KNOWN_TRANSPORTS.has(viaProvenance) ? viaProvenance : '';
}

/**
 * `unknown` is the honest answer whenever the CTM answer does not name the transport; `none` is the one
 * case Memda can decide for itself — a legacy/primary box's reads never leave this process, so no
 * read-through transport exists to name.
 */
function _transportFor(snapshot) {
  if (lastNamedTransport) return lastNamedTransport;
  const mode = snapshot && snapshot.mode;
  return mode === 'legacy' || mode === 'primary' ? 'none' : 'unknown';
}

/** The `mode`, narrowed to the four values the block may carry (`unknown` for anything else). */
function _statusMode(snapshot) {
  const mode = snapshot && snapshot.mode;
  return mode === 'legacy' || mode === 'primary' || mode === 'readthrough' ? mode : 'unknown';
}

/**
 * The `population` status block. NEVER throws and NEVER dials: with no cached routing snapshot
 * this reports `mode: 'unknown'` (never a fresh CTM status read), and with no brain the positions are
 * empty rather than a failure. The shape is always complete.
 */
function populationStatus() {
  try {
    // A DI'd/injected client without the passive accessor reports `unknown` rather than blowing up —
    // `cachedRoute()` is the ONLY client method this block calls, and it never fetches.
    const client = getClient();
    const snapshot = client && typeof client.cachedRoute === 'function' ? client.cachedRoute() : null;
    return {
      mode: _statusMode(snapshot),
      home: snapshot && typeof snapshot.primaryInstanceId === 'string' && snapshot.primaryInstanceId ? snapshot.primaryInstanceId : null,
      transport: _transportFor(snapshot),
      last_readthrough_ok_at: lastReadthroughOkAt,
      last_refusal: lastRefusal,
      replica_position: _replicaPosition(),
      // The field: the last home position this process saw, keyed by origin (the same value the
      // partial envelope carries), `null` when no home answer has ever named one.
      home_position_last_seen: lastHomePositionSeen,
      // The federated read's own block.
      fanout: fanoutStatus(),
    };
  } catch {
    // expected: status must render with no client and no brain — an empty block beats a thrown status
    return {
      mode: 'unknown',
      home: null,
      transport: 'unknown',
      last_readthrough_ok_at: null,
      last_refusal: null,
      replica_position: {},
      home_position_last_seen: null,
      fanout: fanoutStatus(),
    };
  }
}

/**
 * The DETAIL behind the last home refusal, threaded from the CTM refusal
 * body (`cause`, `upstreamStatus`) and the refusal's own HTTP status by `readOnce`'s catch. Additive
 * — it never changes `home_refusal`. `null` when nothing at all is known (a purely local/synthetic
 * outcome with no CTM refusal behind it), so a caller can tell "no detail" from "detail with no
 * cause".
 */
function _refusalDetailValues(outcome) {
  const cause = outcome && typeof outcome.refusalCause === 'string' && outcome.refusalCause ? outcome.refusalCause : null;
  const upstream = outcome && Number.isInteger(outcome.refusalUpstreamStatus) ? outcome.refusalUpstreamStatus : null;
  const http = outcome && Number.isInteger(outcome.refusalHttpStatus) ? outcome.refusalHttpStatus : null;
  if (cause === null && upstream === null && http === null) return null;
  return { cause, upstream_status: upstream, http_status: http };
}

/** The partial marker, spread into a surface's own result shape. */
function partialFields(outcome) {
  const route = (outcome && outcome.route) || null;
  return {
    ok: true,
    partial: true,
    answered_by: 'local-replica',
    home: (route && route.primaryInstanceId) || '',
    home_refusal: (outcome && outcome.code) || '',
    // Additive; `null` unless the refusal actually carried a CTM detail.
    home_refusal_detail: _refusalDetailValues(outcome),
    replica_position: _replicaPosition(),
    home_position_last_seen: lastHomePositionSeen,
  };
}

/** The partial `readThrough`/source block for one operation. */
function partialProvenance(operation, outcome, extra = {}) {
  return { operation, ...partialFields(outcome), ...extra };
}

/** The coverage gap that says WHY this answer is not the pool's. */
function homeUnavailableCoverage() {
  return {
    complete: false,
    gaps: [{ code: 'home_unavailable', detail: "answered from this box's replica; the home was unreachable", next: null }],
  };
}

/** This machine's own id from the cached routing snapshot (`''` when unknown) — the `instanceId` the
 * self leg is labelled with. Never a dial: `readMembers` has just cached the snapshot it read. */
function _selfInstanceId() {
  try {
    const client = getClient();
    const snapshot = client && typeof client.cachedRoute === 'function' ? client.cachedRoute() : null;
    return snapshot && typeof snapshot.self === 'string' ? snapshot.self : '';
  } catch {
    return ''; // expected: no client yet — the self leg is simply unlabelled, never a failed read
  }
}

// ---- mcp-server integration helpers ------------------------------------------------------------

// For `memory.search`: run the caller's local search and mark the answer partial. The local
// result already carries the LOCAL plugin fanout, so nothing is fused a second time here.
async function partialMemorySearch(outcome, local) {
  const localResult = typeof local === 'function' ? await local() : null;
  const base = localResult && typeof localResult === 'object' && !Array.isArray(localResult) ? localResult : {};
  const results = Array.isArray(base.results) ? base.results : [];
  const baseSource = base.source && typeof base.source === 'object' && !Array.isArray(base.source) ? base.source : {};
  const block = partialProvenance('memory.search', outcome);
  return {
    ...base,
    results,
    // The fields ride the `source` block AND its `readThrough` provenance (the key every
    // existing consumer reads), so `source.partial` is loud and `source.readThrough` stays non-null.
    source: { ...baseSource, ...block, source: 'memda-memory', count: results.length, readThrough: block },
    coverage: homeUnavailableCoverage(),
  };
}

/**
 * The FEDERATED `memory.search`: this box's own read (the caller's local search, which already
 * carries the LOCAL plugin fanout) merged with every member leg by reciprocal rank. The result keeps
 * `searchMemdaMemories()`'s exact shape; `source.partial` is true and `coverage` names the members
 * that did not answer, so a partial pool read is never dressed up as the pool's whole answer.
 */
async function _memorySearchFanout(fan, { limit, local }) {
  const localResult = typeof local === 'function' ? await local() : null;
  const localBase = localResult && typeof localResult === 'object' && !Array.isArray(localResult) ? localResult : {};
  const localRows = Array.isArray(localBase.results) ? localBase.results : [];
  const selfId = _selfInstanceId();
  const legs = _fanoutLegs('memory.search', fan, selfId, localRows);
  const results = mergeMemberLegs('memory.search', legs, limit);
  const coverage = _fanoutCoverage(selfId, fan, legs);
  const localSource = localBase.source && typeof localBase.source === 'object' && !Array.isArray(localBase.source) ? localBase.source : {};
  return {
    ...localBase,
    results,
    source: {
      ...localSource,
      source: 'memda-memory',
      ok: true,
      count: results.length,
      partial: !coverage.complete,
      readThrough: _fanoutProvenance('memory.search', coverage),
    },
    coverage,
  };
}

/**
 * The raw `memory.search` prelude for searchMemdaMemories(). Returns null when this machine is
 * local for the read (so the existing local path runs unchanged), otherwise the FUSED result in
 * searchMemdaMemories()'s exact shape: the home's RAW search result plus the LOCAL plugin fanout
 * (plugin search providers are never forwarded to the home). When the home is unreachable, `local`
 * (the caller's own local search, passed IN so this module holds no edge into it) answers and the
 * result carries the partial envelope — NEVER zero rows, NEVER presented as the home's.
 *
 * The optional 5th parameter carries the CALLER's remaining budget and its
 * `AbortSignal` into the member fan-out. Omitted (`undefined`) ⇒ the fixed `MEMBER_READ_DEADLINE_MS`
 * and no signal, byte for byte as before. Given, the budget is clamped to
 * `[1, MEMBER_READ_DEADLINE_MS]` and the SAME signal tears down the fan-out request and the home
 * `read()` fallback, so a slow caller can never leave work running past its own deadline.
 */
async function remoteMemorySearch({ query, limit, filters = {}, hybrid = true, terms, embeddingTimeoutMs, plugins = true } = {}, fanout = null, isStatePair = null, local = null, { deadlineMs, signal } = {}) {
  // The FEDERATED read first — local ∪ every other pool member. `handled:false` keeps
  // the earlier path below byte for byte (unconfigured, flag off, or a CTM that has no fan-out).
  // An OMITTED deadline (`undefined`/NaN) keeps the fixed 8,000 ms byte for byte; any given number
  // is clamped into `[1, 8,000]` (never 0, never past the envelope ceiling), and `signal` rides
  // `requestJson`'s combined signal (`undefined` ⇒ today's exact dial).
  const fanoutDeadlineMs = Number.isFinite(deadlineMs)
    ? Math.min(MEMBER_READ_DEADLINE_MS, Math.max(1, Math.floor(deadlineMs)))
    : MEMBER_READ_DEADLINE_MS;
  const fan = await getClient().readMembers('memory.search', { query, limit, filters, hybrid, terms, embeddingTimeoutMs }, { deadlineMs: fanoutDeadlineMs, signal });
  if (fan.handled) return _memorySearchFanout(fan, { limit, local });
  const outcome = await getClient().read('memory.search', { query, limit, filters, hybrid, terms, embeddingTimeoutMs }, { signal });
  if (!outcome.handled) return null;
  if (!outcome.ok) return partialMemorySearch(outcome, local);
  // The plugin fanout is passed IN (mcp-server already owns that dependency): this module holds no
  // edge into the plugin/embeddings stack, which keeps the memory read path free of a dependency
  // cycle through chat.js -> lib/brain-service.js.
  const plugin = plugins && outcome.ok && fanout
    ? await fanout.searchPluginProviders({ query, limit, filters })
    : { results: [], sources: {}, gaps: [] };
  // Context mode (the SAME rule the local path applies): a provider row carries no proven
  // lineage head, so a journal/diary state pair is withheld BEFORE fusion — it must never
  // masquerade as current state. The predicate is passed IN by mcp-server (this module holds no
  // edge into brain/current-state-memory); with no predicate supplied, context mode admits ZERO
  // provider rows rather than admitting an unproven one. Ordinary (non-context) reads are
  // untouched: every provider row is fused exactly as before.
  const pluginResults = filters.current_state === true
    ? (typeof isStatePair === 'function' ? plugin.results.filter((memory) => !isStatePair(memory)) : [])
    : plugin.results;
  const remote = outcome.ok && outcome.result && typeof outcome.result === 'object' ? outcome.result : {};
  let results = Array.isArray(remote.results) ? remote.results : [];
  if (plugins && fanout) results = fanout.fusePluginResults(results, pluginResults, limit);
  const remoteSource = remote.source && typeof remote.source === 'object' ? remote.source : {};
  return {
    results,
    vector_search_used: Boolean(remote.vector_search_used),
    pluginSources: plugin.sources,
    pluginGaps: plugin.gaps,
    source: {
      ...remoteSource,
      source: 'memda-memory',
      ok: Boolean(outcome.ok && remoteSource.ok !== false),
      count: results.length,
      ...(outcome.ok ? {} : { reason: outcome.code, error: outcome.error || '' }),
      readThrough: provenance('memory.search', outcome),
    },
  };
}

/**
 * The `basic.tool` prelude for executeTool(). `{handled:false}` (the common answer: local machine,
 * or a tool outside the closed set) leaves the existing switch, worker offload and error handling
 * completely untouched. On a home refusal, `local` (the caller's own local tool dispatch, passed IN
 * so this module holds no edge into it) answers and the result carries the partial envelope.
 */
async function basicToolPrelude(name, args = {}, local = null) {
  if (!BASIC_TOOL_SET.has(name)) return { handled: false };
  const outcome = await getClient().read('basic.tool', { name, args });
  if (!outcome.handled) return { handled: false, reason: outcome.reason || '' };
  if (!outcome.ok) {
    const localResult = typeof local === 'function' ? await local() : null;
    const base = localResult && typeof localResult === 'object' && !Array.isArray(localResult) ? localResult : { results: [] };
    const baseSource = base.source && typeof base.source === 'object' && !Array.isArray(base.source) ? base.source : {};
    const readThrough = partialProvenance('basic.tool', outcome, { tool: name });
    return { handled: true, result: { ...base, source: { ...baseSource, ...readThrough }, readThrough, coverage: homeUnavailableCoverage() } };
  }
  const result = outcome.result;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return { handled: true, result: { ...result, readThrough: provenance('basic.tool', outcome, { tool: name }) } };
  }
  return { handled: true, result };
}

// ---- Step A: the AGENT-MEMORY RECALL/READ read-through lived here -----------------
// and moved VERBATIM to
// ./population-recall.js, which is re-exported from the bottom of this file under the same names.

/** The FEDERATED `context.entities`: this box's local entity search merged with every member
 * leg, in the same shape the local (ok) branch returns, plus the coverage block. */
async function _entitiesFanout(fan, limit, local) {
  const base = await local();
  const localBase = base && typeof base === 'object' && !Array.isArray(base) ? base : {};
  const localRows = Array.isArray(localBase.results) ? localBase.results : [];
  const selfId = _selfInstanceId();
  const legs = _fanoutLegs('context.entities', fan, selfId, localRows);
  const results = mergeMemberLegs('context.entities', legs, limit);
  const coverage = _fanoutCoverage(selfId, fan, legs);
  return {
    ...localBase,
    source: 'memda-entities',
    results,
    count: results.length,
    reason: '',
    error: '',
    readThrough: _fanoutProvenance('context.entities', coverage),
    coverage,
  };
}

/** The `context.entities` prelude for lookupMemdaContext()'s entity leg, with the existing local
 * helper as its fallback (and its answer on a home refusal — a partial). */
async function contextEntities(name, limit, local) {
  // The federated read first — local entities ∪ every member's, deduped by id/name.
  const fan = await getClient().readMembers('context.entities', { name, limit }, { deadlineMs: MEMBER_READ_DEADLINE_MS });
  if (fan.handled) return _entitiesFanout(fan, limit, local);
  const outcome = await getClient().read('context.entities', { name, limit });
  if (!outcome.handled) return local();
  if (!outcome.ok) {
    const base = await local();
    const results = Array.isArray(base && base.results) ? base.results : [];
    return {
      ...(base && typeof base === 'object' ? base : {}),
      source: 'memda-entities',
      results,
      count: results.length,
      reason: '',
      error: '',
      ...partialFields(outcome),
      readThrough: partialProvenance('context.entities', outcome),
      coverage: homeUnavailableCoverage(),
    };
  }
  const result = outcome.result && typeof outcome.result === 'object' ? outcome.result : {};
  const results = Array.isArray(result.results) ? result.results : [];
  return { ...result, results, count: results.length, readThrough: provenance('context.entities', outcome) };
}

/**
 * The FEDERATED `context.knowledge`. `remote: false` in the sense the caller already knows
 * (each member's own home recorded ITS recall), while `recallIds` names exactly the merged facts THIS
 * box produced (`served_by` includes self), so the caller records only those and never double-counts a
 * member's facts as its own. A fact only a member holds is not recorded here at all.
 */
async function _knowledgeFanout(fan, limit, local) {
  const localResult = await local();
  const localRows = Array.isArray(localResult) ? localResult : [];
  const selfId = _selfInstanceId();
  const legs = _fanoutLegs('context.knowledge', fan, selfId, localRows);
  const facts = mergeMemberLegs('context.knowledge', legs, limit);
  const coverage = _fanoutCoverage(selfId, fan, legs);
  return {
    facts,
    remote: false,
    recallIds: facts
      .filter((fact) => !selfId || (Array.isArray(fact.served_by) && fact.served_by.includes(selfId)))
      .map((fact) => fact.id)
      .filter((id) => id !== undefined && id !== null),
    readThrough: _fanoutProvenance('context.knowledge', coverage),
    coverage,
  };
}

/**
 * The `context.knowledge` prelude for lookupMemdaContext()'s knowledge leg. `remote: true` means
 * the home produced the facts AND already recorded the knowledge recall (the caller must not
 * record it a second time locally). A home failure runs `local` and returns its facts with the
 * partial envelope (`remote: false`, so the caller still records the recall for local facts).
 */
async function knowledgeLeg({ query, limit = 5 } = {}, local) {
  // The federated read first — local facts ∪ every member's.
  const fan = await getClient().readMembers('context.knowledge', { query, limit }, { deadlineMs: MEMBER_READ_DEADLINE_MS });
  if (fan.handled) return _knowledgeFanout(fan, limit, local);
  const outcome = await getClient().read('context.knowledge', { query, limit });
  if (!outcome.handled) return { facts: await local(), remote: false, readThrough: null };
  if (!outcome.ok) {
    return { facts: await local(), remote: false, readThrough: partialProvenance('context.knowledge', outcome), coverage: homeUnavailableCoverage() };
  }
  const result = outcome.result && typeof outcome.result === 'object' ? outcome.result : {};
  const facts = Array.isArray(result.facts) ? result.facts : Array.isArray(result) ? result : [];
  return { facts, remote: true, readThrough: provenance('context.knowledge', outcome) };
}

/**
 * The same `context.knowledge` leg with its LOCAL fallback already composed: `deps.withDeadline`
 * bounds the local knowledge search by the source budget and turns an expiry into the caller's
 * exact typed timeout payload, while `deps.searchKnowledge` receives the query, the limit and the
 * embedding budget. The read-through routing itself stays in knowledgeLeg() — a handled remote
 * outcome never calls either local dependency.
 */
async function searchKnowledgeLeg({ query, limit = 5, embeddingTimeoutMs, sourceTimeoutMs } = {}, deps = {}) {
  const { searchKnowledge, withDeadline } = deps;
  return knowledgeLeg({ query, limit }, () => withDeadline(
    // This leg IS the auto-context knowledge read, so the current-state selection is FIXED
    // here — never a caller switch (the wire payload stays the closed `{query, limit}` projection).
    () => searchKnowledge({ query, limit, embeddingTimeoutMs, context_selection: true }),
    sourceTimeoutMs,
    ({ duration_ms, timeout_ms }) => ({
      timed_out: true,
      duration_ms,
      timeout_ms,
      reason: 'knowledge_search_timeout',
      error: `Knowledge search exceeded ${timeout_ms}ms`,
    })
  ));
}

/**
 * The `basic.tool` memda_user_profile prelude for buildContextHint()'s async profile leg. The
 * caller's own `local` factory builds the exact argument object it would have built itself — and on
 * a home refusal it builds the answer too, marked partial.
 */
async function profileLeg(profileArgs, local) {
  const outcome = await getClient().read('basic.tool', { name: 'memda_user_profile', args: profileArgs });
  if (!outcome.handled) return { profile: local(profileArgs), readThrough: null };
  if (!outcome.ok) {
    return { profile: local(profileArgs), readThrough: partialProvenance('basic.tool', outcome, { tool: 'memda_user_profile' }), coverage: homeUnavailableCoverage() };
  }
  const profile = outcome.result && typeof outcome.result === 'object' ? outcome.result : null;
  return { profile, readThrough: provenance('basic.tool', outcome, { tool: 'memda_user_profile' }) };
}

// ---- brain-service integration helpers ---------------------------------------------------------

// Every result handed back is JSON-parsed fresh data (or a fresh spread): a caller can never mutate
// state the home or this client still holds.
function _isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function _allowlistedRead(operation, payload, local, options = {}) {
  const outcome = await getClient().read(operation, payload, options);
  if (!outcome.handled) return null;
  // A home refusal runs the caller's SAME local read instead of throwing. The raw read
  // contract is preserved (these calls return rows/arrays, not an envelope — a wrapper would break
  // every consumer); the partial state is observable through the client's last outcome and, on the
  // object-shaped surfaces, through the partial envelope.
  if (!outcome.ok) {
    if (typeof local === 'function') return local();
    throw new PopulationReadError(outcome.code || 'population_read_unavailable', outcome.error || 'population read unavailable', { route: outcome.route });
  }
  return outcome.result;
}

/** `null` = not ours (stay local). On a home refusal the caller's own `local` read answers
 * instead of a throw; with no `local` supplied, a TYPED error is still thrown. */
async function readBrainPrelude(method, args = [], options = {}, local = null) {
  if (!BRAIN_READ_METHOD_SET.has(method)) return null;
  return _allowlistedRead('brain.read', { method, args: Array.isArray(args) ? args : [] }, local, options);
}

async function readApiPrelude(operation, payload = {}, options = {}, local = null) {
  if (!API_READ_OPERATION_SET.has(operation)) return null;
  return _allowlistedRead('api.read', { operation, payload: _isPlainObject(payload) ? payload : {} }, local, options);
}

// Step A of the memory-usage follow-up: the agent-memory recall/read
// read-through moved VERBATIM to ./population-recall.js. The two preludes are re-exported from there
// under the same names, so every caller, test and `deps.readthrough` stub is unchanged — and the seam is
// ONE-WAY (this module requires that one; that one requires nothing back), which keeps the require graph
// acyclic. It is the mirror of lib/brain-events.js's cut for brain.js: the module that HOLDS the state
// pushes it into the leaf, here, at the bottom of its own body — the leaf is loaded and installed before
// a single name is exported below, so nothing can observe it half-built.
const populationRecall = require('./population-recall');
populationRecall.setReadthroughApi({
  getClient,
  noteReadthroughOutcome,
  noteFanoutOutcome,
  RECALL_BUDGET_MS,
  provenance,
  partialProvenance,
  homeUnavailableCoverage,
  _selfInstanceId,
});

module.exports = {
  PopulationReadError,
  POPULATION_READ_OPERATIONS,
  REMOTE_BASIC_TOOLS,
  BRAIN_READ_METHODS,
  API_READ_OPERATIONS,
  // The ledger fan-out op — sent with `scope:'members'`, read as each member's
  // `result.rows`, and never one of the row-merged `FANOUT_OPERATIONS`.
  LEDGER_FANOUT_OPERATIONS,
  // The CTM-served reads that ride the fan-out (the ledger plus the
  // routing-evidence read) — the one gate `readMembers` consults, kept separate from the pinned
  // `LEDGER_FANOUT_OPERATIONS`.
  CORE_READ_FANOUT_OPERATIONS,
  FORBIDDEN_ENVELOPE_FIELDS,
  FANOUT_OPERATIONS,
  MEMBER_READ_DEADLINE_MS,
  FANOUT_RECALL_RESERVE_MS,
  FANOUT_STATUS_MAX_MEMBERS,
  WIRE_VERSION,
  DEFAULT_DEADLINE_MS,
  ROUTE_TTL_MS,
  RECALL_BUDGET_MS,
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  createPopulationReadClient,
  configureForTests,
  getClient,
  _resetForTests,
  isHomeRead,
  runHomeRead,
  resolveCtmBaseUrl,
  resolveCtmToken,
  isLoopbackBaseUrl,
  interpretStatus,
  provenance,
  homePosition,
  recordHomePosition,
  populationStatus,
  fanoutEnabled,
  fanoutStatus,
  mergeMemberLegs,
  memberCoverage,
  partialFields,
  partialProvenance,
  homeUnavailableCoverage,
  remoteMemorySearch,
  basicToolPrelude,
  remoteAgentMemoryRecall: populationRecall.remoteAgentMemoryRecall,
  remoteAgentMemoryRead: populationRecall.remoteAgentMemoryRead,
  contextEntities,
  knowledgeLeg,
  searchKnowledgeLeg,
  profileLeg,
  readBrainPrelude,
  readApiPrelude,
};
