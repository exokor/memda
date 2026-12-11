'use strict';

// The GENERIC store of
// the CURRENT state of typed subjects.
//
// WHAT IT IS. One fact is the state of one registered subject on one registered aspect, with a
// validity window, an origin, evidence and an expiry. The shape is the same for a machine that is
// down, a branch that is frozen, a service in maintenance, the owner who is away, or a policy in
// force until a date: adding a scenario is ONE `registerFactSubject` call and no new code here.
//
// THE LOAD-BEARING RULE. This module, the lifecycle and the check NEVER branch on a subject
// kind or an aspect name. Everything scenario-specific is DATA the registration carries: the closed
// state list, the blocking subset, whether an end is required, the delivery class and the resolver /
// touch / name functions. A registration that is missing, a state outside its list, an aspect it did
// not declare — each is refused by a generic check, never by a name comparison.
//
// STORAGE. A fact is an ordinary agent-memory note row in the EXISTING `knowledge` table
// (`extraction_method = 'agent-memory'`, `metadata_json.agent_memory.type = 'fact'`), with the
// fields beside the note envelope and `valid_from = since`, `valid_to = review_at`. There is no new
// table, no migration and no second store: revisions are rows, a supersede is the knowledge-wide
// `status = 'superseded'` transition, and every reader that already understands a knowledge row sees
// the fact's window. The row write path is the same one `memory/writing-rules.js` /
// `brain/agent-memory-claims.js` use (an `insertKnowledge` row plus the knowledge status transitions),
// reached here through one injectable seam so a test can drive the store without a database.

const { boolFlag } = require('../lib/env-flags');
const errorSink = require('../lib/error-sink');
// The ONE pure label policy.
// This module stays kind-agnostic (no v1 kind is spelled here — the test above scans for that), so
// it asks the shared predicate whether a display IS an id, never which kind it came from.
const { baseOwnerName, looksLikeMachineId, UNNAMED, ANOTHER } = require('@memda/shared/machine-owner-label');

// The note type every fact row carries in `metadata_json.agent_memory.type`. NOT the bare word
// `fact`: that is ALREADY a MemoryKind in the note envelope (`brain/agent-memory.js` TYPE_CATEGORY
// keeps `fact` as the compatibility alias for `project`), so a type-name guard on it would refuse
// every ordinary `fact`-kind note in ordinary text recall — the one discriminator the recall read
// projection exposes is this name (`brain/agent-memory.js#readAgentMemory` copies `note.type` only),
// so the name has to be distinct as well as non-claim. A distinct name keeps the two apart for every
// other reader of `agent_memory.type` too, and the mechanism (a registered non-claim domain,
// no new table) is unchanged.
const FACT_NOTE_TYPE = 'running-fact';
const FACT_ORIGINS = Object.freeze(['stated', 'reported']); // `observed` is read live, never stored
const FACT_LIFECYCLE = Object.freeze([
  'pending_proof', 'active', 'contradicted', 'expired', 'resolved', 'superseded',
]);
const FACT_MAX_TTL_MS = 14 * 24 * 3600 * 1000;
const STATED_DEFAULT_REVIEW_MS = 72 * 3600 * 1000;
const REPORTED_DEFAULT_REVIEW_MS = 24 * 3600 * 1000;
const FACT_CONTRADICTION_MS = 600000;

const FOCUS_TOUCH_TTL_MS = 6 * 3600 * 1000;
const SITUATION_LIMIT = 5;
const SITUATION_BUDGET = 700;
const DELIVERY_CLASSES = Object.freeze(['focus', 'pool']);

// Every aspect's state list includes this one, and a registration without it is refused.
const UNKNOWN_STATE = 'unknown';
// `guidance` is a short directive and `evidence` is a bounded list.
const GUIDANCE_MAX = 200;
const EVIDENCE_MAX = 4;

// The lifecycle notice type: a fact row carries the note scope every agent-memory row needs. Facts are
// shared state, so the scope is the install-wide one (never a session or a checkout).
const FACT_SCOPE = Object.freeze({ kind: 'global', id: 'shared' });
const FACT_DOMAIN = 'running-facts';
const FACT_AUTHOR = 'running-facts';
const FACT_LIFECYCLE_JOB = 'running-facts';
const FACT_EXTRACTION_METHOD = 'agent-memory';
const FACT_CATEGORY = 'work';
// Facts run on their OWN job, so the registered domain's
// claim-loop steps must refuse loudly rather than half-run under a claim loop's context.
const OWN_JOB_ERROR = 'running_facts_runs_on_its_own_job';

// ── the registries ───────────────────────────────────────────────────────────────────────────────
// Every entry here is DATA. Nothing below reads a kind or aspect name; a lookup happens by the
// caller's own string, and an unknown one is a typed refusal.
const _subjects = new Map(); // kind -> frozen def
const _adapters = new Map(); // `${kind}\u0000${aspect}` -> observe(subjectId)
const _services = new Map(); // service id -> { id, display, aliases }
// The in-process focus record — the subject arguments a session's own tool calls named, with a
// 6 h TTL. Keyed by caller session id, then by the simple `kind\u0000id` pair.
const _focus = new Map();

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function _str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** A finite millisecond number for `value`, or null (never NaN, never a guess). */
function _ms(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function _iso(ms) {
  return new Date(ms).toISOString();
}

/** The simple registry key for one (kind, id) pair. A NUL cannot appear in either, so it cannot collide. */
function _pairKey(kind, id) {
  return `${kind}\u0000${id}`;
}

// ── Registration ─────────────────────────────────────────────────────────────────────────────
/**
 * Register one subject kind. Throws on a definition that cannot serve as a contract: a duplicate
 * kind, a missing `unknown` in an aspect's state list, or `blockingStates` outside `states`.
 *
 * @param {object} def
 * @param {string} def.kind
 * @param {Function} def.resolve  name -> {id, display, aliases?} | null
 * @param {Function} def.names    () -> Array<{id, display, aliases?}>   (whole-word prompt matching)
 * @param {Function} def.touch    (sessionCtx) -> string[] of subject ids this session touches
 * @param {Function} [def.poolRole] id -> boolean; true lifts a `focus` aspect to pool delivery
 * @param {object} def.aspects    aspect -> { states, blockingStates, requiresEnd, delivery, directive }
 * @returns {object} the frozen registration
 */
function registerFactSubject(def) {
  if (!_isPlainObject(def)) throw new Error('registerFactSubject: a definition object is required');
  const kind = _str(def.kind);
  if (!kind) throw new Error('registerFactSubject: `kind` is required');
  if (_subjects.has(kind)) throw new Error(`registerFactSubject: \`${kind}\` is already registered`);
  for (const fn of ['resolve', 'names', 'touch']) {
    if (typeof def[fn] !== 'function') throw new Error(`registerFactSubject(${kind}): \`${fn}\` must be a function`);
  }
  if (!_isPlainObject(def.aspects) || Object.keys(def.aspects).length === 0) {
    throw new Error(`registerFactSubject(${kind}): a non-empty \`aspects\` object is required`);
  }
  const aspects = {};
  for (const [name, raw] of Object.entries(def.aspects)) {
    const aspect = _str(name);
    if (!aspect) throw new Error(`registerFactSubject(${kind}): an aspect name must be a non-empty string`);
    if (!_isPlainObject(raw)) throw new Error(`registerFactSubject(${kind}/${aspect}): an aspect object is required`);
    const states = Array.isArray(raw.states) ? raw.states.map((s) => _str(s)).filter(Boolean) : [];
    if (states.length === 0) throw new Error(`registerFactSubject(${kind}/${aspect}): \`states\` must be a non-empty array`);
    if (!states.includes(UNKNOWN_STATE)) {
      throw new Error(`registerFactSubject(${kind}/${aspect}): \`states\` must include '${UNKNOWN_STATE}'`);
    }
    const blockingStates = Array.isArray(raw.blockingStates)
      ? raw.blockingStates.map((s) => _str(s)).filter(Boolean) : [];
    for (const state of blockingStates) {
      if (!states.includes(state)) {
        throw new Error(`registerFactSubject(${kind}/${aspect}): blocking state '${state}' is not in \`states\``);
      }
    }
    const delivery = _str(raw.delivery) || 'focus';
    if (!DELIVERY_CLASSES.includes(delivery)) {
      throw new Error(`registerFactSubject(${kind}/${aspect}): \`delivery\` must be one of ${DELIVERY_CLASSES.join('|')}`);
    }
    let requiresEnd = raw.requiresEnd === true;
    let requiresEndStates = null;
    if (Array.isArray(raw.requiresEnd)) {
      requiresEndStates = raw.requiresEnd.map((s) => _str(s)).filter(Boolean);
      requiresEnd = false;
    }
    aspects[aspect] = Object.freeze({
      states: Object.freeze(states),
      blockingStates: Object.freeze(blockingStates),
      requiresEnd,
      requiresEndStates: requiresEndStates ? Object.freeze(requiresEndStates) : null,
      delivery,
      // A policy-in-force aspect declares itself as such, so the store can answer
      // `directive_needs_end` / `guidance_required` for it without naming it.
      directive: raw.directive === true,
    });
  }
  const entry = Object.freeze({
    kind,
    resolve: def.resolve,
    names: def.names,
    touch: def.touch,
    poolRole: typeof def.poolRole === 'function' ? def.poolRole : null,
    aspects: Object.freeze(aspects),
  });
  _subjects.set(kind, entry);
  return entry;
}

/**
 * Register the live observation source for one (kind, aspect). `observe(subjectId)` resolves to
 * `{ state, since?, source? }` or null (unknown — never a flip).
 */
function registerFactAdapter({ kind, aspect, observe } = {}) {
  const k = _str(kind);
  const a = _str(aspect);
  if (!k || !a) throw new Error('registerFactAdapter: `kind` and `aspect` are required');
  if (typeof observe !== 'function') throw new Error('registerFactAdapter: `observe` must be a function');
  _adapters.set(_pairKey(k, a), observe);
  return { kind: k, aspect: a };
}

/**
 * Service row — the v1 services list. Populated by the integrations that use a service (a
 * provider registered from the route registry, a GitHub service, the relay); empty by default.
 */
function registerFactService({ id, display, aliases } = {}) {
  const serviceId = _str(id);
  if (!serviceId) throw new Error('registerFactService: `id` is required');
  const entry = Object.freeze({
    id: serviceId,
    display: _str(display) || serviceId,
    aliases: Object.freeze(Array.isArray(aliases) ? aliases.map((a) => _str(a)).filter(Boolean) : []),
  });
  _services.set(serviceId, entry);
  return entry;
}

/** The registered services, in registration order. */
function listFactServices() {
  return [..._services.values()];
}

function getFactSubject(kind) {
  return _subjects.get(_str(kind)) || null;
}

function listFactSubjects() {
  return [..._subjects.values()];
}

/** The code-built identity of one fact. */
function factKey(kind, subjectId, aspect) {
  return `fact:${kind}:${subjectId}:${aspect}`;
}

// ── the lifecycle job descriptor (every 10 min, the same runIfHome gating as claim-loop) ──
const FACT_INTERVAL_MS = 10 * 60 * 1000;

/**
 * The scheduler descriptor for the fact lifecycle. Registered beside the claim-loop descriptor in
 * `memory/memory-jobs.js` with the same `runIfHome` gating (facts are shared state: one node reviews
 * them for the fleet).
 */
function factLifecycleJobDescriptor({ runIfHome, log = console, deps = {} } = {}) {
  const run = deps.runFactLifecycle || ((args) => require('./running-facts').runFactLifecycle(args));
  return {
    name: FACT_LIFECYCLE_JOB,
    placement: 'home',
    // Every observation the lifecycle makes is a LOCAL read (the machine registry and the other
    // adapters live on this box's CTM), so this job is in the `local` network class.
    networkClass: 'local',
    run: () => {
      const guard = typeof runIfHome === 'function' ? runIfHome : ((name, fn) => fn());
      // The v1 subject registrations enter the process at the REGISTRATION SITE
      // (memory/memory-jobs.js), once, before this descriptor is registered — never from here: this
      // module is at the bottom of the ladder, so an edge back to memory/ would be a require cycle.
      return guard(FACT_LIFECYCLE_JOB, () => run({ log, deps }));
    },
    intervalMs: FACT_INTERVAL_MS,
    pool: 'maintenance',
    lane: 2,
    priority: 6,
    restartCatchupPolicy: 'defer',
    startDelayMs: 120 * 1000,
    onError: (err) => log.error('[running-facts] Error:', err.message),
  };
}

// ── the store seam ───────────────────────────────────────────────────────────────────────────────
// One injectable seam. The default implementation is the real `knowledge` row store; a test may
// replace it with a Map-backed double through `_setFactStoreForTest`.
let _storeImpl = null;

function _setFactStoreForTest(store) {
  _storeImpl = store || null;
}

/**
 * The real store: ordinary agent-memory knowledge rows. Every WRITE goes through the brain write
 * owner (`loops/brain-write.js` → `loops/brain-custom-writes.js#commitRunningFactRow`), never through
 * this process's own handle: the two processes that run this store hold the brain READ-ONLY — the MCP
 * server process (the standalone `memda_fact set/resolve` path, `initReadonlyDb`) and the scheduler
 * worker that runs `conversation-subscriber` (whose promotion pass writes) — so a direct
 * `brain().getDb()` write would throw SQLITE_READONLY and a stated fact would never be promoted.
 * READS (`listFactRows`, `getFactRow`) stay local, exactly as `memory/writing-rule-tool.js` does.
 *
 * The write itself is one custom op: it mints the row with `insertKnowledge` (the same primitive the
 * note store uses — id, the restricted-host hygiene pass, provenance registration) and stamps the
 * fact's window (`valid_from = since`, `valid_to = review_at`) in ONE immediate transaction, then
 * patches metadata/status/valid_to for the lifecycle transitions.
 */
function _createFactStore() {
  const extraction = FACT_EXTRACTION_METHOD;
  // Lazy so requiring this module never closes a require cycle around brain.js (the same reason
  // brain/agent-memory.js never requires '../brain' at its top level).
  const brain = () => require('../brain');
  // The ONE write seam. Lazy for the same reason, and because the owner-routed path is only taken in
  // a process whose handle is read-only — a `brainWrite` call is what makes the write land on the
  // process that holds the brain read-write.
  const commit = (payload) => require('../loops/brain-write').brainWrite('commitRunningFactRow', payload);

  function _am(row) {
    if (!row || typeof row.metadata_json !== 'string' || !row.metadata_json) return null;
    try {
      const meta = JSON.parse(row.metadata_json);
      const am = meta && meta.agent_memory;
      return _isPlainObject(am) ? am : null;
    } catch {
      // expected: a malformed metadata block is not a fact row
      return null;
    }
  }

  return {
    _am,
    listFactRows() {
      return brain().getDb().prepare(
        'SELECT * FROM knowledge WHERE extraction_method = ? AND json_valid(metadata_json)'
        + " AND json_extract(metadata_json,'$.agent_memory.type') = ?",
      ).all(extraction, FACT_NOTE_TYPE);
    },
    getFactRow(id) {
      const rowId = _str(id);
      if (!rowId) return null;
      const row = brain().getKnowledge(rowId);
      return row && row.extraction_method === extraction ? row : null;
    },
    async insertFactRow({ key, summary, subject, since, reviewAt, am }) {
      const result = await commit({
        op: 'insert',
        row: {
          knowledge: {
            category: FACT_CATEGORY,
            subject,
            predicate: key,
            object: summary,
            extraction_method: extraction,
            metadata_json: JSON.stringify({ agent_memory: am }),
          },
          valid_from: since,
          valid_to: reviewAt,
        },
      });
      if (!result || result.ok !== true || !result.id) throw new Error('fact row insert returned no id');
      return { id: result.id };
    },
    async patchFactRow(id, { am, status, validTo }) {
      // Parity with the plain UPDATE this replaced: a row that went away between the read and the
      // write is a no-op, not a throw — the caller is finishing a transition on a row it just read.
      await commit({
        op: 'patch',
        id,
        metadata_json: JSON.stringify({ agent_memory: am }),
        ...(status === undefined ? {} : { status }),
        ...(validTo === undefined ? {} : { valid_to: validTo }),
      });
    },
  };
}

function _store() {
  if (!_storeImpl) _storeImpl = _createFactStore();
  return _storeImpl;
}

function _amOf(row) {
  const store = _store();
  if (typeof store._am === 'function') return store._am(row);
  // A test double may hand back the parsed metadata block already.
  return _isPlainObject(row && row.agent_memory) ? row.agent_memory : null;
}

// ── the fact view ──────────────────────────────────────────────────────────────────────
function _factView(row, am) {
  const f = am.fact;
  return {
    id: row.id,
    key: _str(am.key),
    revision: Number.isFinite(f.revision) && f.revision > 0 ? f.revision : 1,
    subject: { kind: f.subject.kind, id: f.subject.id, display: f.subject.display },
    aspect: f.aspect,
    state: f.state,
    since: f.since,
    expected_until: f.expected_until === undefined ? null : f.expected_until,
    guidance: f.guidance === undefined ? null : f.guidance,
    evidence: Array.isArray(f.evidence) ? f.evidence : [],
    origin: f.origin,
    lifecycle: f.lifecycle,
    review_at: f.review_at,
    created: f.created,
    // The live-observation bookkeeping the lifecycle keeps on the row (all null until an
    // adapter disagrees). `question_id` is the ONE owner question this revision may open.
    disagree_since: f.disagree_since === undefined ? null : f.disagree_since,
    observed_state: f.observed_state === undefined ? null : f.observed_state,
    contradiction_at: f.contradiction_at === undefined ? null : f.contradiction_at,
    question_id: f.question_id === undefined ? null : f.question_id,
  };
}

function _rowWithFact(row) {
  const am = _amOf(row);
  if (!am || am.type !== FACT_NOTE_TYPE || !_isPlainObject(am.fact)) return null;
  return { row, am, fact: am.fact };
}

/** The active row for one key, or null. "Active" = the row status is not a terminal one. */
function _activeRow(key) {
  const rows = _store().listFactRows();
  for (const row of rows) {
    const parsed = _rowWithFact(row);
    if (!parsed) continue;
    if (parsed.am.key !== key) continue;
    if (row.status !== 'active') continue;
    return parsed;
  }
  return null;
}

// The lifecycle transition. The read is local; the WRITE crosses the brain write owner (see
// `_createFactStore`), so this is async and every caller awaits it.
async function _patch(row, am, patch, { status, validTo } = {}) {
  const nextAm = { ...am, fact: { ...am.fact, ...patch } };
  await _store().patchFactRow(row.id, { am: nextAm, status, validTo });
  return nextAm;
}

// ── Set / resolve / list ─────────────────────────────────────────────────────────────────────
function _nameUnknown(code) {
  return { ok: false, code };
}

/**
 * Write (or replay) one fact. The return shape is: `{ok:true, id, revision, lifecycle, noop}` or
 * `{ok:false, code}` with one of the codes.
 */
async function setFact(ctx, input) {
  if (!_enabled()) return { ok: false, code: 'running_facts_disabled' };
  const callerSessionId = _str(ctx && ctx.callerSessionId);
  const nowMs = _ms(ctx && ctx.now);
  if (!callerSessionId || nowMs === null) return { ok: false, code: 'invalid_context' };
  if (!_isPlainObject(input) || !_isPlainObject(input.subject)) return { ok: false, code: 'invalid_input' };

  const kind = _str(input.subject.kind);
  const def = _subjects.get(kind);
  if (!def) return _nameUnknown('subject_unknown');
  const resolved = await _safeResolve(def, input.subject.name);
  if (!resolved) return _nameUnknown('subject_unknown');

  const aspect = _str(input.aspect);
  const asp = def.aspects[aspect];
  if (!asp) return _nameUnknown('aspect_unknown');

  const state = _str(input.state);
  if (!asp.states.includes(state)) return _nameUnknown('state_invalid');

  const origin = _str(input.origin);
  if (!FACT_ORIGINS.includes(origin)) return _nameUnknown('origin_invalid');

  const evidence = Array.isArray(input.evidence) ? input.evidence.slice(0, EVIDENCE_MAX) : [];
  const ownerWords = _str(input.owner_words);
  if (origin === 'reported' && evidence.length === 0) return _nameUnknown('evidence_required');
  if (origin === 'stated' && !ownerWords) return _nameUnknown('owner_words_required');

  const guidance = input.guidance === undefined || input.guidance === null ? null : String(input.guidance);
  if (guidance !== null && guidance.length > GUIDANCE_MAX) return _nameUnknown('guidance_too_long');
  if (asp.directive && !guidance) return _nameUnknown('guidance_required');

  // A policy in force must name its end; so must an aspect whose registered `requiresEnd`
  // covers this state (the whole aspect via `true`, or the named states via an array).
  const expectedRaw = input.expected_until === undefined || input.expected_until === null
    ? null : input.expected_until;
  const expectedMs = expectedRaw === null ? null : _ms(expectedRaw);
  if (expectedRaw !== null && expectedMs === null) return _nameUnknown('expected_until_invalid');
  if (expectedMs !== null && expectedMs <= nowMs) return _nameUnknown('expected_until_past');
  if (expectedMs !== null && expectedMs > nowMs + FACT_MAX_TTL_MS) return _nameUnknown('ttl_exceeds_cap');
  const needsEnd = asp.directive
    || (asp.requiresEnd === true)
    || (Array.isArray(asp.requiresEndStates) && asp.requiresEndStates.includes(state));
  if (needsEnd && expectedMs === null) {
    return _nameUnknown(asp.directive ? 'directive_needs_end' : 'expected_until_required');
  }

  const sinceRaw = input.since === undefined || input.since === null ? null : input.since;
  const sinceMs = sinceRaw === null ? nowMs : _ms(sinceRaw);
  if (sinceMs === null) return _nameUnknown('since_invalid');

  // review_at = expected_until if given, else stated +72 h, reported +24 h; never beyond
  // created + the 14 day cap.
  const createdMs = nowMs;
  const fallbackReviewMs = createdMs
    + (origin === 'stated' ? STATED_DEFAULT_REVIEW_MS : REPORTED_DEFAULT_REVIEW_MS);
  const reviewMs = Math.min(
    expectedMs === null ? fallbackReviewMs : expectedMs,
    createdMs + FACT_MAX_TTL_MS,
  );

  const key = factKey(kind, resolved.id, aspect);
  const expectedIso = expectedMs === null ? null : _iso(expectedMs);
  const guidanceValue = guidance === null ? null : guidance;

  // Identical state + window + guidance is a NO-OP (there is at most one active row per key).
  const existing = _activeRow(key);
  if (existing) {
    const f = existing.fact;
    const sameWindow = (f.expected_until === undefined ? null : f.expected_until) === expectedIso;
    const sameGuidance = (f.guidance === undefined ? null : f.guidance) === guidanceValue;
    if (f.state === state && sameWindow && sameGuidance) {
      return { ok: true, id: existing.row.id, revision: f.revision, lifecycle: f.lifecycle, noop: true };
    }
    // A changed status or window writes a NEW revision and supersedes the old row, which stays as
    // history (the knowledge status transition).
    const revision = (Number.isFinite(f.revision) ? f.revision : 1) + 1;
    await _patch(existing.row, existing.am, { lifecycle: 'superseded' }, { status: 'superseded', validTo: _iso(nowMs) });
    return _settleInserted(await _insertFact({
      key, kind, resolved, aspect, state, expectedIso, guidanceValue, evidence, origin, ownerWords,
      sinceMs, reviewMs, createdMs, revision, callerSessionId,
    }), { origin, ownerWords, callerSessionId, nowMs });
  }
  return _settleInserted(await _insertFact({
    key, kind, resolved, aspect, state, expectedIso, guidanceValue, evidence, origin, ownerWords,
    sinceMs, reviewMs, createdMs, revision: 1, callerSessionId,
  }), { origin, ownerWords, callerSessionId, nowMs });
}

/**
 * After a stated insert, try the proof ONCE immediately — the owner's words may already be
 * retained in this same session, in which case the fact is `active` from the first read rather than
 * waiting for the next `promotePendingFacts` pass. A reported insert (and a stated one whose words are
 * not yet retained) is returned unchanged. A proof fault is REPORTED and leaves the fact pending: the
 * store never promotes on a failed resolution.
 */
async function _settleInserted(inserted, { origin, ownerWords, callerSessionId, nowMs }) {
  if (origin !== 'stated' || inserted.lifecycle !== 'pending_proof') return inserted;
  const proof = await _proveOnce(inserted.id, ownerWords, callerSessionId, nowMs);
  if (proof && proof.changed === true) return { ...inserted, lifecycle: 'active' };
  return inserted;
}

/**
 * The shared proof attempt: the ONE stated-rule mechanism (`memory/writing-rule-tool.js#findProvedPrompt`,
 * requiring a RETAINED HUMAN prompt of the SAME session), never a second one. Required lazily so the
 * brain layer does not load the memory layer at module time.
 */
async function _proveOnce(id, ownerWords, callerSessionId, nowMs) {
  const words = _str(ownerWords);
  const session = _str(callerSessionId);
  if (!words || !session) return null;
  let proved = null;
  try {
    proved = require('../memory/writing-rule-tool').findProvedPrompt(words, session, null);
  } catch (error) {
    // REPORT: the immediate proof is opportunistic — a fault leaves the fact `pending_proof`, and the
    // next `promotePendingFacts` pass retries it. It is never silent and never a promotion.
    errorSink.report('running-facts', 'set-prove', error);
    return null;
  }
  return proved ? await promoteStated(id, { now: nowMs }) : null;
}

/**
 * Walk the `pending_proof` fact rows, prove each one's owner words the same way the
 * stated-rule tool does, and promote the ones that are proved. Called by the subscriber after a page
 * that holds a human prompt (memory/conversation-subscriber.js#_promoteAfterPage), beside the
 * writing-rule pass.
 *
 * The prover is injectable so a test can drive the pass without a prompt store; the default is the ONE
 * shared proof (`writing-rule-tool#findProvedPrompt`), requiring a retained HUMAN prompt of the fact's
 * OWN session — a match in another session, or a non-human item, proves nothing.
 *
 * @param {{db?: object|null, now?: number|string|null, prove?: Function|null}} [options]
 * @returns {Promise<{ok:boolean, promoted:number, still_pending:number}>}
 */
async function promotePendingFacts({ db = null, now = null, prove = null } = {}) {
  const nowMs = _ms(now) === null ? Date.now() : _ms(now);
  const prover = typeof prove === 'function'
    ? prove
    : (text, sessionId) => require('../memory/writing-rule-tool').findProvedPrompt(text, sessionId, db);
  let promoted = 0;
  let stillPending = 0;
  for (const row of _store().listFactRows()) {
    const parsed = _rowWithFact(row);
    if (!parsed) continue;
    const f = parsed.fact;
    if (f.lifecycle !== 'pending_proof' || f.origin !== 'stated') continue;
    const words = _str(f.owner_words);
    const session = _str(f.stated_session);
    if (!words || !session) { stillPending += 1; continue; }
    let found = null;
    try {
      found = await prover(words, session);
    } catch (error) {
      // REPORT: a proof fault is "this fact is not proved yet", never a promotion and never silent —
      // the fact stays pending and the next pass retries it.
      errorSink.report('running-facts', 'promote-fact', error);
      stillPending += 1;
      continue;
    }
    const result = found ? await promoteStated(row.id, { now: nowMs }) : null;
    if (result && result.ok === true && result.changed === true) promoted += 1;
    else stillPending += 1;
  }
  return { ok: true, promoted, still_pending: stillPending };
}

async function _insertFact(args) {
  const {
    key, kind, resolved, aspect, state, expectedIso, guidanceValue, evidence, origin, ownerWords,
    sinceMs, reviewMs, createdMs, revision, callerSessionId,
  } = args;
  // A stated fact is stored as `pending_proof` until a retained human prompt proves the owner's
  // words; a reported fact is active immediately (it carries its own evidence).
  const lifecycle = origin === 'stated' ? 'pending_proof' : 'active';
  const fact = {
    subject: { kind, id: resolved.id, display: resolved.display || resolved.id },
    aspect,
    state,
    since: _iso(sinceMs),
    expected_until: expectedIso,
    guidance: guidanceValue,
    evidence,
    origin,
    lifecycle,
    review_at: _iso(reviewMs),
    created: _iso(createdMs),
    revision,
    owner_words: ownerWords || null,
    // The session that stated the fact, so `promotePendingFacts` proves the owner's words
    // against THAT session's retained HUMAN prompts and no other. Never an argument the caller sets.
    stated_session: _str(callerSessionId) || null,
  };
  const summary = `${fact.subject.display} ${aspect}: ${state}`;
  const am = {
    version: 1,
    type: FACT_NOTE_TYPE,
    kind: FACT_NOTE_TYPE,
    key,
    summary,
    body: summary,
    why: null,
    how_to_apply: null,
    scope: { ...FACT_SCOPE },
    evidence: [],
    revision,
    policy_version: 3,
    scope_verified: true,
    fidelity: null,
    assertion_fingerprint: null,
    fact,
  };
  const inserted = await _store().insertFactRow({
    key, summary, subject: fact.subject.id, since: fact.since, reviewAt: fact.review_at, am,
  });
  return { ok: true, id: inserted.id, revision, lifecycle, noop: false };
}

/** Invalidate the active fact for one (subject, aspect). */
async function resolveFact(ctx, { subject, aspect, reason } = {}) {
  if (!_enabled()) return { ok: false, code: 'running_facts_disabled' };
  const nowMs = _ms(ctx && ctx.now);
  const kind = _str(subject && subject.kind);
  const def = _subjects.get(kind);
  if (!def) return { ok: false, code: 'subject_unknown' };
  const resolved = await _safeResolve(def, subject && subject.name, subject && subject.id);
  if (!resolved) return { ok: false, code: 'subject_unknown' };
  const asp = def.aspects[_str(aspect)];
  if (!asp) return { ok: false, code: 'aspect_unknown' };
  const key = factKey(kind, resolved.id, _str(aspect));
  const existing = _activeRow(key);
  if (!existing) return { ok: false, code: 'no_active_fact' };
  await _patch(existing.row, existing.am, {
    lifecycle: 'resolved', resolved_at: nowMs === null ? null : _iso(nowMs), resolve_reason: _str(reason) || null,
  }, { status: 'retracted', validTo: nowMs === null ? existing.fact.review_at : _iso(nowMs) });
  return { ok: true, id: existing.row.id };
}

/**
 * The stored facts. Expired, resolved and superseded rows are history: they are returned only
 * with `includeHistory: true`.
 */
function listFacts({ subjects = null, includeHistory = false, now = null } = {}) {
  const nowMs = _ms(now);
  const filter = Array.isArray(subjects)
    ? new Set(subjects.map((s) => _pairKey(_str(s && s.kind), _str(s && s.id))))
    : null;
  const out = [];
  for (const row of _store().listFactRows()) {
    const parsed = _rowWithFact(row);
    if (!parsed) continue;
    const f = parsed.fact;
    // The knowledge ROW's own `status` is the row's source of truth, so a row any writer
    // retracted is HISTORY, never a live fact — even when the fact metadata's lifecycle still reads
    // `active`. A generic status write leaves the lifecycle behind (loops/reflect.js's stale-fact pass
    // calls `updateKnowledgeStatus(id, 'retracted')`, a status-only UPDATE), and the lifecycle sweep
    // SKIPS a non-active row (`runFactLifecycle` below), so without this the retracted row is
    // delivered by `situationFor` on every prompt, forever. Idempotent with the lifecycle terminals
    // the fact writers already set, so a row retired the ordinary way is unchanged.
    if (!includeHistory && (row.status === 'retracted'
      || f.lifecycle === 'expired' || f.lifecycle === 'resolved' || f.lifecycle === 'superseded')) continue;
    if (filter && !filter.has(_pairKey(f.subject.kind, f.subject.id))) continue;
    const view = _factView(row, parsed.am);
    if (nowMs !== null && view.review_at && _ms(view.review_at) !== null && _ms(view.review_at) <= nowMs
      && view.lifecycle === 'active') {
      // A row past its review that the job has not yet swept is still returned; the caller sees the
      // window. (the sweep is the job's, never a read's side effect.)
    }
    out.push(view);
  }
  return out;
}

/** Promote a stated fact from `pending_proof` to `active`. */
async function promoteStated(id, { now = null } = {}) {
  const row = _store().getFactRow(id);
  const parsed = row ? _rowWithFact(row) : null;
  if (!parsed) return { ok: false, code: 'not_found' };
  if (parsed.fact.lifecycle !== 'pending_proof') {
    return { ok: true, id: row.id, lifecycle: parsed.fact.lifecycle, changed: false };
  }
  const nowMs = _ms(now) === null ? Date.now() : _ms(now);
  await _patch(row, parsed.am, { lifecycle: 'active', promoted_at: _iso(nowMs) });
  return { ok: true, id: row.id, lifecycle: 'active', changed: true };
}

// ── checkSubject ────────────────────────────────────────────────────────────────────────
/** Only a STATED, ACTIVE fact in a blocking state blocks, and an
 * adapter that reports a non-blocking state lifts it. */
function _blocksIgnoringTime(fact, asp, observed) {
  if (!fact) return false;
  if (fact.origin !== 'stated' || fact.lifecycle !== 'active') return false;
  if (!asp.blockingStates.includes(fact.state)) return false;
  if (observed && typeof observed.state === 'string' && !asp.blockingStates.includes(observed.state)) return false;
  return true;
}

function _isBlocking(fact, asp, observed, nowMs) {
  if (!_blocksIgnoringTime(fact, asp, observed)) return false;
  // The SAME overdue grace `situationFor` applies. A fact the sweep never acted
  // on is not verified, so it must not block a tool call either — refusing a call on an overdue, unread
  // state (the hub seam's `subject_declared_unavailable`) is the precise defect this closes.
  return !_isOverdueBeyondGrace(fact, nowMs);
}

/**
 * The ONE check every consumer uses. Returns `{fact, observed, blocking, subject, reason}`;
 * an unknown kind, aspect or subject is `{fact:null, observed:null, blocking:false, subject:null,
 * reason:null}` and never a throw.
 *
 * `subject` is the ALREADY-RESOLVED subject this call resolved (`{kind, id, display}`), or null when
 * the name did not resolve. The check adds it so a consumer that must record what it acted on (the
 * hub_* seam's focus touch) reads the id from THIS call instead of resolving the same name a second
 * time — and so it can still record a subject that currently has no fact.
 *
 * `now` is the caller's clock (`_ms`-parsable); omitted or unparsable it is `Date.now()`. `reason` is
 * `'overdue_review'` when a fact past the grace did NOT block because the sweep never acted on it
 * (counted through `overdueSkips()`), else null — so a consumer can see why a stated fact did not block.
 */
async function checkSubject({ kind, name, id, aspect, now = null } = {}) {
  const nowMs = _ms(now) === null ? Date.now() : _ms(now);
  const def = _subjects.get(_str(kind));
  const asp = def ? def.aspects[_str(aspect)] : null;
  if (!def || !asp) return { fact: null, observed: null, blocking: false, subject: null, reason: null };
  const resolved = await _safeResolve(def, name, id);
  if (!resolved) return { fact: null, observed: null, blocking: false, subject: null, reason: null };
  const key = factKey(def.kind, resolved.id, _str(aspect));
  const existing = _activeRow(key);
  const fact = existing ? _factView(existing.row, existing.am) : null;
  let observed = null;
  const adapter = _adapters.get(_pairKey(def.kind, _str(aspect)));
  if (adapter) {
    try {
      observed = await adapter(resolved.id);
    } catch {
      /* expected: an adapter fault reads as observed:null, never a state flip */
      observed = null;
    }
  }
  const blocking = _isBlocking(fact, asp, observed, nowMs);
  // The overdue grace withheld the block when the fact WOULD block but for its stale review — count it
  // through the same `overdueSkips()` surface so a stuck sweep is visible on this path too.
  const overdueReview = _blocksIgnoringTime(fact, asp, observed) && !blocking;
  if (overdueReview) _recordOverdueSkip(fact);
  return {
    fact,
    observed,
    blocking,
    reason: overdueReview ? 'overdue_review' : null,
    subject: { kind: def.kind, id: resolved.id, display: resolved.display || resolved.id },
  };
}

// ── focus ────────────────────────────────────────────────────────────────────────────────
/**
 * Resolve one caller-supplied subject NAME (or explicit id) to its registered subject,
 * through the SAME resolver `checkSubject` and `setFact` use. Returns `{ id, display }`, or null for
 * an unknown kind, an unknown name, or a resolver fault. Generic: no kind is named here, so a tool
 * seam that records what a session works on calls this with its own kind and the id it names.
 */
async function resolveSubject(kind, name) {
  const def = _subjects.get(_str(kind));
  if (!def) return null;
  return _safeResolve(def, name);
}

/**
 * The tool-seam entry point: record that `callerSessionId` touched the subject NAMED
 * `name` of `kind`. The name is resolved through the kind's own registered resolver (`resolveSubject`,
 * the same one `checkSubject` uses); an unknown kind, an unknown name or a resolver fault records
 * NOTHING. Generic: no kind is named here, so a seam calls this with its own kind and the name it
 * holds. Never throws — a fault is REPORTED, so it can never fail the tool call.
 */
async function touchSubjectByName(callerSessionId, kind, name, now = null) {
  try {
    const resolved = await resolveSubject(kind, name);
    if (resolved && resolved.id) touchFocus(callerSessionId, { kind, id: resolved.id }, now);
  } catch (error) {
    // REPORT: a focus-record fault is never a tool failure — the call itself is unaffected.
    errorSink.report('running-facts', 'touch-subject-by-name', error);
  }
}

/** Record that a session named one subject (at the tool seam). In-process, 6 h TTL. */
function touchFocus(callerSessionId, { kind, id } = {}, now = null) {
  const sid = _str(callerSessionId);
  if (!sid) return { ok: false };
  const k = _str(kind);
  const subjectId = _str(id);
  if (!k || !subjectId) return { ok: false };
  let rec = _focus.get(sid);
  if (!rec) { rec = new Map(); _focus.set(sid, rec); }
  rec.set(_pairKey(k, subjectId), _ms(now) === null ? Date.now() : _ms(now));
  return { ok: true };
}

function _focusRecords(sid, nowMs) {
  const rec = _focus.get(sid);
  if (!rec) return [];
  const live = [];
  for (const [key, at] of rec) {
    if (nowMs - at > FOCUS_TOUCH_TTL_MS) { rec.delete(key); continue; }
    live.push(key);
  }
  return live;
}

/**
 * A display that is ITSELF an id names nobody, so it never reaches owner prose
 * (the fact clause renders `subject.display` verbatim). This module is kind-agnostic, so the test is
 * the shared id predicate rather than a kind name: an id-shaped display is read through the shared
 * ladder — a well-formed `ctm-<host>-<port>` id reads as its host, and a machine nothing names reads
 * "another machine" ("Unnamed machine" is the word a row on the Machines page carries, never a
 * reference's). A display that is not id-shaped is returned untouched.
 */
function _displayedName(display, id) {
  const text = _str(display) || _str(id);
  if (!looksLikeMachineId(text)) return text;
  const named = baseOwnerName({ instanceId: _str(id) || text });
  return named === UNNAMED ? ANOTHER : named;
}

async function _safeResolve(def, name, id) {
  const explicit = _str(id);
  if (explicit) {
    let display = explicit;
    if (typeof def.names === 'function') {
      try {
        const list = await def.names();
        const hit = Array.isArray(list) ? list.find((n) => n && _str(n.id) === explicit) : null;
        if (hit) display = hit.display || explicit;
      } catch {
        /* expected: a names() fault falls back to the id as the display */
      }
    }
    return { id: explicit, display: _displayedName(display, explicit) };
  }
  const wanted = _str(name);
  if (!wanted) return null;
  try {
    const found = await def.resolve(wanted);
    if (found && _str(found.id)) {
      return { id: _str(found.id), display: _displayedName(_str(found.display) || _str(found.id), _str(found.id)) };
    }
  } catch {
    // REPORT: a resolver fault reads as "this name does not resolve", never a fabricated subject.
    return null;
  }
  // No free-text subjects — an unresolved name is a refusal, never a new subject.
  let names = null;
  if (typeof def.names === 'function') {
    try { names = await def.names(); } catch { names = null; /* expected: no names, no match */ }
  }
  for (const n of (Array.isArray(names) ? names : [])) {
    if (!n || !_str(n.id)) continue;
    const words = [_str(n.display), ...(Array.isArray(n.aliases) ? n.aliases.map(_str) : []), _str(n.id)]
      .filter(Boolean);
    if (words.some((w) => w.toLowerCase() === wanted.toLowerCase())) {
      return { id: _str(n.id), display: _displayedName(_str(n.display) || _str(n.id), _str(n.id)) };
    }
  }
  return null;
}

function _escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A registered display name (or alias) as a WHOLE word in the prompt. */
function _wholeWord(prompt, word) {
  const w = _str(word);
  if (!w) return false;
  const re = new RegExp(`(^|[^\\p{L}\\p{N}_])${_escapeRegex(w)}([^\\p{L}\\p{N}_]|$)`, 'iu');
  return re.test(prompt);
}

// ── An overdue fact is not current ──────────────────────────────────────────────────────
// A census of the injection ledger found the same running fact (a machine's availability: down)
// delivered many times, most of them dated after the
// fact's OWN review_at, overdue by several days. The cause: the 10-minute lifecycle sweep skips a row
// whose row `status` is no longer `active` (a status-only retraction left the fact metadata `lifecycle`
// `active`), and `situationFor` delivered the stale window regardless. A HEALTHY sweep never leaves a
// fact more than one interval past review_at — `_reviewAtSweep` either expires it or moves `review_at`
// forward by a whole period — so an active fact two WHOLE intervals past review is a fact the sweep did
// not act on: NOT current, and delivering it asserts a state nothing has verified.
//
// READ-TIME skip only: the sweep stays the job's, so nothing here writes, expires or repairs a row
// and `listFacts` is untouched (its callers rely on seeing the window). The rule is generic across
// every running-fact kind — no subject kind or aspect is named.
const OVERDUE_REVIEW_GRACE_MS = 2 * FACT_INTERVAL_MS;

// The in-process counter behind `overdueSkips()`: a stuck sweep must be VISIBLE. One skip is counted
// per delivery attempt; the warning is emitted at most once per fact id per process.
const _overdueSkips = { count: 0, warned: new Set() };

/** The number of overdue-fact skips (a withheld `situationFor` delivery, or a withheld
 * `checkSubject` block) and the fact ids warned about. */
function overdueSkips() {
  return { count: _overdueSkips.count, ids: [..._overdueSkips.warned] };
}

/** Is `fact` an active fact whose review the sweep let pass by more than the grace window? */
function _isOverdueBeyondGrace(fact, nowMs) {
  if (!fact || fact.lifecycle !== 'active') return false;
  const reviewMs = _ms(fact.review_at);
  if (reviewMs === null) return false;
  return nowMs - reviewMs > OVERDUE_REVIEW_GRACE_MS;
}

/** Count one skipped overdue fact; warn once per fact id per process under the grep-able reason code. */
function _recordOverdueSkip(fact) {
  _overdueSkips.count += 1;
  const id = _str(fact && fact.id);
  if (id && !_overdueSkips.warned.has(id)) {
    _overdueSkips.warned.add(id);
    console.warn(`[running-facts] overdue_review_skip id=${id} key=${_str(fact.key)} review_at=${_str(fact.review_at)}`);
  }
}

/**
 * The facts a session is delivered, plus the focus pairs that produced them. Returns
 * DATA only; rendering is elsewhere. At most `SITUATION_LIMIT`.
 */
async function situationFor(sessionCtx = {}) {
  const nowMs = _ms(sessionCtx.now) === null ? Date.now() : _ms(sessionCtx.now);
  const focus = await _collectFocus(sessionCtx, nowMs);
  const facts = listFacts({ now: nowMs });
  const delivered = [];
  for (const fact of facts) {
    const def = _subjects.get(fact.subject.kind);
    if (!def) continue;
    const asp = def.aspects[fact.aspect];
    if (!asp) continue;
    const touched = focus.has(_pairKey(fact.subject.kind, fact.subject.id));
    let pool = asp.delivery === 'pool';
    if (!pool && typeof def.poolRole === 'function') {
      try { pool = await def.poolRole(fact.subject.id) === true; } catch { pool = false; /* expected: no pool role */ }
    }
    if (!touched && !pool) continue;
    if (_isOverdueBeyondGrace(fact, nowMs)) { _recordOverdueSkip(fact); continue; }
    const entry = { fact, pool, asp };
    const adapter = _adapters.get(_pairKey(fact.subject.kind, fact.aspect));
    if (adapter) {
      try { entry.observed = await adapter(fact.subject.id); } catch { entry.observed = null; /* expected: no observation */ }
    }
    delivered.push(entry);
  }
  delivered.sort((a, b) => {
    if (a.pool !== b.pool) return a.pool ? -1 : 1;
    const rank = (e) => {
      if (e.asp.blockingStates.includes(e.fact.state)) return 0;
      if (e.asp.states[0] !== e.fact.state) return 1;
      return 2;
    };
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    const sa = _ms(a.fact.since) === null ? 0 : _ms(a.fact.since);
    const sb = _ms(b.fact.since) === null ? 0 : _ms(b.fact.since);
    return sb - sa;
  });
  const limit = Math.max(0, Math.min(SITUATION_LIMIT, delivered.length));
  return {
    facts: delivered.slice(0, limit).map((e) => ({ ...e.fact, observed: e.observed || null, pool: e.pool })),
    focus: [...focus].map((key) => { const [k, id] = key.split('\u0000'); return { kind: k, id }; }),
  };
}

async function _collectFocus(sessionCtx, nowMs) {
  const set = new Set();
  const sid = _str(sessionCtx.callerSessionId);
  for (const def of _subjects.values()) {
    if (typeof def.touch !== 'function') continue;
    try {
      const ids = await def.touch(sessionCtx);
      for (const id of (Array.isArray(ids) ? ids : [])) {
        const v = _str(id);
        if (v) set.add(_pairKey(def.kind, v));
      }
    } catch {
      /* expected: a touch fault means "this session touches nothing of this kind", never a throw */
    }
  }
  if (sid) for (const key of _focusRecords(sid, nowMs)) set.add(key);
  const prompt = typeof sessionCtx.prompt === 'string' ? sessionCtx.prompt : '';
  if (prompt) {
    for (const def of _subjects.values()) {
      if (typeof def.names !== 'function') continue;
      let names = null;
      try { names = await def.names(); } catch { names = null; /* expected: no names, no prompt match */ }
      for (const n of (Array.isArray(names) ? names : [])) {
        if (!n || !_str(n.id)) continue;
        const words = [_str(n.display), ...(Array.isArray(n.aliases) ? n.aliases.map(_str) : []), _str(n.id)]
          .filter(Boolean);
        if (words.some((w) => _wholeWord(prompt, w))) set.add(_pairKey(def.kind, _str(n.id)));
      }
    }
  }
  return set;
}

// ── runFactLifecycle ─────────────────────────────────────────────────────────────────────
function _reviewPeriod(fact, reviewAtMs, createdMs) {
  const period = reviewAtMs - createdMs;
  return period > 0 ? period : REPORTED_DEFAULT_REVIEW_MS;
}

function _isTerminalLifecycle(lifecycle) {
  return lifecycle === 'expired' || lifecycle === 'resolved' || lifecycle === 'superseded';
}

// ── The ONE owner question a revision may open ────────────────────────────────────────
// Bare `question_type`/`options` vocabulary (owner words, never a v1 kind). The question is filed
// through the SAME path the claim loop uses — `insertQuestion` — which the default opener reaches as
// `brainWrite('insertQuestion', …)` (the owner-routed write seam), and which a test overrides with a
// fake through `runFactLifecycle({ insertQuestion })`.
const FACT_QUESTION_TYPE = 'running_fact_review';
const FACT_QUESTION_OPTIONS = Object.freeze(['still_true', 'changed', 'resolved']);

function _defaultInsertQuestion(question) {
  // Lazy so requiring this module never closes a require cycle around loops/brain-write (the same
  // reason every other write path here is lazy); the process that runs the job holds a brain owner.
  return require('../loops/brain-write').brainWrite('insertQuestion', question);
}

/**
 * The one plain sentence for a revision. Built entirely from the fact (display name, aspect, the
 * stated state and, when there is one, the observed state) — no kind or aspect word is spelled here.
 */
function _ownerQuestionText(am, observedState) {
  const f = am.fact;
  const display = _str(f.subject && f.subject.display) || _str(f.subject && f.subject.id)
    || _str(f.subject && f.subject.kind) || _str(am.key);
  const aspect = _str(f.aspect);
  if (observedState) {
    return `${display} ${aspect}: you recorded "${f.state}", but the live observation now reads `
      + `"${observedState}". Does it still hold?`;
  }
  return `${display} ${aspect}: the recorded state "${f.state}" has reached its review cap at 14 days. `
    + 'Does it still hold?';
}

/**
 * Open the ONE owner question for this revision. `INSERT` is already done by the caller's `_patch`, so
 * a question fault leaves that transition intact and is REPORTED rather than thrown. The id is stored
 * on the fact by the caller so a later sweep never opens a second.
 */
async function _openOwnerQuestion(ask, row, am, observedState, result) {
  const payload = {
    question_type: FACT_QUESTION_TYPE,
    priority: observedState ? 'high' : 'normal',
    question: _ownerQuestionText(am, observedState),
    context: JSON.stringify({
      fact_id: row.id,
      key: _str(am.key),
      subject: {
        kind: am.fact.subject.kind, id: am.fact.subject.id, display: am.fact.subject.display,
      },
      aspect: am.fact.aspect,
      stated: am.fact.state,
      observed: observedState || null,
      revision: Number.isFinite(am.fact.revision) ? am.fact.revision : 1,
    }),
    options: JSON.stringify([...FACT_QUESTION_OPTIONS]),
  };
  try {
    const asked = await ask(payload);
    const id = _str(asked && asked.id);
    if (id) result.questionsOpened += 1;
    return id || null;
  } catch (error) {
    // REPORT: a question that cannot be filed is never silent and never rolls back the fact's own
    // transition (the caller patches the lifecycle regardless of this answer).
    errorSink.report('running-facts', 'open-question', error);
    return null;
  }
}

/**
 * The review_at leg of the sweep — the behaviour, unchanged in shape. Past
 * `review_at`: with no adapter the fact is `expired`; when the observation agrees, `review_at` is
 * extended by the same period, up to `created + FACT_MAX_TTL_MS`. That 14 day cap is HARD — once
 * `review_at` has reached it the window cannot be extended, so the fact ends `expired` whatever the
 * observation says, `result.capped` counts those ends, and a STATED one opens one owner question
 * asking whether it still holds.
 *
 * A stated fact the adapter disagrees with is NOT marked `contradicted` here any more: the pass
 * below owns that transition on EVERY sweep (not only at `review_at`). This leg only advances the
 * window so the next review is one period on.
 */
async function _reviewAtSweep(row, parsed, nowMs, result, ask) {
  const f = parsed.fact;
  const reviewAtMs = _ms(f.review_at);
  if (reviewAtMs === null || reviewAtMs > nowMs) return;
  result.reviewed += 1;
  const createdMs = _ms(f.created) === null ? reviewAtMs : _ms(f.created);
  const period = _reviewPeriod(f, reviewAtMs, createdMs);
  const cap = createdMs + FACT_MAX_TTL_MS;
  const advance = _iso(Math.min(reviewAtMs + period, cap));
  // The hard cap comes FIRST, before the adapter is even consulted — past `created + 14 d` no
  // observation can keep the fact alive, so it ends exactly like the no-adapter branch below.
  if (reviewAtMs >= cap) {
    const patch = { lifecycle: 'expired', expired_at: _iso(nowMs) };
    // A STATED fact ending at the cap asks the owner whether it still holds (one per
    // revision); a reported one is its producer's to restate, so it asks nothing. Opened BEFORE the
    // one patch, so the expiry and the question id land together (a second patch would re-merge the
    // row's pre-expiry `am` and undo the expiry).
    if (f.origin === 'stated' && !_str(f.question_id)) {
      const id = await _openOwnerQuestion(ask, row, parsed.am, null, result);
      if (id) patch.question_id = id;
    }
    await _patch(row, parsed.am, patch, { status: 'retracted', validTo: _iso(nowMs) });
    result.expired += 1;
    result.capped += 1;
    return;
  }
  const adapter = _adapters.get(_pairKey(f.subject.kind, f.aspect));
  if (!adapter) {
    await _patch(row, parsed.am, { lifecycle: 'expired', expired_at: _iso(nowMs) },
      { status: 'retracted', validTo: _iso(nowMs) });
    result.expired += 1;
    return;
  }
  let observed = null;
  try { observed = await adapter(f.subject.id); } catch { observed = null; /* expected: no observation */ }
  if (observed && observed.state === f.state) {
    // Below the cap, `reviewAtMs + period` is always strictly greater than `reviewAtMs` (period > 0),
    // so the extension always moves the window forward; the cap only clamps it.
    await _patch(row, parsed.am, { review_at: advance });
    result.extended += 1;
    return;
  }
  if (observed && observed.state !== f.state && f.origin === 'stated') {
    // The owner's fact is never silently overwritten, and the contradiction transition is the
    // pass's (below); here the window simply advances so the next review is one period on.
    await _patch(row, parsed.am, { review_at: advance });
    result.extended += 1;
    return;
  }
  await _patch(row, parsed.am, { lifecycle: 'expired', expired_at: _iso(nowMs) },
    { status: 'retracted', validTo: _iso(nowMs) });
  result.expired += 1;
}

/**
 * The contradiction pass, run on EVERY sweep for an `active` or `contradicted` STATED
 * fact whose (kind, aspect) has an adapter:
 *   * observation null → nothing changes;
 *   * observed differs → record `disagree_since` the FIRST time seen; once `now - disagree_since >=
 *     FACT_CONTRADICTION_MS` and the fact is `active`, mark it `contradicted` (keeping `observed_state`
 *     and `contradiction_at`) and open EXACTLY ONE owner question, whose id is stored on the fact;
 *   * observed equals the stated state → clear `disagree_since`; a `contradicted` fact returns to
 *     `active` (its question is left as it is — never auto-closed).
 * A reported fact keeps today's behaviour: it is re-derived by its producer, never contradicted here.
 */
async function _contradictionPass(row, parsed, nowMs, result, ask) {
  const f = parsed.fact;
  if (f.origin !== 'stated') return;
  const adapter = _adapters.get(_pairKey(f.subject.kind, f.aspect));
  if (!adapter) return;
  let observed = null;
  try { observed = await adapter(f.subject.id); } catch { observed = null; /* expected: no observation, no flip */ }
  if (!observed || typeof observed.state !== 'string') return; // Null changes nothing
  if (observed.state === f.state) {
    // Agreement: clear the disagreement clock, and return a contradicted fact to active. The owner
    // question opened at the contradiction is left exactly as it is.
    const hasClock = _ms(f.disagree_since) !== null;
    if (hasClock || f.lifecycle === 'contradicted') {
      const patch = { disagree_since: null };
      if (f.lifecycle === 'contradicted') patch.lifecycle = 'active';
      await _patch(row, parsed.am, patch);
    }
    return;
  }
  if (_ms(f.disagree_since) === null) {
    // First sighting of the disagreement: start the clock, change no lifecycle.
    await _patch(row, parsed.am, { disagree_since: _iso(nowMs) });
    return;
  }
  if (f.lifecycle !== 'active') return; // already contradicted (or beyond) — never a second question
  if (nowMs - _ms(f.disagree_since) < FACT_CONTRADICTION_MS) return; // shorter than the threshold
  const patch = {
    lifecycle: 'contradicted', contradiction_at: _iso(nowMs), observed_state: observed.state,
  };
  if (!_str(f.question_id)) {
    const id = await _openOwnerQuestion(ask, row, parsed.am, observed.state, result);
    if (id) patch.question_id = id;
  }
  await _patch(row, parsed.am, patch);
  result.contradicted += 1;
}

/**
 * The 10-minute sweep. Two legs per row: the review_at leg (`_reviewAtSweep`,
 * the window/expiry/cap logic) and the contradiction leg (`_contradictionPass`, the rule,
 * which runs on EVERY sweep, not only at `review_at`). The review leg runs first, so a fact that ends
 * at the cap is already terminal before the pass is consulted.
 *
 * @param {{now?: number|string|null, insertQuestion?: Function|null}} [options]
 *   `insertQuestion` is the injectable owner-question opener (default
 *   `brainWrite('insertQuestion', …)`, the claim loop's own path).
 */
async function runFactLifecycle({ now = null, insertQuestion = null } = {}) {
  const nowMs = _ms(now) === null ? Date.now() : _ms(now);
  const ask = typeof insertQuestion === 'function' ? insertQuestion : _defaultInsertQuestion;
  const result = { reviewed: 0, extended: 0, expired: 0, contradicted: 0, capped: 0, questionsOpened: 0 };
  for (const row of _store().listFactRows()) {
    if (row.status !== 'active') continue;
    const parsed = _rowWithFact(row);
    if (!parsed) continue;
    if (_isTerminalLifecycle(parsed.fact.lifecycle)) continue;
    await _reviewAtSweep(row, parsed, nowMs, result, ask);
    // Reload: the review leg may have advanced the window or ended the fact. The pass reads the row as
    // it now stands, so a capped/expired fact never reaches it and never opens a second question.
    const fresh = _store().getFactRow(row.id);
    const next = fresh ? _rowWithFact(fresh) : null;
    if (!next || _isTerminalLifecycle(next.fact.lifecycle)) continue;
    await _contradictionPass(fresh, next, nowMs, result, ask);
  }
  return result;
}

// ── flags (default ON; only an explicit `0` turns it off) ────────────────────────────────────
function _enabled() {
  return boolFlag('MEMDA_RUNNING_FACTS', true);
}

// ── Storage registration (the domain registry entry) ──────────────────────────────────────────
// Registering a `noteType:'fact'` domain beside `writing` does two things: the claim loop skips every
// domain whose noteType is not 'claim' (so no fact row is ever claimed), and any reader can ask the
// registry what the fact vocabulary is. The three loop steps are never called — facts run on their own
// job — so each refuses loudly rather than half-running.
function _ownJob() {
  throw new Error(OWN_JOB_ERROR);
}

function registerRunningFactsDomain(register = require('./agent-memory-claims').registerClaimDomain) {
  return register({
    name: FACT_DOMAIN,
    noteType: FACT_NOTE_TYPE,
    facets: ['subject_kind', 'subject_id', 'aspect'],
    facetValue: (facet, value) => ['subject_kind', 'subject_id', 'aspect'].includes(facet)
      && typeof value === 'string' && value.length > 0,
    checkpoint: _ownJob,
    reprove: _ownJob,
    render: _ownJob,
  });
}

registerRunningFactsDomain();

/** Test-only: empty the registries so a file can register its own fixtures. */
function _resetFactRegistryForTest() {
  _subjects.clear();
  _adapters.clear();
  _services.clear();
  _focus.clear();
  _storeImpl = null;
  _overdueSkips.count = 0;
  _overdueSkips.warned.clear();
}

module.exports = {
  FACT_NOTE_TYPE,
  FACT_ORIGINS,
  FACT_LIFECYCLE,
  FACT_MAX_TTL_MS,
  STATED_DEFAULT_REVIEW_MS,
  REPORTED_DEFAULT_REVIEW_MS,
  FACT_CONTRADICTION_MS,
  FOCUS_TOUCH_TTL_MS,
  SITUATION_LIMIT,
  SITUATION_BUDGET,
  DELIVERY_CLASSES,
  UNKNOWN_STATE,
  FACT_QUESTION_TYPE,
  FACT_QUESTION_OPTIONS,
  FACT_DOMAIN,
  FACT_EXTRACTION_METHOD,
  FACT_SCOPE,
  OWN_JOB_ERROR,
  factKey,
  registerFactSubject,
  registerFactAdapter,
  registerFactService,
  listFactServices,
  getFactSubject,
  listFactSubjects,
  factLifecycleJobDescriptor,
  registerRunningFactsDomain,
  setFact,
  resolveFact,
  listFacts,
  checkSubject,
  resolveSubject,
  touchSubjectByName,
  situationFor,
  overdueSkips,
  touchFocus,
  promoteStated,
  promotePendingFacts,
  runFactLifecycle,
  _enabled,
  _setFactStoreForTest,
  _resetFactRegistryForTest,
};
