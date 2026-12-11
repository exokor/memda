'use strict';

// The LEARNED routing rules — one home-placed daily job that reads every box's lane
// outcome ledger through the closed read-only op `lane_outcomes.list`, counts what each (role, model,
// job) actually did, and evolves `routing` agent-memory rules behind a Wilson gate.
//
// WHAT IT IS NOT. The job authors nothing. A rule's identity, verdict, counts and text are FUNCTIONS
// OF THE LEDGER FIELDS (anti-goals: no model writes, names or rewords a rule, and there is no
// keyword/cue list anywhere here). The only vocabulary this module knows is the closed set
// `brain/agent-memory-writing.js` already owns — it spells no role, need, verdict or failure code of
// its own beyond the ones already declared.
//
// WHERE THE RULES COME FROM. The ledger is CTM's `program_lane_outcomes`, read through the
// population fan-out: `getClient().readMembers('lane_outcomes.list', {limit})` posts one
// `scope:'members'` read to the local CTM, which asks every other pool member for ITS ledger and adds
// its own, and the job concatenates `members[].result.rows`. `deps.readLedger` is the ONE seam a test
// replaces, so the whole job runs with no network, no database and no clock.
//
// IDEMPOTENCE. A rule is only written when the ledger makes it NEW, and an existing rule is only
// re-written or transitioned when the counts, text or verdict actually moved. A second run over the
// same ledger therefore reports `{added:0, updated:0, disputed:0, reactivated:0, merged:0, questions:0}`
// — including the owner question, whose fingerprint is checkpointed before it is asked.

const fs = require('node:fs');
const path = require('node:path');

const { DAY_MS } = require('../lib/source-freshness');
const { WILSON_Z, wilsonLower } = require('./writing-profile');
const {
  ROUTING_ROLES, ROUTING_NEEDS, ROUTING_RULES_JOB: ROUTING_JOB_WRITER,
  routingJobKey, routingKey, routingCapabilityKey, routingCellKey, routingMeasuredKey,
  ruleRowsOfType, routingView,
} = require('../brain/agent-memory-writing');
// The MEASURED fold's one decision function — the same pure `computeRule`/`screenItems` the
// CTM `rules` CLI will call, so the rule the job stores and the rule a human reads off the CLI
// can never drift (its text is generated, never authored).
const { computeRule, screenItems } = require('@memda/shared/routing-rule-compute');
const { createRoutingNotes, ROUTING_STATUSES } = require('./routing-rules-store');
// The measured fold's MOVE — "into or out of active/demoted" — and its
// kv notice. A leaf module: it reads the computed rule, never the store or the wire.
const { MEASURED_MOVE_KIND, measuredMoveOf, measuredMoveNotice, pNonInferiorOf, costRatioOf } = require('./routing-measured-moves');
// The live DEMOTION reading of a folded measured rule. A leaf module —
// it reads only values that arrive (the computed rule, the live units, the state the store held), and the
// store read, the live-unit read and the write stay here in the job.
const {
  workerTaskClassOf, demotionReading, demotionStateOf, incumbentMeanCostOf, sameEvidence,
} = require('./routing-measured-demotion');
const { boolFlag } = require('../lib/env-flags');
// The ONE home of the
// lead-policy COST MATH and the CELL VERDICT — the same module CTM's `bin/lead-policy.js roi` reads, so
// the fold's decision and the number a human reads off the CLI can never drift.
const { cellVerdict, clopperPearson, policyRow, roiOf, BREAKEVEN_PLACEHOLDER } = require('@memda/shared/lead-policy-roi');
// The production write seam + brain binding, copied from the writing-rules home job (memory/writing-rules.js
// :43-44). They are only reached through the `deps`-defaulted facade in `refreshRoutingRules`, so a test
// that injects `deps.store`/`deps.kvStore` never loads brain — but the REGISTERED job, which is wired with
// `deps = { scanAcceptedFinals }` (agent.js:1357), gets a real store and a real checkpoint kv.
const brain = require('../brain');
const { brainWrite } = require('../loops/brain-write');

// The job's scheduler name and its one numeric gate.
const ROUTING_RULES_JOB = 'routing-rules';
// The confidence a rate must EXCEED (its Wilson lower bound, z = 1.96) before it is learned.
const RULE_BOUND = 0.5;
// The ledger page the job asks for. It mirrors the CTM op's own ceiling — that side enforces it
// (packages/ctm/lib/population-readthrough.js, `LEDGER_LIMIT_MAX`), this is only the request.
const LEDGER_LIMIT_MAX = 5000;
// The routing-EVIDENCE read — the three tables (studies, item labels, measurements),
// served by CTM from ITS core db through the same closed, fan-out-only read as the ledger. This side
// only NAMES the op and folds what comes back.
const MEASUREMENTS_OP = 'routing_measurements.list';
// The one file an owner edits to override the fold's statistical constants, per role
// (`{"roles":{"reviewer":{"margin":0.10,"nMinPerClass":10}}}`). A missing or partial file falls back
// to `computeRule`'s own DEFAULTS; an invalid file is reported and ignored, never thrown.
const ROUTING_CONFIG_FILE = 'routing-evidence.config.json';
// The study ids a measured rule cites as its evidence (`writeMeasured` documents ≤ 50).
const MEASURED_EVIDENCE_MAX = 50;
// The live-unit read's page. A demotion looks at the last five units, but not every row
// carries a cost (the ROI check needs five COSTED ones), so the read asks for a bounded window wider than
// the window rather than exactly five — never an unbounded query.
const LIVE_UNITS_LIMIT = 50;
// The two labels that DECIDE a lane. `unmeasured` never counts.
const LABEL_DELIVERED = 'delivered';
const LABEL_NOT_DELIVERED = 'not_delivered';
// A drop the model did not cause. `superseded` and every other non-model cause already lands
// as `unmeasured` in `labelFor`, so this is the one attribution this module has to make itself.
const NON_MODEL_DROP_CAUSES = Object.freeze(['owner_cancelled']);
// A capability failure code names the tool after this prefix (FAILURE_CODES: `tool_unsupported
// :<tool>`). One observation is proof.
const TOOL_UNSUPPORTED_PREFIX = 'tool_unsupported:';
// The kv keys the job checkpoints: its last run, and the fingerprints it has already asked about
// (so a second run never opens a second question for the same contradiction).
const LAST_RUN_KEY = 'routing-rules:last_run';
const QUESTIONED_PREFIX = 'routing-rules:questioned:';
const START_DELAY_MS = 30 * 60 * 1000;

/** True when `value` is a non-empty, trimmed string. */
function _text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** Parse a JSON column written by the ledger, always into an array (never a throw). */
function _jsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return []; // expected: a malformed column is "no facts", never a failed run
  }
}

/** Parse the ledger's `model_history` column (`[{model, route, source, at}]`) into an array of objects. */
function _history(value) {
  return _jsonArray(value).filter((entry) => entry && typeof entry === 'object' && _text(entry.model));
}

/** One ledger row -> the job's own decision record, or null when the row cannot decide anything. */
function _rowFacts(row) {
  const model = _text(row.model);
  const laneClass = _text(row.lane_class);
  if (!model || !laneClass) return null;
  const observed = _jsonArray(row.needs_observed).map((need) => _text(need)).filter((need) => need && ROUTING_NEEDS.includes(need));
  const shape = _text(row.work_shape);
  return {
    role: ROUTING_ROLES.includes(row.role) ? row.role : ROUTING_ROLES[0],
    model,
    route: _text(row.route),
    laneClass,
    shape,
    need: observed.length ? observed[0] : null,
    label: _text(row.label),
    dropCause: _text(row.drop_cause),
    failureCodes: _jsonArray(row.failure_codes).map((code) => _text(code)).filter(Boolean),
    history: _history(row.model_history),
    ticketId: _text(row.ticket_id),
    machineId: _text(row.machine_id),
  };
}

/**
 * What ONE row attributes, as `[{model, ok}]`. A delivered lane is one success for the
 * model it ended on — unless `model_history` shows an ESCALATION, in which case the pair is attributed
 * as one failure for the first model and one success for the last ("Escalation pair … = one A
 * failure + one B success"). A not_delivered lane is one failure for the model it ended on, unless the
 * EM's own drop_cause says the model was not at fault. `unmeasured` attributes nothing.
 */
function _attributions(facts) {
  if (facts.label === LABEL_DELIVERED) {
    if (facts.history.length >= 2) {
      const first = _text(facts.history[0].model);
      const last = _text(facts.history[facts.history.length - 1].model);
      if (first && last) return [{ model: first, ok: false }, { model: last, ok: true }];
    }
    return [{ model: facts.model, ok: true }];
  }
  if (facts.label === LABEL_NOT_DELIVERED && !NON_MODEL_DROP_CAUSES.includes(facts.dropCause || '')) {
    return [{ model: facts.model, ok: false }];
  }
  return [];
}

/** The jobKey one row is learned under — `class=<lane_class>`, plus `+shape=` and `+need=`. */
function _jobKeyOf(facts) {
  return routingJobKey({ laneClass: facts.laneClass, shape: facts.shape, need: facts.need });
}

/** The group id: one (role, model, jobKey) bucket, the identity a rule's key is built from. */
function _groupId({ role, model, jobKey }) {
  return `${role}\u0000${model}\u0000${jobKey}`;
}

/**
 * Fold the ledger rows into one bucket per (role, model, jobKey). Pure — order-independent, so
 * a shuffled or duplicated ledger produces exactly the same buckets (random order, duplicates).
 */
function aggregateLedger(rows) {
  const groups = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const facts = _rowFacts(row);
    if (!facts) continue;
    const jobKey = _jobKeyOf(facts);
    for (const attribution of _attributions(facts)) {
      const id = _groupId({ role: facts.role, model: attribution.model, jobKey });
      let group = groups.get(id);
      if (!group) {
        group = { id, role: facts.role, model: attribution.model, jobKey, laneClass: facts.laneClass, shape: facts.shape, need: facts.need, delivered: 0, failed: 0, tickets: [] };
        groups.set(id, group);
      }
      if (attribution.ok) group.delivered += 1;
      else group.failed += 1;
      if (facts.ticketId && group.tickets.length < 50) group.tickets.push(facts.ticketId);
    }
  }
  return groups;
}

/** One capability fact per distinct (route, tool) observed in a `tool_unsupported:<tool>` code. */
function capabilityFacts(rows) {
  const out = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const facts = _rowFacts(row);
    if (!facts || !facts.route) continue;
    for (const code of facts.failureCodes) {
      if (!code.startsWith(TOOL_UNSUPPORTED_PREFIX)) continue;
      const tool = _text(code.slice(TOOL_UNSUPPORTED_PREFIX.length));
      if (!tool) continue;
      const key = routingCapabilityKey({ route: facts.route, tool });
      if (out.has(key)) continue;
      out.set(key, { key, route: facts.route, tool, ticketId: facts.ticketId, model: facts.model });
    }
  }
  return out;
}

/** The verdict the counts support — or null when neither bound clears `RULE_BOUND`. */
function verdictFor({ delivered, failed }) {
  const decided = delivered + failed;
  if (decided <= 0) return null;
  if (wilsonLower(failed, decided, WILSON_Z) > RULE_BOUND) return 'unfit';
  if (wilsonLower(delivered, decided, WILSON_Z) > RULE_BOUND) return 'fit';
  return null;
}

/** The human label of a jobKey, for the GENERATED rule text (never authored, always derived). */
function jobLabel(jobKey) {
  if (!jobKey) return 'every lane';
  return jobKey.split('+').map((part) => part.replace('class=', 'class ').replace('shape=', 'shape ').replace('need=', 'need ')).join(', ');
}

const round3 = (value) => Math.round(value * 1000) / 1000;

/** Rule text is generated from the fields — counts, model, job, bound. No model writes or rewords it. */
function ruleText({ model, jobKey, verdict, delivered, failed }) {
  const decided = delivered + failed;
  if (verdict === 'unfit') {
    return `Do not route ${jobLabel(jobKey)} lanes to ${model}: ${failed} of ${decided} decided lanes failed `
      + `(failure lower bound ${round3(wilsonLower(failed, decided, WILSON_Z))} > ${RULE_BOUND}).`;
  }
  return `Prefer ${model} for ${jobLabel(jobKey)} lanes: ${delivered} of ${decided} decided lanes delivered `
    + `(delivery lower bound ${round3(wilsonLower(delivered, decided, WILSON_Z))} > ${RULE_BOUND}).`;
}

/** The capability rule's text, generated from the one observed fact. */
function capabilityText({ route, tool }) {
  return `Route ${route} lacks the tool ${tool}: an unsupported-tool failure was observed on a lane served by this route.`;
}

/** A stored rule as the job needs it: the view plus its `jobKey` string. */
function _viewJobKey(view) {
  const job = view && view.job ? view.job : {};
  return routingJobKey({ laneClass: _text(job.class), shape: _text(job.shape), need: _text(job.need) });
}

/** The learned rows (origin 'summarized'), newest first, as the job reads them. */
function learnedRules(store) {
  const listed = store.listRoutingNotes ? store.listRoutingNotes({ statuses: ['active', 'disputed', 'retracted'] }) : { notes: [] };
  const notes = Array.isArray(listed && listed.notes) ? listed.notes : [];
  return notes.filter((note) => note && note.origin === 'summarized');
}

/** The stored rows (any origin) that the job may read — capability + stated included. */
function allRules(store) {
  const listed = store.listRoutingNotes ? store.listRoutingNotes({ statuses: ['active', 'disputed', 'retracted'] }) : { notes: [] };
  return Array.isArray(listed && listed.notes) ? listed.notes : [];
}

/* ----------------------------------------------------------------------------------------------
 * The ledger source. `deps.readLedger` replaces it wholesale in a test.
 * -------------------------------------------------------------------------------------------- */

/** Flatten a fan-out answer's members into one row array (a refused leg contributes nothing). */
function flattenLedgerRows(members) {
  const rows = [];
  for (const member of Array.isArray(members) ? members : []) {
    if (!member || member.ok !== true) continue;
    const result = member.result;
    const memberRows = result && Array.isArray(result.rows) ? result.rows : [];
    for (const row of memberRows) {
      if (row && typeof row === 'object') rows.push({ ...row, machine_id: row.machine_id || member.instanceId || null });
    }
  }
  return rows;
}

/** The production ledger read: one `scope:'members'` fan-out of the closed ledger op. */
async function defaultReadLedger({ since = null, limit = LEDGER_LIMIT_MAX } = {}) {
  const payload = { limit };
  if (since) payload.since = since;
  const { getClient } = require('../lib/population-readthrough');
  const outcome = await getClient().readMembers('lane_outcomes.list', payload);
  if (!outcome || outcome.ok !== true) {
    return { ok: false, code: (outcome && (outcome.code || outcome.reason)) || 'population_read_unavailable', rows: [], machines: [] };
  }
  return {
    ok: true,
    rows: flattenLedgerRows(outcome.members),
    machines: (Array.isArray(outcome.members) ? outcome.members : []).map((member) => ({ instanceId: member.instanceId, ok: member.ok === true })),
  };
}

/** The production owner-question opener — the same CTM context client the MCP tool uses. */
function defaultOpenOwnerQuestion({ question, howToAnswer = null, callerSessionId = null } = {}) {
  const client = require('./ctm-context-client');
  return client.ownerQuestionOpen({
    callerSessionId: callerSessionId || ROUTING_RULES_JOB,
    question,
    ...(howToAnswer ? { howToAnswer } : {}),
  });
}

/** The kv store the job checkpoints through (brain-backed, exactly as writing-rules' own is). */
function defaultKvStore() {
  const brain = require('../brain');
  const { brainWrite } = require('../loops/brain-write');
  return { getKv: (key) => brain.getKv(key), setKv: (key, value) => brainWrite('setKv', key, value) };
}

/* ----------------------------------------------------------------------------------------------
 * The lifecycle. Each op is driven off the STORE FACADE (memory/routing-rules-store.js), which
 * wraps brain/agent-memory-writing.js — this job never writes a knowledge row another way.
 * -------------------------------------------------------------------------------------------- */

/** The declared slot object of a stored rule, as `writeSummarized`/`updateSummarized` take it. */
function _slots(jobKey) {
  const slots = { laneClass: null, shape: null, need: null };
  for (const part of jobKey ? jobKey.split('+') : []) {
    if (part.startsWith('class=')) slots.laneClass = part.slice(6);
    else if (part.startsWith('shape=')) slots.shape = part.slice(6);
    else if (part.startsWith('need=')) slots.need = part.slice(5);
  }
  return slots;
}

/** The counts block carried on the note (payload `counts`). */
function countsOf(group) {
  const decided = group.delivered + group.failed;
  const bound = group.failed >= group.delivered
    ? wilsonLower(group.failed, decided, WILSON_Z)
    : wilsonLower(group.delivered, decided, WILSON_Z);
  return { decided, delivered: group.delivered, failed: group.failed, lower_bound: round3(bound) };
}

/** True when a stored rule already carries exactly this verdict and these counts. */
function sameCounts(view, counts) {
  const held = view && view.counts ? view.counts : null;
  if (!held) return false;
  return held.decided === counts.decided && held.delivered === counts.delivered && held.failed === counts.failed;
}

/**
 * One (role, model, jobKey) bucket through the lifecycle. Returns the counters this bucket moved.
 * `existing` is every stored LEARNED rule for the same (role, model, jobKey string), in any status.
 */
async function applyGroup(store, group, existing, counters) {
  const verdict = verdictFor(group);
  const counts = countsOf(group);
  const slots = _slots(group.jobKey);
  const active = existing.filter((view) => view.status === 'active');

  if (verdict === null) {
    // `dispute`: the bound no longer clears RULE_BOUND. The row STAYS — status 'disputed', so it
    // is still listed (listRoutingNotes keeps active + disputed) — and its counts/text are left as the
    // last passing evidence rather than rewritten to a rate that no longer governs.
    for (const view of active) {
      const result = await store.setShown(view.id, false);
      if (result && result.ok === false) continue; // REPORT: a refused transition leaves the row as it was
      counters.disputed += 1;
    }
    return;
  }

  const key = routingKey({ role: group.role, model: group.model, jobKey: group.jobKey, verdict });
  const matching = existing.find((view) => view.key === key);
  const text = ruleText({ model: group.model, jobKey: group.jobKey, verdict, delivered: group.delivered, failed: group.failed });

  if (matching) {
    if (matching.status !== 'active') {
      // `reactivate`.
      const shown = await store.setShown(matching.id, true);
      if (shown && shown.ok === false) return;
      counters.reactivated += 1;
    }
    if (!sameCounts(matching, counts) || _text(matching.text) !== text) {
      // `update` — counts + generated text refreshed (revision bump is the store's own rule).
      const updated = await store.updateSummarized({ id: matching.id, expected_revision: matching.revision, text, counts, evidence: group.tickets });
      if (updated && updated.ok === false) return;
      counters.updated += 1;
    }
    return;
  }

  // `add` — or `split`, when a row for the OPPOSITE verdict already governs this same job.
  const written = await store.writeSummarized({
    role: group.role, model: group.model, ...slots, verdict, text, counts, evidence: group.tickets, key,
  });
  if (!written || written.ok === false) return; // REPORT: a refused write is not counted as added
  counters.added += 1;
  const opposite = existing.filter((view) => view.origin === 'summarized' && view.status === 'active' && view.key !== key);
  if (opposite.length && written.id) {
    // The split's other half is superseded INTO the new row — the store owns the transition, and a
    // stated rule is never absorbed (brain/agent-memory-writing.js `_supersedeInto` refuses it).
    const merged = await store.supersedeInto(opposite.map((view) => view.id), written.id);
    if (merged && merged.ok !== false) counters.merged += opposite.length;
  }
}

/**
 * `merge`: a NARROWER key whose verdict matches a passing BROADER key is superseded into the
 * broader one. "Broader" is a jobKey that is one of the narrower key's `+`-joined parts (`class=design`
 * governs `class=design+need=web_research`). Only ACTIVE learned rows are merged, and a bucket the
 * rule holds back is neither merged nor merged-into.
 *
 * `split` is the reverse direction and needs no op of its own: when the broader key is disputed
 * (or absent) but the narrower one passes, `applyGroup`'s own `add` writes the narrower rule, and no
 * broader row exists to absorb it.
 */
async function mergeNarrower(store, groups, counters, excluded) {
  const active = learnedRules(store).filter((view) => view.status === 'active');
  const byId = new Map();
  for (const group of groups.values()) {
    if (verdictFor(group) === null || (excluded && excluded.has(group.id))) continue;
    const key = routingKey({ role: group.role, model: group.model, jobKey: group.jobKey, verdict: verdictFor(group) });
    for (const view of active) if (view.key === key) byId.set(view.id, { view, group });
  }
  const candidates = [...byId.values()];
  for (const narrower of candidates) {
    const parts = narrower.group.jobKey ? narrower.group.jobKey.split('+') : [];
    if (parts.length < 2) continue;
    for (const broader of candidates) {
      if (broader === narrower || broader.view.id === narrower.view.id) continue;
      if (broader.group.role !== narrower.group.role || broader.group.model !== narrower.group.model) continue;
      if (verdictFor(broader.group) !== verdictFor(narrower.group)) continue;
      const broaderParts = broader.group.jobKey ? broader.group.jobKey.split('+') : [];
      const isPrefix = broaderParts.length < parts.length && broaderParts.every((part, index) => parts[index] === part);
      if (!isPrefix) continue;
      const merged = await store.supersedeInto([narrower.view.id], broader.view.id);
      if (merged && merged.ok !== false) {
        counters.merged += 1;
        break;
      }
    }
  }
}

/** One active capability rule per observed `tool_unsupported:<tool>` on a route. */
async function applyCapabilities(store, capabilities, counters) {
  if (!capabilities.size) return;
  const held = new Set(allRules(store).map((view) => view.key));
  for (const fact of capabilities.values()) {
    if (held.has(fact.key)) continue;
    const written = await store.writeCapability({
      route: fact.route, tool: fact.tool, text: capabilityText(fact), evidence: fact.ticketId ? [fact.ticketId] : [],
    });
    if (written && written.ok !== false) {
      counters.added += 1;
      held.add(fact.key);
    }
  }
}

/* ----------------------------------------------------------------------------------------------
 * The CELL fold — calibrate a (pair, cell) LEAD rule from the outcome
 * ledger. A cell is `<work_type>/<nature>/<risk>`; its rule key is
 * `routing/cell/<pair_key>/<cell>` (brain/agent-memory-writing.js#routingCellKey), and the parent
 * rule for the whole nature/risk is `routing/cell/<pair_key>/<wildcard>/<nature>/<risk>`.
 *
 * PURE and order-independent (like `aggregateLedger`): the ledger is folded into one record per key,
 * the promotion bar is the EXACT Clopper–Pearson upper bound against the break-even `b`, and a state
 * only moves when the data clears a bar. Nothing here names a model or a vendor: the
 * rule speaks in the two LEAD ROLES the vocabulary already owns.
 * -------------------------------------------------------------------------------------------- */

// The LEAD this fold calibrates — the FIRST lead a cell would take. The transfer triggers,
// the recipe/protected cell shape and every numeric bar now live in `packages/shared/lead-policy-roi.js`, which
// this fold and CTM's `roi` CLI share; only the two ROLE tokens are spelled here.
const CELL_ECONOMY = 'economy';
const CELL_STRONG = 'strong';
// The placeholder from before the shared module existed, re-exported from it so it cannot drift.
const BREAKEVEN_DEFAULT = BREAKEVEN_PLACEHOLDER;
// The ONE kv checkpoint the moves land under when no program id is on the rows.
const CELL_MOVES_KEY = 'routing-rules:cell-moves';
const CELL_MOVES_MAX = 200;
const CELL_KEY_PREFIX = 'routing/cell/';

// --- the exact Clopper–Pearson bounds, the bad predicate, the population and the verdict
//     itself now live in the SHARED module `packages/shared/lead-policy-roi.js`, so the fold and CTM's
//     `bin/lead-policy.js roi` CLI compute one answer. `clopperPearson` is re-exported below
//     so a reader still finds it on this module. ---------------------------------

/** A rule view's cell state, or `probation` for a rule with none (the pre-data state). */
function _cellStateOf(view) {
  const state = _text(view && view.verdict);
  return state || 'probation';
}

/** The `{pairKey, cell}` a cell rule key encodes, or null for a key this fold does not own. */
function _cellPartsOf(key) {
  if (typeof key !== 'string' || !key.startsWith(CELL_KEY_PREFIX)) return null;
  const rest = key.slice(CELL_KEY_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  return { pairKey: rest.slice(0, slash), cell: rest.slice(slash + 1) };
}

/**
 * Fold ledger rows into one record per (pair_key, cell) and per (pair_key, parent
 * `<wildcard>/nature/risk`). PURE — given the same rows and the same existing rules it returns the same result.
 *
 * @param {object[]} rows the outcome ledger
 * @param {{now?:any, existing?:object[], breakeven?:number|null}} [options] `existing` is the stored
 *   `routing/cell/` rules (any origin) so a state transition has a `from`, and a `stated` key is never
 *   proposed; `breakeven` overrides the pair's own b (a test seam).
 * @returns {{moves:{key:string,pairKey:string,cell:string,from:string,to:string,counts:object}[],
 *   rules:{key:string,state:string,lead:string,counts:object}[]}}
 */
function foldCells(rows, { existing = [], breakeven = null } = {}) {
  const stated = new Set();
  const existingByKey = new Map();
  for (const view of Array.isArray(existing) ? existing : []) {
    if (!view || typeof view.key !== 'string' || !view.key.startsWith(CELL_KEY_PREFIX)) continue;
    if (view.origin === 'stated') { stated.add(view.key); continue; }
    if (!existingByKey.has(view.key)) existingByKey.set(view.key, view);
  }
  const override = breakeven === null || breakeven === undefined ? null : breakeven;

  // Group the RAW ledger rows by (pair_key, cell) and (pair_key, `*/nature/risk`). A group EXISTS only
  // where an economy-led lane has run (only economy-led lanes calibrate), but its row list carries
  // EVERY settled recipe lane of that key — the strong-led rows are the ROI baseline, which
  // `_cellRow` (economy-only) would have dropped.
  const groups = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const facts = policyRow(row);
    if (!facts) continue;
    // The cell itself, and its parent `<work_type>/<nature>/<risk>` rule (`*` for the work_type).
    for (const cell of new Set([facts.cell, `*/${facts.nature}/${facts.risk}`])) {
      const key = routingCellKey({ pairKey: facts.pairKey, cell });
      if (key === null) continue;
      let group = groups.get(key);
      if (!group) {
        group = { key, pairKey: facts.pairKey, cell, rows: [], hasEconomy: false };
        groups.set(key, group);
      }
      group.rows.push(row);
      if (facts.leadRole === CELL_ECONOMY) group.hasEconomy = true;
    }
  }

  const moves = [];
  const rules = [];
  for (const group of groups.values()) {
    if (stated.has(group.key)) continue; // An owner-stated rule is never overwritten
    if (!group.hasEconomy) continue; // A cell no economy lane has run produces no rule
    const existingRule = existingByKey.get(group.key);
    const from = existingRule ? _cellStateOf(existingRule) : 'probation';
    // The SHARED verdict — the same call CTM's `roi` CLI makes.
    const verdict = cellVerdict(group.rows, { state: from, breakeven: override });
    const { counts } = verdict;
    const state = verdict.state;
    const lead = state === 'demoted' ? CELL_STRONG : CELL_ECONOMY;
    rules.push({ key: group.key, state, lead, counts });
    if (state !== from) {
      moves.push({
        key: group.key, pairKey: group.pairKey, cell: group.cell, from, to: state, counts,
        // The ROI numbers ride the move payload into the EM message.
        econ_mean: verdict.roi.econ_mean,
        strong_baseline: verdict.roi.strong_baseline,
        baseline_source: verdict.roi.baseline_source,
        savings_per_lane: verdict.roi.savings_per_lane,
        b: counts.breakeven,
        b_source: verdict.roi.b_source,
        reasons: verdict.reasons,
      });
    }
  }
  return { moves, rules };
}

const round4 = (value) => Math.round(value * 10000) / 10000;

/** The generated text of a cell rule — counts + bounds, never authored. */
function cellRuleText({ key, state, lead, counts }) {
  const parts = _cellPartsOf(key) || { pairKey: '', cell: '' };
  return `Cell ${parts.cell} (pair ${parts.pairKey}) takes the ${lead} lead (${state}): `
    + `n=${counts.n}, bad=${counts.bad}, escapes=${counts.escapes}, `
    + `CP 95% [${round4(counts.lower95)}, ${round4(counts.upper95)}], break-even ${round4(counts.breakeven)}.`;
}

/**
 * The structured move payload (`{cell, pair_key, n, bad, bound, b, from, to}`) + one line of text.
 * The ROI numbers the fold computed (economy mean, strong baseline and its source,
 * savings per lane, b with its source, and the verdict's reasons) ride the SAME object, so the kv record
 * and the EM message carry one reading.
 */
function cellMoveNotice(move) {
  const bound = move.to === 'demoted' ? move.counts.lower95 : move.counts.upper95;
  return {
    cell: move.cell,
    pair_key: move.pairKey,
    n: move.counts.n,
    bad: move.counts.bad,
    bound,
    b: move.counts.breakeven,
    from: move.from,
    to: move.to,
    econ_mean: move.econ_mean,
    strong_baseline: move.strong_baseline,
    baseline_source: move.baseline_source,
    savings_per_lane: move.savings_per_lane,
    b_source: move.b_source,
    reasons: move.reasons,
    text: `${move.from} → ${move.to}: cell ${move.cell} (pair ${move.pairKey}) — n=${move.counts.n}, `
      + `bad=${move.counts.bad}, bound=${round4(bound)}, b=${round4(move.counts.breakeven)}.`,
  };
}

/**
 * The production EM notifier — the fold's move notice through
 * Memda's OWN CTM client (`postLeadPolicyCellMoves`, memory/ctm-context-client). The client is
 * resolved LAZILY (never at load: this module is a pure fold and must not pull the HTTP client in until
 * a fold actually runs) and is INJECTABLE, so a test drives the fold with no network at all. The route
 * answers `{ok:true, …}` on success; any other body — a refusal the client RELAYS rather than throws —
 * is raised, so `recordCellMoves` counts it and reports it once (a refusal never silently passes).
 */
function defaultCellMoveNotifier({ client } = {}) {
  return async function notifyEmCellMoves(moves) {
    const ctm = client || require('./ctm-context-client');
    if (!ctm || typeof ctm.postLeadPolicyCellMoves !== 'function') return;
    const result = await ctm.postLeadPolicyCellMoves(moves);
    if (!result || result.ok !== true) {
      const code = (result && (result.error || result.code)) || 'cell_moves_not_accepted';
      throw Object.assign(new Error(String(code)), { code: String(code) }); // RETHROW: counted once
    }
  };
}

/**
 * Record the fold's moves. They ALWAYS land in the kv
 * checkpoint `routing-rules:cell-moves` (append, last 200 kept). The EM notice is ONE BATCHED call per
 * fold (`deps.notifyEm(moves)`, the fold's RAW moves, when one is supplied) — the CTM route fans the
 * batch out to every affected program, so a fold of N moves is one request, not N. A failed batch is
 * counted ONCE and never fails the fold.
 *
 * A MEASURED move (`kind:'measured'`) rides this SAME call — the cell fold's
 * moves and the measured fold's moves are one batch, never a second request — and its kv notice is the
 * measured reading (`measuredMoveNotice`). A move with no `kind` is a cell move and is recorded exactly
 * as it was before (cell notices stay byte-identical).
 */
async function recordCellMoves({ moves, kvStore, notifyEm, counters, log }) {
  const batch = Array.isArray(moves) ? moves : [];
  if (!batch.length) return;
  const notices = batch.map((move) => (move && move.kind === MEASURED_MOVE_KIND ? measuredMoveNotice(move) : cellMoveNotice(move)));
  if (kvStore && typeof kvStore.getKv === 'function' && typeof kvStore.setKv === 'function') {
    try {
      const prior = kvStore.getKv(CELL_MOVES_KEY);
      const history = Array.isArray(prior) ? prior : [];
      kvStore.setKv(CELL_MOVES_KEY, history.concat(notices).slice(-CELL_MOVES_MAX));
    } catch (err) {
      if (log && typeof log.warn === 'function') log.warn('[routing-rules] cell-move record failed:', err && err.message);
    }
  }
  if (typeof notifyEm !== 'function') return;
  try {
    // ONE batched call per fold: every move of this fold rides a single request, never one per move.
    await notifyEm(batch);
  } catch {
    counters.cellNoticeFailures += 1; // REPORT: a failed batch is counted once, never thrown out of the fold
    if (log && typeof log.warn === 'function') log.warn('[routing-rules] cell-move notice could not be sent');
  }
}

/**
 * Run the cell fold after the group fold and write each rule through the STORE FACADE
 * (`store.writeCell`, memory/routing-rules-store.js) — the same door every other rule is written
 * through. An existing key is UPDATED in place (never duplicated); a stated row on the key is refused
 * and skipped. The moves are counted in `counters.cellMoves`.
 *
 * `record:false` writes the rules and RETURNS the moves WITHOUT noticing them, so
 * the caller can hand the cell fold's moves and the measured fold's moves to ONE `recordCellMoves` call
 * (one EM request per fold, never two). The default (`true`) keeps this function's own contract for a
 * caller that runs it alone.
 */
async function applyCellFold({ store, rows, kvStore, notifyEm, counters, breakeven = null, log, record = true }) {
  const existingCells = allRules(store)
    .filter((view) => view && typeof view.key === 'string' && view.key.startsWith(CELL_KEY_PREFIX));
  const folded = foldCells(rows, { existing: existingCells, breakeven });
  const existingByKey = new Map();
  for (const view of existingCells) if (!existingByKey.has(view.key)) existingByKey.set(view.key, view);

  if (store && typeof store.writeCell === 'function') {
    for (const rule of folded.rules) {
      const existing = existingByKey.get(rule.key);
      // An owner-stated rule on this key is never overwritten.
      if (existing && existing.origin === 'stated') continue;
      const parts = _cellPartsOf(rule.key);
      if (!parts) continue;
      // eslint-disable-next-line no-await-in-loop -- serial by design: the store is a single writer
      const written = await store.writeCell({
        key: rule.key, cell: parts.cell, state: rule.state, lead: rule.lead, counts: rule.counts, text: cellRuleText(rule),
      });
      if (written && written.ok === false && log && typeof log.warn === 'function') {
        log.warn(`[routing-rules] cell rule write refused for ${rule.key}:`, written.reason);
      }
    }
  }
  counters.cellMoves += folded.moves.length;
  if (record) await recordCellMoves({ moves: folded.moves, kvStore, notifyEm, counters, log });
  return folded;
}

/**
 * "stated beats learned; never silently". A learned verdict that CONTRADICTS a matching active
 * stated rule opens exactly ONE owner question — quoting the owner's words verbatim and the counts — and
 * "nothing changes until then": the contradicting learned rule is NOT written or transitioned. Matching
 * is by (role, model, jobKey, verdict='unfit'); the contradiction this job can see from the ledger is
 * "the owner said use this model here, the data says it fails here".
 *
 * Returns the set of CONTESTED group ids, so the caller skips them everywhere else. Idempotent: the
 * fingerprint is checkpointed as soon as the question is opened, so a second run over the same ledger
 * asks nothing and writes nothing.
 */
async function findContradictions({ store, groups, kvStore, openOwnerQuestion, counters, log }) {
  const contested = new Set();
  const stated = allRules(store).filter((view) => view && view.origin === 'stated' && view.status === 'active');
  if (!stated.length) return contested;
  for (const group of groups.values()) {
    if (verdictFor(group) !== 'unfit') continue;
    let asked = false;
    for (const view of stated) {
      if (view.role !== group.role) continue;
      if (_text(view.model) !== group.model) continue;
      if (_viewJobKey(view) !== group.jobKey) continue;
      contested.add(group.id);
      // Exactly ONE question per contradicted stated rule, however many learned buckets match it.
      if (asked) continue;
      asked = true;
      const fingerprint = `${view.key}\u0000${routingKey({ role: group.role, model: group.model, jobKey: group.jobKey, verdict: 'unfit' })}`;
      const checkpointKey = `${QUESTIONED_PREFIX}${fingerprint}`;
      if (kvStore && kvStore.getKv(checkpointKey)) continue;
      const counts = countsOf(group);
      const question = `The rule you stated — "${_text(view.said) || _text(view.text) || ''}" — says to use ${group.model} for `
        + `${jobLabel(group.jobKey)} lanes, but the ledger now shows ${group.failed} of ${counts.decided} decided lanes `
        + `failing (lower bound ${counts.lower_bound}). Nothing was changed: your stated rule still stands and no `
        + 'learned rule was written while it contradicts you. Should the stated rule be revised?';
      try {
        await openOwnerQuestion({ question, howToAnswer: 'Reply with the revised routing rule, or say "keep it as is".', key: checkpointKey, statedKey: view.key });
      } catch (err) {
        // REPORT: the question could not be opened; the fingerprint is NOT checkpointed, so a later run
        // tries again rather than silently dropping the contradiction.
        if (log && typeof log.warn === 'function') log.warn('[routing-rules] owner question failed:', err && err.message);
        continue;
      }
      counters.questions += 1;
      if (kvStore && kvStore.setKv) kvStore.setKv(checkpointKey, new Date().toISOString());
    }
  }
  return contested;
}

/* ----------------------------------------------------------------------------------------------
 * The MEASURED fold.
 *
 * The routing evidence is READ, not authored: CTM serves the three tables over the closed op
 * `routing_measurements.list`, and this fold groups the measurement rows by (role, job, condition_key)
 * and hands each group to the SHARED `computeRule` — the rule's state, its preferred model and
 * its text are that call's output, never this module's. The one key per group is
 * `routingMeasuredKey`, and the write goes through the store facade's `writeMeasured`, which
 * refuses any summary that is not `computeRule().text`.
 *
 * A group is folded ONLY when `computeRule` produced a non-empty text AND a preferred model: the
 * incumbent is one of the study's own candidates, and the lead role (which computes no preference of
 * its own here) is left to the cell fold, which already owns it. A page CTM marked `truncated` is a
 * PREFIX of a sample, and a rule folded from a prefix is worse than no rule, so nothing is folded.
 * -------------------------------------------------------------------------------------------- */

/** Default ON, `MEMDA_MEASURED_ROUTING=0` turns the fold off. */
function measuredRoutingEnabled() {
  return boolFlag('MEMDA_MEASURED_ROUTING', true);
}

/** Flatten a fan-out answer's member legs into the store's three lists (dedupe by row identity). */
function flattenMeasurementMembers(members) {
  const studies = new Map();
  const labels = new Map();
  const measurements = new Map();
  let truncated = false;
  for (const member of Array.isArray(members) ? members : []) {
    if (!member || member.ok !== true) continue;
    const result = member.result;
    if (!result || typeof result !== 'object') continue;
    if (result.truncated === true) truncated = true;
    for (const study of Array.isArray(result.studies) ? result.studies : []) {
      if (study && study.id) studies.set(study.id, study);
    }
    for (const label of Array.isArray(result.labels) ? result.labels : []) {
      if (label && label.study_id && label.item_id) labels.set(`${label.study_id}\u0000${label.item_id}`, label);
    }
    for (const row of Array.isArray(result.measurements) ? result.measurements : []) {
      if (row && row.id) measurements.set(row.id, row);
    }
  }
  return { studies: [...studies.values()], labels: [...labels.values()], measurements: [...measurements.values()], truncated };
}

/** The production evidence read: one `scope:'members'` fan-out of the closed routing-evidence op. */
async function defaultReadMeasurements({ limit = LEDGER_LIMIT_MAX } = {}) {
  const { getClient } = require('../lib/population-readthrough');
  const outcome = await getClient().readMembers(MEASUREMENTS_OP, { limit });
  if (!outcome || outcome.ok !== true) {
    return {
      ok: false,
      code: (outcome && (outcome.code || outcome.reason)) || 'population_read_unavailable',
      studies: [], labels: [], measurements: [], truncated: false,
    };
  }
  return { ok: true, ...flattenMeasurementMembers(outcome.members) };
}

/**
 * The WORKER live-unit read — the trailing `helper_outcomes` rows this box
 * launched on the rule's `prefer` model for the rule's task class, NEWEST FIRST, each as `{label,
 * cost_usd}`. The rule's condition (`tools=…`) has no column here, so a row is tied to a rule by
 * role+job+model — the closest join the table supports, and the one the worker arm names.
 *
 * A REVIEWER has no read this job can reach (no op serves a reviewer-model live unit —
 * `packages/ctm/lib/population-readthrough.js:77-83`), so this reader answers `[]` for a reviewer and
 * `demotionReading` reports the honest `unavailable` markers instead of inventing a proxy. A brain
 * predating `helper_outcomes` reads as an empty window, never a throw.
 */
function defaultReadLiveUnits({ role = null, job = null, model = null, limit = LIVE_UNITS_LIMIT } = {}) {
  if (_text(role) !== 'worker') return [];
  const taskClass = workerTaskClassOf(job);
  const modelId = _text(model);
  if (!taskClass || !modelId) return [];
  let d;
  try {
    d = brain.getDb();
  } catch {
    return []; // expected: no brain handle in this process — nothing to read, never a failed run
  }
  if (!d || typeof d.prepare !== 'function') return [];
  const size = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : LIVE_UNITS_LIMIT;
  try {
    const rows = d.prepare(
      "SELECT label, helper_usd FROM helper_outcomes WHERE kind = 'delegate' AND task_class = ? AND model = ? AND label IS NOT NULL ORDER BY created_at DESC LIMIT ?",
    ).all(taskClass, modelId, size) || [];
    return rows.map((row) => {
      const usd = Number(row.helper_usd);
      return { label: _text(row.label), cost_usd: Number.isFinite(usd) ? usd : null };
    });
  } catch {
    return []; // expected: `helper_outcomes` is absent until its migration runs — an empty window
  }
}

/**
 * The role's overrides from the owner's config file, as `computeRule` takes them (`spec.config`). Only
 * FINITE NUMBERS survive, so a malformed value is dropped rather than reaching the stats; a role with no
 * entry yields `{}` and `computeRule` applies its own DEFAULTS.
 */
function roleConfigOf(config, role) {
  const roles = config && typeof config === 'object' && config.roles && typeof config.roles === 'object' ? config.roles : {};
  const spec = roles[role];
  const out = {};
  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    for (const [key, value] of Object.entries(spec)) if (Number.isFinite(value)) out[key] = value;
  }
  return out;
}

/** Read `<dataDir>/routing-evidence.config.json`. Missing → `{}`; invalid → reported, then `{}`. */
function readRoutingEvidenceConfig({ dataDir = null, log = null } = {}) {
  const dir = dataDir || require('../lib/ctm-data-dir').getDataDir();
  const file = path.join(dir, ROUTING_CONFIG_FILE);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return {}; // expected: no config file is the ordinary case — the code defaults apply
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a JSON object');
    return parsed;
  } catch (err) {
    // REPORT: an unreadable override is named once and ignored — never a reason to fail a job run.
    if (log && typeof log.warn === 'function') {
      log.warn(`[routing-rules] ${file} is invalid (${(err && err.message) || err}); using the built-in defaults`);
    }
    return {};
  }
}

/** One label row as `computeRule`'s `splitJudgeable` reads it (`{item_id, label_quality, reason}`). */
function _labelOf(row) {
  return { item_id: row.item_id, label_quality: row.label_quality, reason: _text(row.reason) || row.label_quality };
}

/**
 * PURE: turn the store's three lists into one rule per (role, job, condition_key) group.
 *
 * @returns {{rules:object[], skipped:{role:string,job:string,conditionKey:string,reason:string}[]}}
 *   `rules` entries are `{key, role, job, conditionKey, rule, counts, evidence}` — the exact arguments
 *   the write step passes to `store.writeMeasured`.
 */
function foldMeasured({ measurements = [], labels = [], studies = [], config = {} } = {}) {
  const studyById = new Map();
  for (const study of Array.isArray(studies) ? studies : []) if (study && study.id) studyById.set(study.id, study);
  const labelsByStudy = new Map();
  for (const label of Array.isArray(labels) ? labels : []) {
    if (!label || label.study_id === undefined || label.item_id === undefined) continue;
    if (!labelsByStudy.has(label.study_id)) labelsByStudy.set(label.study_id, new Map());
    labelsByStudy.get(label.study_id).set(label.item_id, label);
  }
  const labelFor = (studyId, itemId) => {
    const held = labelsByStudy.get(studyId);
    return held ? held.get(itemId) || null : null;
  };

  // Group the measurement rows by the key's three parts, keeping each group's study set.
  const groups = new Map();
  for (const row of Array.isArray(measurements) ? measurements : []) {
    if (!row || typeof row !== 'object') continue;
    const role = _text(row.role);
    const job = _text(row.job);
    const conditionKey = _text(row.condition_key);
    const item = row.item_id === undefined || row.item_id === null ? null : String(row.item_id);
    if (!role || !job || !conditionKey || !item) continue;
    const id = `${role}\u0000${job}\u0000${conditionKey}`;
    let group = groups.get(id);
    if (!group) {
      group = { role, job, conditionKey, rows: [], studyIds: new Set() };
      groups.set(id, group);
    }
    group.rows.push(row);
    if (row.study_id !== undefined && row.study_id !== null) group.studyIds.add(row.study_id);
  }

  const rules = [];
  const skipped = [];
  for (const group of groups.values()) {
    const skip = (reason) => skipped.push({ role: group.role, job: group.job, conditionKey: group.conditionKey, reason });
    // The incumbent the rule is measured AGAINST comes from the study. A group spanning studies
    // that disagree names no single incumbent, so it is refused rather than folded against a guess.
    const incumbents = new Set();
    for (const studyId of group.studyIds) {
      const study = studyById.get(studyId);
      if (study) incumbents.add(`${_text(study.incumbent_model) || ''}\u0000${_text(study.incumbent_route) || ''}`);
    }
    if (incumbents.size === 0) { skip('no_study'); continue; }
    if (incumbents.size > 1) { skip('incumbent_ambiguous'); continue; }
    const [firstStudyId] = group.studyIds;
    const study = studyById.get(firstStudyId);
    const incumbent = { model: _text(study.incumbent_model) || '', route: _text(study.incumbent_route) || '' };

    const rows = group.rows.map((row) => {
      const label = labelFor(row.study_id, row.item_id);
      return {
        item: String(row.item_id),
        // The truth of an item is the STUDY's label row, never the measurement's own verdict.
        truth: label ? label.truth : null,
        model: row.model,
        route: row.route === undefined || row.route === null ? '' : row.route,
        verdict: row.verdict,
        resolved: row.resolved === 1 || row.resolved === true,
        findings: _jsonArray(row.findings_json),
        cost_usd: row.cost_usd,
        role: group.role,
        job: group.job,
        condition_key: group.conditionKey,
      };
    });
    // The STORED label is the adjudication (the importer's screen result, or the owner's `label`);
    // the pure screen is the fallback for an item the store holds no label for. Stored labels win.
    const labelMap = new Map();
    for (const [item, label] of screenItems(rows)) labelMap.set(item, label);
    for (const studyId of group.studyIds) {
      const held = labelsByStudy.get(studyId);
      if (held) for (const [item, label] of held) labelMap.set(item, _labelOf(label));
    }

    let rule;
    try {
      rule = computeRule(rows, {
        role: group.role,
        incumbent,
        labels: [...labelMap.values()],
        config: roleConfigOf(config, group.role),
      });
    } catch (err) {
      // REPORT: a group whose rows cannot be computed (e.g. `rows_mixed_key`) is named and skipped.
      skip(`compute_failed:${(err && err.name) || 'Error'}:${(err && err.message) || ''}`);
      continue;
    }
    if (!_text(rule.text) || !rule.prefer || !_text(rule.prefer.model)) { skip('no_rule_text'); continue; }
    const key = routingMeasuredKey({ role: group.role, job: group.job, conditionKey: group.conditionKey });
    if (!key) { skip('key_invalid'); continue; }
    rules.push({
      key,
      role: group.role,
      job: group.job,
      conditionKey: group.conditionKey,
      rule,
      counts: {
        n: rule.judgeable && rule.judgeable.n ? rule.judgeable.n : 0,
        by_truth: (rule.judgeable && rule.judgeable.byTruth) || {},
        excluded: Array.isArray(rule.excluded) ? rule.excluded.length : 0,
        floor_need: rule.floorNeed,
        reasons: Array.isArray(rule.reasons) ? rule.reasons : [],
        // The two readings the owner's `memda_routing_rule list` renders for a
        // measured rule. They are `computeRule`'s own numbers and are stored WITH the rule, so a
        // reader that holds no measurements can still show them — never a re-derivation.
        p_non_inferior: pNonInferiorOf(rule),
        cost_ratio: costRatioOf(rule),
      },
      evidence: [...group.studyIds].map((id) => String(id)).slice(0, MEASURED_EVIDENCE_MAX),
    });
  }
  return { rules, skipped };
}

/**
 * Read the routing evidence, fold it and write one measured rule per group — through the
 * store facade (`store.writeMeasured`), the same door every other rule uses. An existing key is updated
 * in place; an owner-vetoed key is not re-created (the store answers `vetoed`) and is counted,
 * never treated as a failure. `counters.measured`/`measuredVetoed`/`measuredRefused`/`measuredSkipped`
 * carry the outcome into the run summary — `measuredSkipped` counts the groups that produced NO rule
 * (an ambiguous incumbent, a control-only sample), so a silent gap in coverage is a NUMBER in the run
 * record rather than a fold the owner cannot see.
 *
 * Every rule the store ACCEPTED is compared with the state the store
 * held for its key before this fold, and a transition INTO or OUT OF `active`/`demoted` becomes one
 * MOVE, returned as `moves` for the caller's single batched notice. A write the door refused changed
 * nothing, so it produces no move; every other transition (e.g. `insufficient -> inconclusive`) is not
 * a move at all and sends nothing.
 *
 * The SAME loop applies the LIVE DEMOTION. A computed-`active` WORKER
 * rule has its trailing `helper_outcomes` units read (`readLiveUnits`) and is demoted on the quality or
 * ROI window; a reviewer rule carries the `unavailable` markers instead (no live read exists). A rule the
 * store held `demoted` STAYS `demoted` until a new study changes its evidence. A vetoed rule is never
 * read or touched. A demotion is an ordinary state change, so its ONE move rides the same `moves` array.
 */
async function applyMeasuredFold({
  store, evidence = null, counters = null, config = {}, log = null, limit = LEDGER_LIMIT_MAX, readLiveUnits = null,
} = {}) {
  const counts = counters || {};
  if (typeof counts.measured !== 'number') counts.measured = 0;
  if (typeof counts.measuredVetoed !== 'number') counts.measuredVetoed = 0;
  if (typeof counts.measuredRefused !== 'number') counts.measuredRefused = 0;
  if (typeof counts.measuredSkipped !== 'number') counts.measuredSkipped = 0;
  if (typeof counts.measuredMoves !== 'number') counts.measuredMoves = 0;
  // The number of rules this run MOVED into `demoted` (a fresh demotion, not a held one).
  if (typeof counts.measuredDemoted !== 'number') counts.measuredDemoted = 0;
  const liveRead = typeof readLiveUnits === 'function' ? readLiveUnits : defaultReadLiveUnits;
  const read = evidence || await defaultReadMeasurements({ limit });
  // A read that could not be served is SILENT: a fresh install, a local-only box or a CTM that predates
  // the fan-out is the ordinary case, and it is never a job failure.
  if (!read || read.ok !== true) return { folded: 0, rules: [], skipped: [], moves: [], read: false };
  if (read.truncated === true) {
    // REPORT: a truncated page is a PREFIX, so folding it would compute a rule from a partial sample.
    if (log && typeof log.warn === 'function') {
      log.warn(`[routing-rules] ${MEASUREMENTS_OP} answered a truncated page; no measured rule was folded from a partial sample`);
    }
    return { folded: 0, rules: [], skipped: [], moves: [], read: true, truncated: true };
  }
  const folded = foldMeasured({ measurements: read.measurements, labels: read.labels, studies: read.studies, config });
  counts.measuredSkipped += folded.skipped.length;
  // INFO, once per skipped group: the group's own (role, job, condition) and the fold's reason — data,
  // never a model name this module invented. A group with no rule is the one outcome a run summary
  // cannot otherwise show.
  if (folded.skipped.length > 0 && log && typeof log.info === 'function') {
    for (const skip of folded.skipped) {
      log.info(`[routing-rules] measured group (${skip.role}, ${skip.job}, ${skip.conditionKey}) folded no rule: ${skip.reason}`);
    }
  }
  if (!store || typeof store.writeMeasured !== 'function') return { folded: 0, ...folded, moves: [], read: true };
  // The state the store held for each measured key BEFORE this fold, so the new
  // state can be compared against it. A retracted row is the owner's veto (`vetoed`, its own state); a
  // key with no row is `null`, so a brand-new activation reads `insufficient -> active` (NO_PRIOR_STATE).
  const priorByKey = priorMeasuredStates(store, log);
  const moves = [];
  for (const entry of folded.rules) {
    const prior = priorByKey.get(entry.key) || null;
    const priorState = prior ? prior.state : null;
    // A rule the store held `demoted` is re-activated only by a study whose evidence set
    // moved (a new study re-computes it); the same evidence never flaps it back.
    const evidenceChanged = prior ? !sameEvidence(prior.evidence, entry.evidence) : true;
    // The live-demotion reading. A vetoed key is never touched — it is
    // neither read nor demoted (the door refuses it below). Every other rule carries its role's markers,
    // and a computed-`active` WORKER rule is checked against its trailing live units.
    let state = entry.rule.state;
    let entryCounts = entry.counts;
    if (priorState !== 'vetoed') {
      // eslint-disable-next-line no-await-in-loop -- serial by design: the store is a single writer
      const liveUnits = entry.role === 'worker' && state === 'active'
        ? await liveRead({ role: entry.role, job: entry.job, model: entry.rule.prefer.model, limit: LIVE_UNITS_LIMIT })
        : [];
      const reading = demotionReading({ role: entry.role, liveUnits, incumbentMeanCost: incumbentMeanCostOf(entry.rule) });
      state = demotionStateOf({ computedState: entry.rule.state, priorState, evidenceChanged, demote: reading.demote });
      entryCounts = {
        ...entry.counts,
        quality_demotion: reading.quality_demotion,
        roi_demotion: reading.roi_demotion,
        demotion: { reasons: reading.reasons, ...reading.window },
      };
    }
    // The move reads the rule's FINAL state; the text is still `computeRule`'s, so only the state
    // overlay is spread on (the door's text check is unchanged).
    const writeRule = state === entry.rule.state ? entry.rule : { ...entry.rule, state };
    // eslint-disable-next-line no-await-in-loop -- serial by design: the store is a single writer
    const written = await store.writeMeasured({
      key: entry.key,
      role: entry.role,
      job: entry.job,
      conditionKey: entry.conditionKey,
      state,
      prefer: entry.rule.prefer.model,
      incumbent: entry.rule.incumbent,
      summary: entry.rule.text,
      counts: entryCounts,
      evidence: entry.evidence,
      rule: writeRule,
    });
    if (written && written.ok === false) {
      if (written.reason === 'vetoed') counts.measuredVetoed += 1;
      else {
        counts.measuredRefused += 1;
        if (log && typeof log.warn === 'function') log.warn(`[routing-rules] measured rule write refused for ${entry.key}: ${written.reason}`);
      }
      continue;
    }
    counts.measured += 1;
    // A transition INTO `demoted` is counted (a held demotion is not re-counted).
    if (state === 'demoted' && priorState !== 'demoted') counts.measuredDemoted += 1;
    // The move the ACCEPTED write produced — `null` unless the transition is
    // into or out of a deciding state. A refused write changed nothing, so it produces none.
    const move = measuredMoveOf({
      key: entry.key,
      role: entry.role,
      job: entry.job,
      conditionKey: entry.conditionKey,
      priorState,
      rule: writeRule,
      counts: entryCounts,
    });
    if (move) moves.push(move);
  }
  counts.measuredMoves += moves.length;
  return { folded: folded.rules.length, ...folded, moves, read: true };
}

/**
 * The state each stored MEASURED rule held before this fold, keyed by rule key —
 * `{state, evidence}`. `state` drives the move comparison (a retracted row reads `vetoed`, its own state);
 * `evidence` (the study-id list the rule cited) lets the demotion tell a rule re-computed by a NEW
 * study from one re-folded on the same evidence. Reads through the SAME store facade the write uses
 * (`listRoutingNotes`, all statuses so a retracted — i.e. owner-vetoed — key is visible). A store that
 * cannot list holds no prior state, so the fold still runs and its writes stand: only the comparison is
 * empty, never a failed run.
 */
function priorMeasuredStates(store, log) {
  const prior = new Map();
  if (!store || typeof store.listRoutingNotes !== 'function') return prior;
  try {
    const listed = store.listRoutingNotes({ statuses: ROUTING_STATUSES });
    for (const view of (listed && listed.notes) || []) {
      if (view && view.origin === 'measured' && typeof view.key === 'string' && !prior.has(view.key)) {
        prior.set(view.key, { state: view.verdict || null, evidence: Array.isArray(view.evidence) ? view.evidence : [] });
      }
    }
  } catch (err) {
    // REPORT: no prior state to compare against — the fold still writes; only the move is skipped.
    if (log && typeof log.warn === 'function') log.warn('[routing-rules] prior measured states could not be read:', err && err.message);
  }
  return prior;
}

/* ----------------------------------------------------------------------------------------------
 * The job entry point and its descriptor.
 * -------------------------------------------------------------------------------------------- */

/**
 * One pass of the daily job. Returns `{added, updated, disputed, reactivated, merged, questions}` — the
 * Contract — plus `{machines, rows}` for the run record. Every seam is `deps`-injectable
 * (`readLedger`, `store`, `kvStore`, `openOwnerQuestion`, `now`), so a test drives the whole lifecycle
 * with no network, no database and no clock.
 */
async function refreshRoutingRules({ log = console, deps = {} } = {}) {
  const openOwnerQuestion = deps.openOwnerQuestion || defaultOpenOwnerQuestion;
  const readLedger = deps.readLedger || defaultReadLedger;
  // Production defaults, exactly as the writing-rules job resolves its own (memory/writing-rules.js):
  // a real brain-backed kv (so the fingerprint checkpoint makes a second run ask nothing)
  // and a real brain-backed store (so the lifecycle actually writes). Both are only evaluated when a test
  // does NOT inject the seam.
  const kvStore = deps.kvStore || defaultKvStore();
  // The ONE write seam — the store facade and the cell fold both write through it, so a test can
  // replace `deps.commit` and drive every write (group, capability and cell) with no brain at all.
  const commit = deps.commit || ((options) => brainWrite('commitAgentMemory', options));
  const store = deps.store || createRoutingNotes({
    commit,
    brain: deps.brain || brain,
    now: deps.now || null,
  });
  const counters = {
    added: 0, updated: 0, disputed: 0, reactivated: 0, merged: 0, questions: 0,
    cellMoves: 0, cellNoticeFailures: 0, measured: 0, measuredVetoed: 0, measuredRefused: 0, measuredSkipped: 0,
    measuredMoves: 0, measuredDemoted: 0,
  };

  const ledger = await readLedger({ since: deps.since || null, limit: deps.limit || LEDGER_LIMIT_MAX });
  const rows = ledger && Array.isArray(ledger.rows) ? ledger.rows : [];
  const groups = aggregateLedger(rows);

  const existingByGroup = new Map();
  for (const view of learnedRules(store)) {
    const id = _groupId({ role: view.role, model: view.model, jobKey: _viewJobKey(view) });
    const list = existingByGroup.get(id) || [];
    list.push(view);
    existingByGroup.set(id, list);
  }
  // FIRST: a bucket the owner's own stated words contradict is held back everywhere else, so
  // "nothing changes until then" holds for the write, the dispute and the merge alike.
  const contested = await findContradictions({ store, groups, kvStore, openOwnerQuestion, counters, log });
  for (const group of groups.values()) {
    if (contested.has(group.id)) continue;
    // eslint-disable-next-line no-await-in-loop -- serial by design: one bucket at a time, so a write
    // and the read that follows it can never interleave (the store is a single writer).
    await applyGroup(store, group, existingByGroup.get(group.id) || [], counters);
  }
  await mergeNarrower(store, groups, counters, contested);
  await applyCapabilities(store, capabilityFacts(rows), counters);
  // The CELL fold, after the group fold. `deps.notifyEm`
  // is the ONE batched EM-notice seam; its production default posts the fold's moves through Memda's
  // own CTM client (`defaultCellMoveNotifier()`), which CTM fans out to each affected program's EM. A
  // caller may inject its own (a test, or an embedding); the moves always land in the kv checkpoint too.
  const notifyEm = typeof deps.notifyEm === 'function' ? deps.notifyEm : defaultCellMoveNotifier();
  // `record:false` — the cell fold writes its rules and RETURNS its moves so this
  // job can hand them, together with the measured fold's moves, to ONE `recordCellMoves` call below
  // (one EM request per fold, never two).
  const cellFolded = await applyCellFold({
    store,
    rows,
    kvStore,
    notifyEm,
    counters,
    breakeven: deps.breakeven === undefined ? null : deps.breakeven,
    log,
    record: false,
  });
  // The MEASURED fold, after the cell fold. It reads CTM's routing evidence over the closed
  // op and writes one `routing/measured/...` rule per (role, job, condition) — never a TL, cell or
  // capability key, so the rules the two folds above own stay byte-identical. The flag is
  // default ON (`MEMDA_MEASURED_ROUTING=0` turns it off); a box with no evidence is a silent no-op.
  const measuredOn = deps.measuredRouting === undefined ? measuredRoutingEnabled() : Boolean(deps.measuredRouting);
  let measuredMoves = [];
  if (measuredOn) {
    const measuredFolded = await applyMeasuredFold({
      store,
      // The live-unit read seam (a worker rule's trailing `helper_outcomes` rows). Left
      // unset, the fold uses its own brain read (`defaultReadLiveUnits`); a test injects a fixed window.
      readLiveUnits: deps.readLiveUnits || null,
      evidence: deps.readMeasurements ? await deps.readMeasurements({ limit: deps.limit || LEDGER_LIMIT_MAX }) : null,
      counters,
      config: deps.routingConfig === undefined
        ? readRoutingEvidenceConfig({ dataDir: deps.dataDir || null, log })
        : deps.routingConfig,
      log,
      limit: deps.limit || LEDGER_LIMIT_MAX,
    });
    measuredMoves = Array.isArray(measuredFolded.moves) ? measuredFolded.moves : [];
  }
  // The ONE batched notice for this fold — the cell fold's moves and the measured
  // fold's moves ride a single request (never a second call). A fold with no moves sends nothing.
  await recordCellMoves({
    moves: [...cellFolded.moves, ...measuredMoves],
    kvStore,
    notifyEm,
    counters,
    log,
  });

  const result = {
    ...counters,
    machines: (ledger && ledger.machines) || [],
    rows: rows.length,
  };
  if (kvStore && kvStore.setKv) {
    try {
      kvStore.setKv(LAST_RUN_KEY, { at: new Date().toISOString(), ...counters });
    } catch {
      // expected: a store without a working kv is still a completed run
    }
  }
  return result;
}

/**
 * The scheduler descriptor. `placement:'home'` — the rules are shared state, one node writes them
 * for the fleet; `networkClass:'local'` — the ledger is read from CTM over the local loopback, never
 * an LLM. Registered beside the writing-rules job (memory/writing-pairs.js).
 */
function routingRulesJobDescriptor({ runIfHome, log = console, deps = {} } = {}) {
  return {
    name: ROUTING_RULES_JOB,
    placement: 'home',
    networkClass: 'local',
    run: () => {
      const guard = typeof runIfHome === 'function' ? runIfHome : ((name, fn) => fn());
      return guard(ROUTING_RULES_JOB, async () => refreshRoutingRules({ log, deps }));
    },
    intervalMs: DAY_MS,
    pool: 'io',
    restartCatchupPolicy: 'defer',
    startDelayMs: START_DELAY_MS,
    onError: (err) => log.error('[routing-rules] Error:', err.message),
  };
}

/* ----------------------------------------------------------------------------------------------
 * The related-version lookup (does NOT steer — the consumer shows it as "other version")
 * -------------------------------------------------------------------------------------------- */

/**
 * The ACTIVE learned rules for OTHER models of the SAME registry family as `model`, for the
 * same jobKey. "Registry family" is the caller's own (`deps.familyOf`), because the family table lives
 * in CTM's model registry and this module keeps no model list of its own. An unknown family, or
 * no `familyOf`, yields `[]` — never a guess.
 */
function relatedRules(model, jobKey, { rules = null, store = null, familyOf = null } = {}) {
  const wanted = _text(model);
  const wantedKey = _text(jobKey) || '';
  if (!wanted || typeof familyOf !== 'function') return [];
  const family = familyOf(wanted);
  if (!family) return [];
  const listed = rules || (store ? allRules(store) : []);
  return listed.filter((view) => view && view.origin === 'summarized' && view.status === 'active'
    && view.model && view.model !== wanted
    && familyOf(view.model) === family
    && _viewJobKey(view) === wantedKey);
}

module.exports = {
  ROUTING_RULES_JOB,
  RULE_BOUND,
  WILSON_Z,
  LEDGER_LIMIT_MAX,
  LAST_RUN_KEY,
  QUESTIONED_PREFIX,
  START_DELAY_MS,
  ROUTING_JOB_WRITER,
  aggregateLedger,
  capabilityFacts,
  verdictFor,
  ruleText,
  capabilityText,
  jobLabel,
  flattenLedgerRows,
  defaultReadLedger,
  defaultKvStore,
  defaultOpenOwnerQuestion,
  refreshRoutingRules,
  routingRulesJobDescriptor,
  relatedRules,
  learnedRules,
  ruleRowsOfType,
  routingView,
  // The cell fold, its exact bounds, and the shared cost math/verdict.
  CELL_MOVES_KEY,
  BREAKEVEN_DEFAULT,
  clopperPearson,
  cellVerdict,
  roiOf,
  foldCells,
  cellRuleText,
  cellMoveNotice,
  applyCellFold,
  recordCellMoves,
  // The production EM-notice notifier — one batched CTM post per fold, injectable.
  defaultCellMoveNotifier,
  // The measured fold, its read seam and the owner's config-file reader.
  MEASUREMENTS_OP,
  ROUTING_CONFIG_FILE,
  MEASURED_EVIDENCE_MAX,
  measuredRoutingEnabled,
  flattenMeasurementMembers,
  defaultReadMeasurements,
  readRoutingEvidenceConfig,
  roleConfigOf,
  foldMeasured,
  applyMeasuredFold,
  // The LIVE DEMOTION step — the worker live-unit read seam and its window size. The
  // pure bound logic (quality/ROI windows, the state overlay) lives in `routing-measured-demotion.js`.
  LIVE_UNITS_LIMIT,
  defaultReadLiveUnits,
};
