'use strict';

// The memory retrieval planner.
//
// WHAT IT IS. Today an automatic recall is ONE FTS OR over at most 12 prompt terms, and only 6.3% of
// the notes it injects were judged relevant in an offline 60-injection experiment. This module asks
// the owner's configured `background` role ONE bounded question — "does this turn need memory, and if
// so what should we search for?" — and turns the answer into at most three short queries the existing
// scoped search already knows how to run (`packages/shared/agent-memory-query.js`'s signal-term policy). In the
// same experiment those queries lifted relevance to 24.2% at p50 535 ms / p95 1,100 ms.
//
// THREE RULES ABOVE ALL.
//   1. NEVER THROWS, NEVER BLOCKS. `planMemory` resolves to a closed-vocabulary outcome even when the
//      provider hangs, throws, returns prose or has no usable model: the recall then delivers today's
//      lexical result byte-identical. The caller races it inside its own deadline; this module
//      additionally self-bounds the call so a `complete` seam that ignores the abort signal cannot
//      outlive `budgetMs`.
//   2. NEVER TOUCHES MEMORY. The planner sees only the caller's own prompt (<= MAX_PROMPT_CHARS) and
//      the conversation tail (<= MAX_CONTEXT_CHARS). It is never handed a note, an id or a scope, and
//      its output becomes nothing but quoted FTS terms: a hostile memory note cannot reach the
//      prompt through here, and nothing the model returns is executed or echoed — `reason` is dropped.
//   3. ONE PROMPT, BYTE-STABLE. PLANNER_SYSTEM is a fixed string versioned by PLANNER_PROMPT_VERSION,
//      so the provider's prompt cache applies (a DeepSeek cache hit is ~2% of the miss price).
//
// No model id is ever named here (tools/lint-model-roles.js R-4): the task names the role, and
// `llm/model-roles.js` TASK_ROLE maps `memory-planner` -> `background`.

const { createHash } = require('node:crypto');
const { boolFlag, registerFlag } = require('../lib/env-flags');

const TASK = 'memory-planner';
const FEATURE = 'memory-planner';
// A prompt change MUST bump this: the fixed system string is the provider's cache key half. Bumped to 3
// (the `task_kind` paragraph appended to PLANNER_SYSTEM).
const PLANNER_PROMPT_VERSION = 3;
// 2,000 -> 3,500 ms. Live planner_ms
// max is 1,567 ms (n=34); the offline replay p99 is 2,004 ms with 1.8% censored at the old 2,000 budget,
// every cut turn finishing <= 631 ms on retry — provider variance, not prompt length. 3,500 = 2.2x the
// live max and 1.75x the censoring point, so the replay tail is absorbed; typical turns (p50 725 ms) are
// unchanged. A plan that has not arrived by then is still not worth waiting for.
const PLANNER_BUDGET_MS = 3500;
// Time kept for the R leg: <=3 scoped FTS queries through the signal-term policy, plus render.
const PLANNER_RESERVE_MS = 150;
// The measured mean output was 46 tokens; 160 leaves room for three queries plus a short reason.
const PLANNER_MAX_TOKENS = 160;
const MAX_PLANNER_QUERIES = 3;
const MAX_PLANNER_QUERY_CHARS = 80;
const MAX_PROMPT_CHARS = 4000;
const MAX_CONTEXT_CHARS = 4000;
// The same-traffic holdout is OFF. It existed so
// the planner's arm could be compared against a lexical arm on the SAME live traffic (a before/after
// comparison is confounded by corpus drift) — but a model now rates the injections themselves
// (memory/memory-judge.js, SAMPLE_RATE = 1), so no comparison group is needed and no turn is delivered
// lexically in order to be one. The holdout CODE PATH and its exports STAY: the CTM ledger's historical
// `arm='shadow'` rows must still be read correctly (the judge and the go/no-go report both read them),
// and the deterministic coin stays a one-line edit away if a rate is ever wanted again.
const PLANNER_HOLDOUT_RATE = 0;
// The longest turn key this module will hash — the same 200-character bound CTM puts on a receipt id
// (packages/ctm/lib/storage/memory-injections-store.js#MAX_ID_CHARS), so an over-long caller
// value cannot grow the hashed input without bound.
const MAX_HOLDOUT_TURN_ID_CHARS = 200;

// The planner's closed outcome vocabulary (a mirrored local copy lives on the CTM side,
// lib/agent-memory-plan-fields.js — neither imports the other, so a leaf contract stays a leaf).
const PLAN_OUTCOMES = Object.freeze([
  'planned',
  'declined',
  'fallback_timeout',
  'fallback_error',
  'fallback_parse',
  'planner_unavailable',
  'planner_off',
]);
const PLAN_OUTCOME_SET = new Set(PLAN_OUTCOMES);

// Default ON in source; `MEMDA_MEMORY_PLANNER=0` (or false/no/off through the canonical
// accessor) is today's path byte-for-byte. Declared through the ONE shared typed registry
// (lib/env-flags.js), never a raw process.env read, so flag-lint and stabilization-lint pass.
registerFlag('MEMDA_MEMORY_PLANNER', {
  kind: 'bool',
  default: true,
  desc: 'Ask the background role for "need memory? + <=3 queries" and run the recall with those queries instead of the raw prompt terms. Default ON; 0 restores the lexical path byte-for-byte.',
});

function memoryPlannerEnabled() {
  return boolFlag('MEMDA_MEMORY_PLANNER', true);
}

// default ON; a FALLBACK outcome — `fallback_timeout`/`fallback_error`/`fallback_parse`, INCLUDING a
// `planned` whose R leg found no room left — means the planner produced NO positive need decision, so
// the recall injects no remembered-note text (a decline by another name). `planner_unavailable`,
// `planner_off` and "no plan at all" are NOT fallbacks: they keep the lexical result byte-identical
// (A box without a usable default model keeps today's path).
// `=0` restores today's behaviour for every outcome. Declared through the ONE shared typed registry
// (lib/env-flags.js), never a raw process.env read.
registerFlag('MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN', {
  kind: 'bool',
  default: true,
  desc: 'A fallback_* plan outcome drops the text notes exactly as a decline does (the situation facts and the owner voice pack are unchanged) when ON; 0 keeps today\'s lexical result for every outcome.',
});

function memoryPlannerFallbackAbstain() {
  return boolFlag('MEMDA_MEMORY_PLANNER_FALLBACK_ABSTAIN', true);
}

// The outcomes that carry no positive need decision. `planner_unavailable`/`planner_off`/`null`
// are deliberately absent. `plannerAbstains` is the ONE predicate both the recall legs and the
// empty-reason mapping read, so the flag is interpreted in exactly one place.
const FALLBACK_ABSTAIN_OUTCOMES = new Set(['fallback_timeout', 'fallback_error', 'fallback_parse']);
function plannerAbstains(outcome) {
  return outcome === 'declined'
    || (FALLBACK_ABSTAIN_OUTCOMES.has(outcome) && memoryPlannerFallbackAbstain());
}

// The closed, bounded code that NAMES
// why a `fallback_error` happened. `error.code || error.name` — a route's own errno first, then the
// error class — so a thrown AbortError (a route error, NOT this module's deadline) is no longer folded
// into `fallback_timeout` and can be told apart from genuine latency. Bounded like every other code
// here: a non-string or over-long value is dropped to null, never echoed, so the ledger stores a short
// code and never free text.
const MAX_PLAN_ERROR_CODE_CHARS = 64;
function _planErrorCode(error) {
  if (!error || (typeof error.code !== 'string' && typeof error.name !== 'string')) return null;
  const code = (typeof error.code === 'string' && error.code) ? error.code : error.name;
  if (typeof code !== 'string' || !code) return null;
  return code.length > MAX_PLAN_ERROR_CODE_CHARS ? code.slice(0, MAX_PLAN_ERROR_CODE_CHARS) : code;
}

// The fixed, byte-stable planner prompt. `PLANNER_PROMPT_VERSION` versions it; the experiment's gate
// prompt is the source, tightened to name the JSON contract
// the parser below enforces and to keep `reason` explicitly discarded.
const PLANNER_SYSTEM = [
  'You decide whether a coding agent should be shown anything from its long-term memory store before',
  'answering the user, and if so what to search for.',
  '',
  'The memory store ("Memda memory") holds, for this owner across many sessions:',
  '  * owner preferences and working style (how they like commits, reports, briefs, tone);',
  '  * project decisions and design rulings from earlier sessions;',
  '  * past incidents, regressions and their fixes;',
  '  * running facts about machines, services and routes;',
  '  * writing rules and drafting conventions.',
  'It does NOT hold the current conversation, the code in front of you, or live system state.',
  '',
  'Return STRICT JSON only, no prose:',
  '{"need_memory": true|false, "queries": ["<=3 short keyword queries"], "reason": "<=20 words"}',
  '',
  'Say need_memory=false for a MECHANICAL turn: "continue", "yes", "go on", an acknowledgement, a',
  'pasted tool error or stack trace answerable from the immediate context, or a system/automation',
  'notification (task-notification, hook feedback, reminders). NOT mechanical — say need_memory=true —',
  'when the turn GRANTS, WITHHOLDS or CHANGES permission for an action (restart, merge, push, deploy,',
  'publish, delete, "no need to ask"), or is an automated program/lane message that asks the agent to',
  'act or report (an EM nudge, a program digest addressed to the agent\'s role): the standing rule or',
  'policy behind it is worth recalling, so write 1-2 queries naming the action or the agent\'s role plus',
  '"rule" or "policy" (e.g. "restart policy", "program report rules"). Say true when the turn refers to',
  'prior decisions, preferences, incidents, people, projects or machine facts that a memory note could',
  'help with. When true, write up to 3 short keyword queries (2-5 words each, no boolean operators) that',
  'would find the right notes; use the owner\'s own nouns. Keep `reason` under 20 words. Nothing you',
  'write is executed — the queries are only used as quoted full-text search terms.',
  '',
  // The task_kind paragraph. It adds ONE
  // key (`task_kind`, a closed set) to the SAME JSON object and nothing else — the planner's
  // need_memory/queries behaviour is unchanged (measured agreement 98.1%).
  'ALSO classify what the PROMPT asks a coding agent to do, in one extra key "task_kind":',
  '  * "bug"     — the prompt asks the agent to diagnose or FIX a defect, regression, failure, flake,',
  '                red test, crash or wrong behaviour ("it does not work", "debug this"). A prompt that',
  '                both reports a failure AND asks for a fix is "bug".',
  '  * "feature" — the prompt asks the agent to BUILD, add, implement, design or change a capability,',
  '                UI, tool, flag, report or behaviour (including a design doc or a new work package).',
  '  * "other"   — anything else: a question about state/status, an acknowledgement ("go on", "yes"),',
  '                an approval or permission, a tool/hook/task notification, a report to read, a',
  '                measurement, or a review that builds nothing.',
  'Put "task_kind" FIRST in the JSON object.',
].join('\n');

function _boundedString(value, max) {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? text.slice(0, max) : text;
}

// The conversation tail is ordered oldest -> newest, so an over-long tail loses its leading (oldest)
// characters: the newest turns are the ones a follow-up query needs.
function _boundedContextTail(value) {
  const text = typeof value === 'string' ? value : '';
  return text.length > MAX_CONTEXT_CHARS ? text.slice(text.length - MAX_CONTEXT_CHARS) : text;
}

/**
 * The bounded planner queries: at most MAX_PLANNER_QUERIES non-empty strings, each at most
 * MAX_PLANNER_QUERY_CHARS characters, in the producer's own order. Returns null when the value is not
 * an array at all (a malformed plan), and [] when it is an empty/whitespace-only array (a deliberate
 * "planned, zero searches").
 */
function _normalizeQueries(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const entry of value) {
    if (out.length >= MAX_PLANNER_QUERIES) break;
    if (typeof entry !== 'string') continue;
    const query = entry.trim();
    if (!query) continue;
    out.push(query.length > MAX_PLANNER_QUERY_CHARS ? query.slice(0, MAX_PLANNER_QUERY_CHARS) : query);
  }
  return out;
}

function _stripFence(text) {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

// Strict JSON: the WHOLE answer (or its fenced body, or the outermost {..} it contains) must parse to a
// JSON object. Anything else is null — never a partial read, never a heuristic extraction.
function _parsePlanObject(content) {
  if (typeof content !== 'string' || !content.trim()) return null;
  const fenced = _stripFence(content);
  const candidates = [fenced];
  const first = fenced.indexOf('{');
  const last = fenced.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(fenced.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      // expected: a non-JSON candidate is the NEXT candidate's problem; the null result below is the
      // fallback_parse outcome and never an exception out of planMemory
    }
  }
  return null;
}

// The CLOSED task_kind vocabulary. `planMemory`
// reads it off the SAME parsed object, after the need_memory/queries contract is settled, so a bad or
// missing value is `null` — never a parse failure, never a change to the outcome.
const PLANNER_TASK_KINDS = Object.freeze(['bug', 'feature', 'other']);
function _taskKindOf(parsed) {
  const raw = parsed && parsed.task_kind;
  if (typeof raw !== 'string') return null;
  const kind = raw.trim().toLowerCase();
  return PLANNER_TASK_KINDS.includes(kind) ? kind : null;
}

function _boundedBudget(budgetMs) {
  const value = Math.floor(Number(budgetMs));
  if (!Number.isFinite(value)) return PLANNER_BUDGET_MS;
  return Math.max(0, Math.min(PLANNER_BUDGET_MS, value));
}

/**
 * One bounded planner call. Never throws.
 *
 * @param {{ brain?: object, prompt?: string, contextTail?: string|null, jobKind?: string|null,
 *           budgetMs?: number, signal?: AbortSignal, sessionId?: string|null,
 *           complete?: Function }} input
 * @returns {Promise<{ outcome: string, needMemory: boolean|null, queries: string[], plannerMs: number }>}
 */
async function planMemory(input = {}) {
  const {
    brain = null, prompt = '', contextTail = null, jobKind = null,
    budgetMs = PLANNER_BUDGET_MS, signal = undefined, sessionId = null, complete = null,
  } = input;
  const started = Date.now();
  const plannerMs = () => Math.max(0, Date.now() - started);
  const result = (outcome, needMemory, queries, taskKind = null, planErrorCode = null) => ({
    outcome, needMemory, queries, taskKind, planErrorCode, plannerMs: plannerMs(),
  });
  if (!memoryPlannerEnabled()) return result('planner_off', null, []);
  const budget = _boundedBudget(budgetMs);
  // No room left inside the caller's own window: not worth a provider call.
  if (budget <= 0) return result('fallback_timeout', null, []);
  // The completion seam is CALLER-INJECTED: the tool layer forwards the `complete` its own dependency
  // bundle carries (see `lib/agent-memory-tools.js#_plannerSeam`; tests inject a fake, production
  // injects `completeForRole`). This module deliberately imports no model layer — that require edge
  // would make `memory-planner.js` part of the recall import cycle and push the test-reach
  // `largestCycle` ratchet over its checked-in ceiling (tools/test-reach-lint.js). No seam means no model
  // layer was wired up, so the lexical result stands — `planner_unavailable`.
  if (typeof complete !== 'function') return result('planner_unavailable', null, []);
  const seam = complete;

  // The abort authority: the caller's signal (the executor aborts a scope refusal) combined with this
  // module's own deadline, so a late or hung provider request is cancelled AND never awaited past
  // budget. `AbortSignal.timeout` owns the timer (the house pattern — no handle of ours to clear or
  // register), and the deadline promise makes the race protective even against a `complete` seam that
  // ignores its signal entirely.
  const control = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => control.abort();
  if (signal) {
    if (signal.aborted) return result('fallback_timeout', null, []);
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timeoutSignal = AbortSignal.timeout(budget);
  timeoutSignal.addEventListener('abort', () => { timedOut = true; }, { once: true });
  const abortSignal = signal
    ? AbortSignal.any([control.signal, timeoutSignal, signal])
    : AbortSignal.any([control.signal, timeoutSignal]);
  const deadline = new Promise((resolve) => {
    timeoutSignal.addEventListener('abort', () => resolve('__timeout__'), { once: true });
  });
  try {
    const content = [
      'RECENT CONTEXT:',
      _boundedContextTail(contextTail) || '(none)',
      '',
      'PROMPT:',
      _boundedString(prompt, MAX_PROMPT_CHARS),
    ].join('\n');
    const call = (async () => {
      try {
        const response = await seam({
          brain,
          task: TASK,
          feature: FEATURE,
          messages: [{ role: 'user', content }],
          system: PLANNER_SYSTEM,
          maxTokens: PLANNER_MAX_TOKENS,
          temperature: 0,
          timeoutMs: budget,
          signal: abortSignal,
          sessionId,
          awaitLedger: false,
        });
        return { response };
      } catch (error) {
        return { error };
      }
    })();
    const winner = await Promise.race([call, deadline]);
    if (winner === '__timeout__' || timedOut) return result('fallback_timeout', null, []);
    if (winner.error) throw winner.error;
    const parsed = _parsePlanObject(winner.response && winner.response.content);
    if (!parsed) return result('fallback_parse', null, []);
    if (parsed.need_memory === false) return result('declined', false, [], _taskKindOf(parsed));
    if (parsed.need_memory !== true) return result('fallback_parse', null, []);
    const queries = _normalizeQueries(parsed.queries);
    // `need_memory:true` with a non-array `queries` is a malformed plan: fall back rather than invent
    // searches the model never asked for.
    if (queries === null) return result('fallback_parse', null, []);
    // `reason` is deliberately NOT read: it is never logged, stored or rendered. It reads
    // `task_kind` off the SAME parsed object and nothing here branches on it.
    return result('planned', true, queries, _taskKindOf(parsed));
  } catch (error) {
    // Only THIS module's own deadline (the self-bound timer) is a genuine
    // `fallback_timeout`; a caller abort (a scope refusal tearing the recall down, `control.signal`
    // aborted by `onCallerAbort`) is the same non-failure it always was. Every OTHER thrown error —
    // including an AbortError the ROUTE threw — is a `fallback_error` NAMED by
    // `plan_error_code`, so a route error and genuine latency can no longer read identically.
    if (timedOut || control.signal.aborted) {
      return result('fallback_timeout', null, []);
    }
    // A role with no usable model row (or one naming a decide-only model) refuses BEFORE any provider
    // request (llm/model-roles.js). That is not a failure of this turn: the lexical result stands.
    if (error && error.name === 'RoleModelError'
      && (error.code === 'ROLE_UNSET' || error.code === 'ROLE_DECIDE_ONLY')) {
      return result('planner_unavailable', null, []);
    }
    return result('fallback_error', null, [], null, _planErrorCode(error));
  } finally {
    if (signal) signal.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * The planner's START, as ONE helper so the tool layer's `executeRecall`
 * stays inside its function-size budget. Always returns `{ control, pending }`: `control.abort()`
 * cancels an in-flight request (the executor aborts a scope refusal), and `pending` resolves to a plan
 * (null on any surface but `automatic` — a legacy/explicit caller never consults the planner, and such
 * a caller's result object keeps its previous shape exactly).
 *
 * `remainingMs` is what is LEFT of the caller's own window (null = no deadline): the plan's budget is
 * `min(PLANNER_BUDGET_MS, remainingMs - PLANNER_RESERVE_MS)`, the reserve being the room the R leg
 * needs after the lexical answer already exists.
 */
function startMemoryPlan(input = {}) {
  const {
    surface = null, prompt = '', contextTail = null, jobKind = null,
    remainingMs = null, sessionId = null, complete = null,
  } = input;
  const control = new AbortController();
  if (surface !== 'automatic') return { control, pending: null };
  const windowMs = remainingMs === null ? PLANNER_BUDGET_MS : remainingMs;
  const pending = planMemory({
    prompt,
    contextTail,
    jobKind,
    budgetMs: Math.min(PLANNER_BUDGET_MS, windowMs - PLANNER_RESERVE_MS),
    signal: control.signal,
    sessionId,
    complete,
  });
  return { control, pending };
}

/**
 * The STABLE per-turn id the holdout hashes (the hash of `receipt_id`), read off the recall call's own
 * arguments — never invented, never the prompt text.
 *
 * WHO SUPPLIES IT. CTM mints the injection receipt for a turn, but only AFTER this recall answers, so
 * the receipt id cannot reach here; CTM's `prompt_id` is the per-turn key it does hold before the call
 * (packages/ctm/lib/agent-memory-broker.js#runPrepare). This reader therefore accepts the turn
 * key under either spelling, and answers `null` — meaning "no stable turn id", so the holdout is
 * SKIPPED and the plan is delivered as it always was — rather than falling back to a per-session id or
 * the prompt text, either of which would silently change what "10% of turns" means.
 *
 * @param {{prompt_id?: unknown, turn_id?: unknown}} args
 * @returns {string|null} the bounded turn id, or null when the call carried none
 */
function holdoutTurnId(args) {
  if (!args || typeof args !== 'object') return null;
  for (const key of ['prompt_id', 'turn_id']) {
    const value = args[key];
    if (typeof value === 'string' && value) return value.slice(0, MAX_HOLDOUT_TURN_ID_CHARS);
  }
  return null;
}

/**
 * Is THIS turn in the holdout? At `PLANNER_HOLDOUT_RATE = 0` the answer is FALSE for every id, so
 * every planned turn is delivered as planned and no new `arm='shadow'` row is written. The rate
 * check is written explicitly: a bare `fraction < PLANNER_HOLDOUT_RATE` would be true only for a
 * fraction below 0 (never, since the fraction is a uint32 over 2^32), but `> 0 &&` states the rule — a
 * zero rate selects nobody, including a hash that lands exactly on 0.
 *
 * Pure and deterministic — the same turn id always answers the same way (sha256 of the id, its first
 * 32 bits read as a uniform fraction), and across many ids the rate converges on PLANNER_HOLDOUT_RATE.
 * A missing/unstable id is NEVER a holdout turn.
 *
 * @param {string|null} turnId
 * @returns {boolean}
 */
function holdoutDecision(turnId) {
  if (typeof turnId !== 'string' || !turnId) return false;
  const fraction = createHash('sha256').update(turnId, 'utf8').digest().readUInt32BE(0) / 2 ** 32;
  return PLANNER_HOLDOUT_RATE > 0 && fraction < PLANNER_HOLDOUT_RATE;
}

// The bound on the ids a holdout turn reports — the same 5 ids of at most 64 characters CTM's own leaf
// bounds (`packages/ctm/lib/agent-memory-plan-fields.js#boundedShadowIds`), applied here too so
// a plan can never widen what the injection ledger is asked to record.
const MAX_SHADOW_IDS = 5;
const MAX_SHADOW_ID_CHARS = 64;

/**
 * A holdout turn's `shadow_ids` — the R leg's note ids, at most MAX_SHADOW_IDS distinct
 * non-empty strings of at most MAX_SHADOW_ID_CHARS, in the order the plan ranked them. Ids only: never a
 * title, a body or a score, so nothing the planner retrieved is echoed to the caller.
 *
 * @param {{notes?: Array<{id?: unknown}>}|null} recalled the R leg's result
 * @returns {string[]|null} the ids, or null when the R leg yielded none
 */
function holdoutShadowIds(recalled) {
  const notes = Array.isArray(recalled && recalled.notes) ? recalled.notes : [];
  const seen = new Set();
  const ids = [];
  for (const note of notes) {
    if (ids.length >= MAX_SHADOW_IDS) break;
    const id = note && note.id;
    if (typeof id !== 'string' || !id || id.length > MAX_SHADOW_ID_CHARS || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids.length ? ids : null;
}

/**
 * The holdout's contribution to the recall legs' ctx, in ONE place so
 * `lib/agent-memory-tools.js#executeRecall` stays inside its function-size budget. `holdout` is the
 * per-turn decision — false when the call carried no stable turn id, in which case the holdout is
 * SKIPPED and the plan is delivered exactly as written — and `holdoutIds` is the reader the leg
 * runner calls with the R leg's result (ids only, at most 5 of at most 64 characters, null when the R
 * leg yielded none).
 *
 * With PLANNER_HOLDOUT_RATE = 0 the decision is false for every turn, so this helper now always
 * reports `holdout:false` and every planned turn keeps its planned delivery.
 *
 * @param {object} args the recall call's own arguments
 * @returns {{holdout: boolean, holdoutIds: Function}}
 */
function holdoutLegContext(args) {
  return { holdout: holdoutDecision(holdoutTurnId(args)), holdoutIds: holdoutShadowIds };
}

module.exports = {
  planMemory,
  startMemoryPlan,
  memoryPlannerEnabled,
  memoryPlannerFallbackAbstain,
  plannerAbstains,
  // The silent-failure monitor reads
  // THIS Set (never a copy of the literal list) so the fallback outcome vocabulary has one owner.
  FALLBACK_ABSTAIN_OUTCOMES,
  holdoutTurnId,
  holdoutDecision,
  holdoutShadowIds,
  holdoutLegContext,
  PLANNER_HOLDOUT_RATE,
  MAX_HOLDOUT_TURN_ID_CHARS,
  MAX_SHADOW_IDS,
  MAX_SHADOW_ID_CHARS,
  PLAN_OUTCOMES,
  PLAN_OUTCOME_SET,
  PLANNER_PROMPT_VERSION,
  PLANNER_TASK_KINDS,
  PLANNER_SYSTEM,
  PLANNER_BUDGET_MS,
  PLANNER_RESERVE_MS,
  PLANNER_MAX_TOKENS,
  MAX_PLAN_ERROR_CODE_CHARS,
  _planErrorCode,
  _boundedContextTail,
  MAX_PLANNER_QUERIES,
  MAX_PLANNER_QUERY_CHARS,
  MAX_PROMPT_CHARS,
  MAX_CONTEXT_CHARS,
  TASK,
  FEATURE,
};
