'use strict';

// The `memda_fact` MCP tool handler.
//
// WHY THIS IS ITS OWN MODULE. `memory/writing-pack.js` (the dispatch the MCP server reaches as
// `S.writingTools`) is at its 1500-line file-size cap, so the handler lives here exactly as
// `memda_claim_state` moved into memory/claim-state-tool.js and `memda_writing_rule` into
// memory/writing-rule-tool.js. writing-pack.js requires this one LAZILY, inside its dispatch switch
// (`case 'memda_fact': return require('./fact-tool').execute(args, context)`), so there is no require
// cycle: nothing here requires ./writing-pack back.
//
// THE TOOL IS GENERIC. It never branches on a subject kind or an aspect name. The whole vocabulary —
// kinds, aspects, states, blocking sets, delivery classes — is DATA that arrives at run time through
// the registered resolvers, exposed verbatim by the `kinds` action; every write and every validation
// is the store's own (`brain/running-facts.js`), never a second copy here.
//
// THE CALLER'S IDENTITY IS NEVER AN ARGUMENT. The session id comes from the MCP dispatch context
// through lib/agent-memory-tools#callerSessionId — the same seam memory/claim-state-tool.js and
// memory/writing-rule-tool.js use. `args.session_id` is ignored: an explicit alternate session is a
// claim, not an identity. A stated fact is proved against THIS session's retained human prompts, so
// the identity is what makes the proof meaningful.

const facts = require('../brain/running-facts');
const { callerSessionId } = require('../lib/agent-memory-tools');

const ACTIONS = Object.freeze(['set', 'resolve', 'list', 'kinds']);

/**
 * A process that serves `memda_fact` (the MCP server, a worker) has no kinds or
 * adapters unless they are registered HERE. Both registrations are idempotent, so this is safe to run
 * on every call and beside the memory-job registration. Required lazily so the tool module carries no
 * top-level edge into the memory layer's own tree.
 */
function _ensureRegistrations() {
  require('./fact-subjects').registerFactSubjects();
  require('./fact-adapters').registerFactAdapters();
}

function _str(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function _plain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/** The sentence a `directive_needs_end` refusal carries: the open-ended-rule door is named. */
const DIRECTIVE_HINT = 'A policy in force must name its end with `expected_until`. If this is an open-ended rule instead, record it with memda_claim_state.';

/**
 * `kinds` — the registered subject kinds, each with its aspects, states and delivery class. Built
 * straight from `listFactSubjects()`: this module adds no vocabulary of its own.
 */
function kindsView() {
  return facts.listFactSubjects().map((def) => ({
    kind: def.kind,
    aspects: Object.keys(def.aspects).map((aspect) => {
      const asp = def.aspects[aspect];
      return {
        aspect,
        states: [...asp.states],
        blocking_states: [...asp.blockingStates],
        requires_end: asp.requiresEnd === true
          || (Array.isArray(asp.requiresEndStates) && asp.requiresEndStates.length > 0),
        delivery: asp.delivery,
        directive: asp.directive === true,
      };
    }),
  }));
}

/** The refusal shape: `{ok:false, code}` plus the hint where it applies. */
function refusal(action, result) {
  const code = _str(result && result.code) || 'unknown_error';
  const out = { ok: false, action, code };
  // An open-ended rule does not belong here — the refusal names its door.
  if (code === 'directive_needs_end') out.hint = DIRECTIVE_HINT;
  return out;
}

/** `set` — write (or replay) one fact through the store, and answer `active` when the proof held. */
async function setAction(args, context) {
  const input = {
    subject: _plain(args.subject) || {},
    aspect: _str(args.aspect),
    state: _str(args.state),
    origin: _str(args.origin),
    owner_words: args.owner_words,
    guidance: args.guidance,
    expected_until: args.expected_until,
    evidence: Array.isArray(args.evidence) ? args.evidence : [],
  };
  const result = await facts.setFact(
    { callerSessionId: callerSessionId(args, context), now: Date.now() },
    input,
  );
  if (!result || result.ok !== true) return refusal('set', result);
  return {
    ok: true,
    action: 'set',
    id: result.id,
    revision: result.revision,
    lifecycle: result.lifecycle,
    noop: result.noop === true,
  };
}

/** `resolve` — invalidate the active fact for one (subject, aspect). */
async function resolveAction(args, context) {
  const subject = _plain(args.subject) || {};
  const result = await facts.resolveFact(
    { callerSessionId: callerSessionId(args, context), now: Date.now() },
    { subject: { kind: _str(subject.kind), name: _str(subject.name), id: _str(subject.id) }, aspect: _str(args.aspect), reason: _str(args.reason) },
  );
  if (!result || result.ok !== true) return refusal('resolve', result);
  return { ok: true, action: 'resolve', id: result.id, lifecycle: 'resolved' };
}

/**
 * `list` — the stored facts (history excluded unless asked). Each carries the `observed` block the ONE
 * check produces, so a caller never reads a stored state as if it were the live one.
 */
async function listAction(args) {
  const rows = facts.listFacts({ includeHistory: args.include_history === true, now: Date.now() });
  const out = [];
  for (const row of rows) {
    const check = await facts.checkSubject({ kind: row.subject.kind, id: row.subject.id, aspect: row.aspect });
    out.push({ ...row, observed: check.observed || null });
  }
  return { ok: true, action: 'list', facts: out };
}

/**
 * The tool entry. The flag, the action and the disabled answer run for every call, so
 * `MEMDA_RUNNING_FACTS=0` refuses all four actions with the same code.
 */
async function execute(args = {}, context = {}) {
  const a = _plain(args) || {};
  if (!facts._enabled()) return { ok: false, code: 'running_facts_disabled' };
// A fresh registry (this process may never have run the memory job) still serves every
  // registered kind and adapter. Idempotent, so a repeated call is a no-op.
  _ensureRegistrations();
  const action = _str(a.action).toLowerCase();
  if (!ACTIONS.includes(action)) return { ok: false, code: 'invalid_action' };
  if (action === 'kinds') return { ok: true, action, kinds: kindsView() };
  if (action === 'list') return listAction(a);
  if (action === 'resolve') return resolveAction(a, context);
  return setAction(a, context);
}

/**
 * The process-wide running-facts
 * store, with the v1 kinds/adapters ensured ONCE before it is returned. A caller OUTSIDE the memory
 * layer (the MCP dispatch's hub/route seams in mcp-server/parts/02-build-degraded.js, the recall
 * handler in lib/agent-memory-tools.js) reaches the store through THIS, so a process that never ran
 * the memory job (`memory/memory-jobs.js`) still resolves subjects and unions real kinds instead of
 * delivering nothing. Registration is idempotent, and the `MEMDA_RUNNING_FACTS !== '0'` gate is
 * preserved: when the feature is disabled no kind is registered and no subject resolves, so the
 * situation is empty exactly as before.
 */
function factStore() {
  if (facts._enabled()) {
    try {
      _ensureRegistrations();
    } catch (error) {
      // REPORT: a registration fault must not fail the caller (a recall or a hub touch that reaches
      // the store) — the store is still returned, and an unregistered kind simply resolves nothing.
      require('../lib/error-sink').report('running-facts', 'register-subjects', error);
    }
  }
  return facts;
}

module.exports = { execute, ACTIONS, factStore };
