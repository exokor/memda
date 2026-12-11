'use strict';

// The `memda_routing_rule` handler — state, list
// and remove ONE routing rule (a fact about which model fits which lane job).
//
// MODELLED ON `memda_writing_rule` (memory/writing-rule-tool.js) ON PURPOSE. The two tools share the
// same three actions, the same proof-shaped `set` (the owner's own words, found in the calling
// session's retained human prompts — never parsed, never authored by a model) and the same store
// seam. Only the vocabulary differs: routing rules key on a role/model/job/verdict or a route/tool,
// carry a `prefer`, and the fidelity check runs under the `owner-routing` proof scope.
//
// THE CALLER'S IDENTITY IS NEVER AN ARGUMENT, exactly as in the writing tool: the session id
// comes from the proxy-injected context through lib/agent-memory-tools#callerSessionId. The proof
// itself is the ONE shared `proveQuote` (memory/writing-rule-tool.js) over `memory/owner-rows.js`, so
// a rule is proved one way wherever it is stated — this module holds no second copy of the query.
//
// REFUSALS: `text_not_owner_words` (the words are not in a retained owner prompt),
// `model_unknown`, `lane_class_invalid`, `need_invalid`, plus `invalid_action`, `routing_rules_off`,
// `brain_unavailable`, `caller_unresolved`, `text_required`, `prefer_invalid`, `invalid_scope`,
// `id_required`.

const brain = require('../brain');
const { brainWrite } = require('../loops/brain-write');
const errorSink = require('../lib/error-sink');
const {
  ROUTING_PREFERENCES,
  ROUTING_LANE_CLASSES,
  ROUTING_NEEDS,
  routingRulesEnabled,
  routingStatedKey,
} = require('../brain/agent-memory-writing');
const { createRoutingNotes } = require('./routing-rules-store');
const { proveQuote } = require('./writing-rule-tool');

// The three actions and the owner's own word bounds — the same 8..200 the writing tool carries
// (the shared EVIDENCE_MIN_CHARS/MAX_SUMMARY contract).
const ACTIONS = Object.freeze(['set', 'list', 'remove']);
const MIN_TEXT_CHARS = 8;
const MAX_TEXT_CHARS = 200;
const SCOPE_GLOBAL = 'global';
const SCOPE_TICKET = 'ticket';
const LIST_STATUSES = Object.freeze(['active', 'disputed', 'retracted']);

function openDb() {
  try {
    return brain.ensureDb();
  } catch {
    // REPORT: no brain on this host -> the tool answers `brain_unavailable` rather than throwing.
    return null;
  }
}

function notesFacade() {
  return createRoutingNotes({ brain, commit: (options) => brainWrite('commitAgentMemory', options) });
}

// The trusted write context. `allow_global` is true because a global routing rule IS a global/owner
// row by construction; `writer` is left unset (only a `summarized` rule, written by the daily job,
// carries one). Every value here is derived from the proxy context, never from an argument.
function writeContext(sessionId) {
  return {
    session_id: sessionId,
    repository_id: null,
    memory_repository_id: null,
    allow_global: true,
    native_memory: null,
  };
}

// A bounded, non-empty string argument (or null when absent).
function _optString(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

// `scope?: 'global'|'ticket'`. Absent or `'global'` -> the owner scope; `'ticket'` -> the named
// ticket (which must carry an id). Anything else is refused rather than silently rescoped.
function resolveScope(args) {
  const raw = _optString(args.scope);
  if (raw === null || raw === SCOPE_GLOBAL) return { ok: true, scope: SCOPE_GLOBAL, ticketId: null };
  if (raw === SCOPE_TICKET) {
    const ticket = _optString(args.ticket_id);
    return ticket ? { ok: true, scope: SCOPE_TICKET, ticketId: ticket } : { ok: false, code: 'invalid_scope' };
  }
  return { ok: false, code: 'invalid_scope' };
}

function resolveStatuses(value) {
  if (!Array.isArray(value) || !value.length) return null;
  const statuses = value
    .map((entry) => (typeof entry === 'string' ? entry.trim().toLowerCase() : ''))
    .filter((entry) => LIST_STATUSES.includes(entry));
  return statuses.length ? statuses : null;
}

/**
 * `{action:'set'}` — state ONE routing rule in the owner's own words. Every non-text argument is
 * checked against its CLOSED set here (so a bad one is refused before anything is written), the words
 * are proved against the caller's retained prompts, and the store's door re-proves custody under the
 * `owner-routing` proof scope.
 */
async function setRule(args, context, db) {
  const text = typeof args.text === 'string' ? args.text.trim() : '';
  if (text.length < MIN_TEXT_CHARS || text.length > MAX_TEXT_CHARS) return { ok: false, code: 'text_required' };

  const prefer = _optString(args.prefer);
  if (prefer !== null && !ROUTING_PREFERENCES.includes(prefer)) return { ok: false, code: 'prefer_invalid' };
  // `model` is a registry model id or phrase; a supplied but empty/non-string value has no identity.
  let model = null;
  if (args.model !== undefined && args.model !== null) {
    model = _optString(args.model);
    if (model === null) return { ok: false, code: 'model_unknown' };
  }
  const laneClass = _optString(args.lane_class);
  if (laneClass !== null && !ROUTING_LANE_CLASSES.includes(laneClass)) return { ok: false, code: 'lane_class_invalid' };
  const need = _optString(args.need);
  if (need !== null && !ROUTING_NEEDS.includes(need)) return { ok: false, code: 'need_invalid' };
  const scope = resolveScope(args);
  if (!scope.ok) return { ok: false, code: scope.code };

  const sessionId = callerSessionIdMaybe(args, context);
  if (!sessionId) return { ok: false, code: 'caller_unresolved' };

  const found = proveQuote({ quote: text, session: sessionId, db });
  if (!found) return { ok: false, code: 'text_not_owner_words' };

  // The rule's `text` IS the owner's own words; the store's door fidelity contract also requires
  // the note BODY (and the evidence quote) to be a COMPLETE source paragraph. So both are the LOCATED
  // source spans (`found.summary` the owner's sentence, `found.body` its containing paragraph), not
  // the caller's re-typed copy — the key still derives from the normalised sentence, so it is unchanged.
  const result = await notesFacade().writeStated({
    text: found.summary,
    paragraph: found.body,
    prefer,
    model,
    laneClass,
    need,
    scope: scope.scope,
    ticketId: scope.ticketId,
    evidenceRefs: [{ source_id: found.ref, revision: found.revision, role: 'user', quote: found.body }],
    context: writeContext(sessionId),
  });
  if (!result || result.ok !== true) return { ok: false, code: (result && result.reason) || 'brain_unavailable' };
  const rule = await readRuleView(db, result.id);
  return { ok: true, id: result.id, key: routingStatedKey(text), status: 'live', ...(result.reused ? { duplicate: true } : {}), ...(rule ? { rule } : {}) };
}

// The caller's session id, resolved through the ONE shared seam. Imported lazily so this module's
// require graph stays a leaf (lib/agent-memory-tools.js reaches the store, not this tool).
function callerSessionIdMaybe(args, context) {
  // eslint-disable-next-line global-require
  const { callerSessionId } = require('../lib/agent-memory-tools');
  return callerSessionId(args, context);
}

// Re-read the row just written, so `set` answers with the stored view (revision, scope, status).
async function readRuleView(db, id) {
  if (!id) return null;
  try {
    const listed = notesFacade();
    const view = typeof listed.listRoutingNotes === 'function'
      ? listed.listRoutingNotes({ statuses: LIST_STATUSES }).notes.find((note) => note.id === id)
      : null;
    return view || null;
  } catch (error) {
    // REPORT: a re-read failure must not fail a write that already succeeded; the id is returned.
    errorSink.report('routing-rule', 'set-re-read', error);
    return null;
  }
}

// A finite number read off a stored count, or `fallback` (never a fabricated `0` for a missing ratio).
function _finiteOr(value, fallback) {
  if (value === null || value === undefined) return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * The readings a MEASURED rule lists with — its state, the incumbent it was measured
 * against, the model it prefers, the judgeable item count, how many were excluded and the cost ratio.
 * Every value comes off the stored row (`routingView`'s `verdict`/`incumbent`/`prefer`/`counts`), so a
 * reader that holds no measurements can still show them — never a re-derivation. Returns
 * `null` for every other origin, so those rules list exactly as they did before.
 */
function measuredFieldsOf(view) {
  if (!view || view.origin !== 'measured') return null;
  const counts = view.counts && typeof view.counts === 'object' ? view.counts : {};
  return {
    state: view.verdict || null,
    prefer: view.prefer || null,
    incumbent: view.incumbent || null,
    condition: view.condition_key || null,
    n_judgeable: _finiteOr(counts.n, 0),
    excluded: _finiteOr(counts.excluded, 0),
    p_non_inferior: _finiteOr(counts.p_non_inferior, null),
    cost_ratio: _finiteOr(counts.cost_ratio, null),
  };
}

function listRules(args) {
  const statuses = resolveStatuses(args.status);
  const listed = notesFacade().listRoutingNotes(statuses ? { statuses } : {});
  // A measured rule carries its own reading under `measured`; every other origin is
  // returned UNCHANGED (the same object), so today's list output is byte-identical for them.
  const rules = (listed.notes || []).map((view) => {
    const measured = measuredFieldsOf(view);
    return measured ? { ...view, measured } : view;
  });
  return { ok: true, rules };
}

async function removeRule(args) {
  const id = _optString(args.id);
  if (!id) return { ok: false, code: 'id_required' };
  const result = await notesFacade().forgetRoutingNote(id);
  if (result && result.ok === true) return { ok: true, id };
  return { ok: false, code: (result && result.reason) || 'not_found' };
}

/**
 * The `memda_routing_rule` tool. `args.action` picks the branch; the flag, `invalid_action` and
 * the brain check run for every call.
 */
async function execute(args = {}, context = {}) {
  if (!routingRulesEnabled()) return { ok: false, code: 'routing_rules_off' };
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
  if (!ACTIONS.includes(action)) return { ok: false, code: 'invalid_action' };
  const db = openDb();
  if (!db) return { ok: false, code: 'brain_unavailable' };
  if (action === 'list') return listRules(args);
  if (action === 'remove') return removeRule(args);
  return setRule(args, context, db);
}

module.exports = {
  execute,
  setRule,
  listRules,
  removeRule,
  measuredFieldsOf,
  resolveScope,
  resolveStatuses,
  ACTIONS,
  MIN_TEXT_CHARS,
  MAX_TEXT_CHARS,
  LIST_STATUSES,
};
