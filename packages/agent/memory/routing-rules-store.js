'use strict';

// The `routing` rule store —
// the facade the `memda_routing_rule` tool and the daily job (memory/routing-rules.js)
// call, exactly as memory/writing-rule-tool.js and memory/writing-rules.js call
// brain/agent-memory-writing.js#createWritingNotes.
//
// WHY IT IS ITS OWN MODULE. The lifecycle (code-derived key, stated/summarized/capability origins,
// active/disputed/retracted statuses, `superseded_by`, stated-rule immutability) is the ONE already
// implemented in brain/agent-memory-writing.js — generalised there by knowledge type (`TYPES`). This
// module adds only the routing-shaped builders on top of that facade and never restates a rule of the
// lifecycle, so a routing rule and a writing rule cannot drift apart.
//
// A RULE IS NEVER NAMED BY A MODEL. Every key is code-derived: `routing/<role>/<model>/
// <jobKey>/<verdict>` for a learned/observed rule, `routing/capability/<route>/lacks/<tool>` for a
// capability rule and `routing/stated/<sha12(text)>` for the owner's own words. No text is authored by
// a model and no phrase list maps brief words to a model or a need (the owner's ruling).
//
// THE STORE OPENS NO DATABASE. `commit` is the caller's own write seam (the tool passes
// `(options) => brainWrite('commitAgentMemory', options)`; the job passes its own in-process
// `commitAgentMemory`), and `brain` is the caller's binding for the status transitions and the list
// read. This mirrors createWritingNotes exactly, so a read-only-brained process routes its writes to
// the owner the same way it already does for a writing rule.

const {
  ROUTING_TYPE,
  ROUTING_RULES_JOB,
  ROUTING_ROLES,
  ROUTING_NEEDS,
  ROUTING_LANE_CLASSES,
  ROUTING_SCOPE_GLOBAL,
  routingRulesEnabled,
  routingJobKey,
  routingKey,
  routingCapabilityKey,
  routingStatedKey,
  routingMeasuredKey,
  routingRoleToken,
  routingView,
  isRoutingRow,
  ruleRowsOfType,
} = require('../brain/agent-memory-writing');

// The bounded read window for the list helper (one home never holds more active rules than this in
// practice — the job writes at most a handful per (role, model, jobKey)).
const LIST_LIMIT = 500;
const ROUTING_STATUSES = Object.freeze(['active', 'disputed', 'retracted']);

/** True when `value` is a non-empty, trimmed string. */
function _text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * The write/list facade for `routing` rules. See the module header: `commit` is REQUIRED for a write,
 * `brain` is REQUIRED for the transitions and the list read.
 */
function createRoutingNotes({ commit = null, brain = null, now = null } = {}) {
  const _now = typeof now === 'function' ? now : () => new Date().toISOString();
  const _brain = () => {
    if (!brain) throw new Error('createRoutingNotes: a `brain` binding is required to read or transition a routing rule');
    return brain;
  };
  const _requireCommit = () => {
    if (typeof commit !== 'function') {
      throw new Error('createRoutingNotes: a `commit` write seam is required to write a routing rule');
    }
    return commit;
  };

  // The trusted context a job write carries. `writer` is what validateRoutingNote checks for a
  // `summarized` rule; `allow_global` is true because a global routing rule is a global/owner row by
  // construction. Neither value is ever taken from a model argument.
  function jobContext() {
    return { session_id: ROUTING_RULES_JOB, writer: ROUTING_RULES_JOB, allow_global: true, native_memory: null };
  }

  function _reused(result) {
    if (result && result.ok === true && result.changed === false) return { ...result, reused: true };
    return result;
  }

  function _row(id) {
    const rowId = _text(id);
    if (!rowId) return null;
    const row = _brain().getKnowledge(rowId);
    if (!row) return null;
    return isRoutingRow(row) ? row : null;
  }

  /** One stored routing row -> the view (or null). The id is the caller's handle for `remove`. */
  function _view(id) {
    const row = _row(id);
    if (!row) return null;
    return routingView(row);
  }

  // The scope a caller may name: `'global'` (default) or `{kind:'ticket', id}` / a ticket id string.
  function _scopeOfArgs({ scope = null, ticketId = null } = {}) {
    const kind = _text(scope);
    if (kind === null || kind === 'global') return { ...ROUTING_SCOPE_GLOBAL };
    if (kind === 'ticket') {
      const id = _text(ticketId) || '';
      return id ? { kind: 'ticket', id } : null;
    }
    return null;
  }

  /**
   * `{action:'set'}` — write (or replay) ONE stated routing rule. `text` must be the owner's own
   * words; the caller (the tool) has already proved that against retained prompts, and the store's door
   * re-runs the word-for-word check under ROUTING_PROOF_SCOPE. The key is code-derived from the text,
   * so the same words always produce the SAME row.
   *
   * `paragraph` is the WHOLE source paragraph the words were quoted from: the door's fidelity contract
   * requires the note body (and the evidence quote) to be a COMPLETE paragraph, so a rule stated inside
   * a longer paragraph keeps it here. It defaults to `text` (a rule that IS its own paragraph).
   */
  async function writeStated({
    text, paragraph = null, prefer = null, model = null, laneClass = null, shape = null, need = null,
    scope = null, ticketId = null, role = ROUTING_ROLES[0], evidence = [], evidenceRefs = [],
    context = null, counts = null,
  } = {}) {
    const say = _text(text);
    if (!say) return { ok: false, reason: 'text_required' };
    const body = _text(paragraph) || say;
    const resolvedScope = _scopeOfArgs({ scope, ticketId });
    if (!resolvedScope) return { ok: false, reason: 'invalid_scope' };
    const job = routingJobKey({ laneClass: _text(laneClass), shape: _text(shape), need: _text(need) });
    const note = {
      key: routingStatedKey(say),
      type: ROUTING_TYPE,
      origin: 'stated',
      role,
      model: _text(model),
      job: {
        class: _text(laneClass) || undefined,
        shape: _text(shape) || undefined,
        need: _text(need) || undefined,
      },
      verdict: null,
      prefer: _text(prefer),
      scope: resolvedScope,
      summary: say,
      body,
      said: say,
      counts,
      // Payload `evidence` is the ticket-id list carried IN the note; `evidenceRefs` is the door's
      // source-custody reference which its fidelity check re-proves (the caller already found it).
      evidence: Array.isArray(evidence) ? evidence : [],
      jobKey: job,
    };
    return _reused(await _requireCommit()({ action: 'remember', note, evidence: evidenceRefs, context }));
  }

  /**
   * One observed CAPABILITY rule (`lacks`), keyed by ROUTE and tool, never by model. Written
   * by the daily job in production; exposed here so the tool and the job build it one way.
   */
  async function writeCapability({ route, tool, text, role = ROUTING_ROLES[0], evidence = [], counts = null } = {}) {
    const routeKey = _text(route);
    const toolName = _text(tool);
    const say = _text(text);
    if (!routeKey || !toolName || !say) return { ok: false, reason: 'capability_incomplete' };
    const note = {
      key: routingCapabilityKey({ route: routeKey, tool: toolName }),
      type: ROUTING_TYPE,
      origin: 'capability',
      role,
      model: null,
      route: routeKey,
      tool: toolName,
      job: {},
      verdict: 'lacks',
      prefer: null,
      scope: { ...ROUTING_SCOPE_GLOBAL },
      summary: say,
      body: say,
      counts,
      evidence: Array.isArray(evidence) ? evidence : [],
    };
    return _reused(await _requireCommit()({ action: 'remember', note, evidence: [], context: jobContext() }));
  }

  /**
   * One LEARNED rule (`fit`/`unfit`) for a (role, model, jobKey). Written by the daily
   * job only. `verdict` is decided by the job from the ledger counts behind the Wilson gate, never by a
   * model.
   */
  async function writeSummarized({
    role = ROUTING_ROLES[0], model, laneClass = null, shape = null, need = null, verdict,
    text, counts = null, evidence = [], key = null,
  } = {}) {
    const say = _text(text);
    const job = routingJobKey({ laneClass: _text(laneClass), shape: _text(shape), need: _text(need) });
    const derived = key || routingKey({ role, model, jobKey: job, verdict });
    const note = {
      key: derived,
      type: ROUTING_TYPE,
      origin: 'summarized',
      role,
      model: _text(model),
      job: {
        class: _text(laneClass) || undefined,
        shape: _text(shape) || undefined,
        need: _text(need) || undefined,
      },
      verdict,
      prefer: null,
      scope: { ...ROUTING_SCOPE_GLOBAL },
      summary: say || derived,
      body: say || derived,
      counts,
      evidence: Array.isArray(evidence) ? evidence : [],
    };
    return _reused(await _requireCommit()({ action: 'remember', note, evidence: [], context: jobContext() }));
  }

  /** `update` — supersede one summarized rule with a new revision (the job's op). */
  async function updateSummarized({ id, expected_revision, text, counts = null, evidence = null } = {}) {
    const view = _view(id);
    if (!view) return { ok: false, reason: 'not_found' };
    if (view.origin !== 'summarized') return { ok: false, reason: 'stated_rule_immutable' };
    const say = _text(text) || view.text;
    const note = {
      key: view.key,
      type: ROUTING_TYPE,
      origin: 'summarized',
      role: view.role,
      model: view.model,
      route: view.route,
      job: view.job || {},
      verdict: view.verdict,
      prefer: view.prefer,
      scope: view.scope || { ...ROUTING_SCOPE_GLOBAL },
      summary: say,
      body: say,
      counts: counts || view.counts || null,
      evidence: Array.isArray(evidence) ? evidence : (view.evidence || []),
    };
    return _requireCommit()({
      action: 'correct',
      id: view.id,
      expected_revision: Number.isFinite(expected_revision) ? expected_revision : view.revision,
      note,
      evidence: [],
      context: jobContext(),
    });
  }

  /**
   * The CALIBRATED CELL rule for one (pair, cell), keyed by `routingCellKey(...)`
   * (`routing/cell/<pair_key>/<cell>`). Written by the daily job's cell fold ONLY: `state` is a cell
   * STATE and `lead` a LEAD ROLE, both decided by the fold from the ledger counts, never by a model.
   *
   * UPSERTS by key through the same door every other write uses: an existing row for the key is
   * CORRECTED in place (so a re-run never duplicates a row), and an owner-STATED row on that key is
   * refused untouched (`stated_rule_immutable`) — stated beats calibrated.
   */
  async function writeCell({ key, cell, state, lead, counts = null, text = null, evidence = [] } = {}) {
    const cellKey = _text(key);
    const cellName = _text(cell);
    const say = _text(text) || cellName;
    if (!cellKey || !cellName || !say) return { ok: false, reason: 'cell_incomplete' };
    const existing = listRoutingNotes({ statuses: ROUTING_STATUSES }).notes.find((view) => view.key === cellKey) || null;
    if (existing && existing.origin === 'stated') return { ok: false, reason: 'stated_rule_immutable' };
    const note = {
      key: cellKey,
      type: ROUTING_TYPE,
      origin: 'calibrated',
      role: ROUTING_ROLES[0],
      model: null,
      job: cellName,
      verdict: _text(state),
      prefer: _text(lead),
      scope: { ...ROUTING_SCOPE_GLOBAL },
      summary: say,
      body: say,
      counts,
      evidence: Array.isArray(evidence) ? evidence : [],
    };
    if (existing) {
      return _requireCommit()({
        action: 'correct',
        id: existing.id,
        expected_revision: existing.revision,
        note,
        evidence: [],
        context: jobContext(),
      });
    }
    return _reused(await _requireCommit()({ action: 'remember', note, evidence: [], context: jobContext() }));
  }

  /**
   * The MEASURED rule for one
   * (role, job, condition), keyed by `routingMeasuredKey(...)`
   * (`routing/measured/<role>/<job>/<condition>`). Written by the daily job's measured fold ONLY.
   *
   * THE TEXT IS NEVER AUTHORED. Its state, its preferred model and its text are
   * `packages/shared/routing-rule-compute.js#computeRule`'s; this facade cannot recompute them (it holds no
   * rows), so it takes the COMPUTED RULE OBJECT and refuses any write whose `summary` is not exactly
   * that rule's `text` — `{ok:false, reason:'text_not_generated'}`. That is the checkable half of
   * "generated, never authored": the one caller is the fold, and a hand-written sentence cannot pass.
   *
   * UPSERTS by key through the same door every other write uses (an existing row is CORRECTED in place,
   * so a re-run never duplicates), refuses an owner-STATED row on the key untouched
   * (`stated_rule_immutable`), and — the owner's `remove` IS the veto — leaves a
   * RETRACTED key suppressed: the row is never re-created and the caller is told `{ok:false,
   * reason:'vetoed'}`.
   *
   * @param {{key?:string, role?:string, job?:string, conditionKey?:string, state?:string, prefer?:string,
   *          incumbent?:object|null, summary?:string, counts?:object|null, evidence?:string[],
   *          rule?:object|null}} args
   * @returns {Promise<{ok:boolean, reason?:string, id?:string}>}
   */
  async function writeMeasured({
    key = null, role = null, job = null, conditionKey = null, state = null, prefer = null,
    incumbent = null, summary = null, counts = null, evidence = [], rule = null,
  } = {}) {
    const measuredKey = _text(key);
    const roleToken = routingRoleToken(role);
    const jobName = _text(job);
    const condition = _text(conditionKey);
    const say = _text(summary);
    if (!measuredKey || !roleToken || !jobName || !condition || !say) return { ok: false, reason: 'measured_incomplete' };
    if (measuredKey !== routingMeasuredKey({ role, job: jobName, conditionKey: condition })) return { ok: false, reason: 'key_mismatch' };
    const generated = rule && typeof rule === 'object' && typeof rule.text === 'string' ? rule.text : null;
    if (!generated || say !== generated) return { ok: false, reason: 'text_not_generated' };
    const existing = listRoutingNotes({ statuses: ROUTING_STATUSES }).notes.find((view) => view.key === measuredKey) || null;
    if (existing && existing.origin === 'stated') return { ok: false, reason: 'stated_rule_immutable' };
    // A rule the owner removed stays removed — a retracted row on this key is
    // suppressed at the door (`agent-memory.js` refuses its resurrection), so nothing is written and the
    // caller is told the rule is vetoed. The fold reads that as the rule's state, never as a failure.
    if (existing && existing.status === 'retracted') return { ok: false, reason: 'vetoed' };
    const incumbentOf = incumbent && typeof incumbent === 'object' && !Array.isArray(incumbent) ? incumbent : null;
    const note = {
      key: measuredKey,
      type: ROUTING_TYPE,
      origin: 'measured',
      role: roleToken,
      model: null,
      job: jobName,
      condition_key: condition,
      incumbent: incumbentOf
        ? { model: _text(incumbentOf.model), route: _text(incumbentOf.route) || '' }
        : null,
      verdict: _text(state),
      prefer: _text(prefer),
      scope: { ...ROUTING_SCOPE_GLOBAL },
      summary: say,
      body: say,
      counts,
      evidence: Array.isArray(evidence) ? evidence : [],
    };
    if (existing) {
      return _requireCommit()({
        action: 'correct',
        id: existing.id,
        expected_revision: existing.revision,
        note,
        evidence: [],
        context: jobContext(),
      });
    }
    return _reused(await _requireCommit()({ action: 'remember', note, evidence: [], context: jobContext() }));
  }

  /**
   * `{action:'list'}` — the stored rules, newest first. `statuses` defaults to `['active','disputed']`
   * (the rows the store is keeping); a `retracted` row is opt-in.
   */
  function listRoutingNotes({ statuses = null } = {}) {
    const wanted = Array.isArray(statuses) && statuses.length ? new Set(statuses) : new Set(['active', 'disputed']);
    const rows = ruleRowsOfType(_brain().getDb(), ROUTING_TYPE, LIST_LIMIT);
    const notes = [];
    for (const row of rows) {
      if (!wanted.has(row.status)) continue;
      const view = routingView(row);
      if (view) notes.push(view);
    }
    return { ok: true, notes };
  }

  /** `{action:'remove'}` — forget one rule (`retracted` + the store's suppression record). */
  async function forgetRoutingNote(id, { reason = 'routing rule removed by the owner' } = {}) {
    const view = _view(id);
    if (!view) return { ok: false, reason: 'not_found' };
    return _requireCommit()({
      action: 'forget',
      id: view.id,
      expected_revision: view.revision,
      reason,
      context: jobContext(),
    });
  }

  /** `merge` — mark every id in `ids` superseded by `successorId` (one transaction). */
  function supersedeInto(ids, successorId) {
    return require('../brain/agent-memory-writing').ownerSupersedeInto(_brain(), { ids, successor_id: successorId });
  }

  /** `dispute`/`re-activate` — show/hide a learned rule (`active` <-> `disputed`). */
  function setShown(id, shown) {
    return require('../brain/agent-memory-writing').ownerSetShown(_brain(), { id, shown });
  }

  return {
    writeStated,
    writeCapability,
    writeSummarized,
    updateSummarized,
    writeCell,
    writeMeasured,
    listRoutingNotes,
    forgetRoutingNote,
    supersedeInto,
    setShown,
    jobContext,
    now: _now,
  };
}

module.exports = {
  createRoutingNotes,
  LIST_LIMIT,
  ROUTING_STATUSES,
  ROUTING_NEEDS,
  ROUTING_LANE_CLASSES,
  routingRulesEnabled,
};
