'use strict';

// The daily
// refresh of the delegate facts Memda cannot observe at close time.
//
// A delegate row is closed from the worker's terminal status alone, which says nothing about the
// two things the label actually turns on: whether the LEAD edited any of the worker's touched
// paths after it finished, and whether the change later landed. Both live in CTM — the touched
// paths in `runtime_json.touched_paths`, the lead's edits in `session_edit_paths`, the landing job
// in the landing queue — and are served by
//
//   GET /api/workers/:ctm_session_id/outcome-facts
//
// (runtime bearer, same auth as the worker status route). That route may not exist yet: a
// 404, a transport error or a malformed body is "the facts did not change", NEVER a throw out of
// the daily tick — the tick runs in the brain owner and everything else on it must still happen.
//
// The fetcher is injected rather than required here so this module stays testable with a stub and
// so lib/helper-rules never holds a module-top reference to the CTM client (the same seam the
// wait path uses). `ctmFactsFetcher` below is the production wiring for the tick's caller.

const { LABEL_VERSION, TERMINAL_STATUSES } = require('./label');

/** The daily refresh looks back over the last week of worker activity by default. */
const DEFAULT_SINCE_DAYS = 7;
/** One tick refreshes at most this many rows — a bounded, resumable page, not a full scan. */
const DEFAULT_LIMIT = 200;

/**
 * The CTM outcome-facts request, as the daily tick's fetcher. The GET itself lives in the one CTM
 * transport this repo has (`memory/ctm-context-client.js`'s `fetchWorkerOutcomeFacts`);
 * This only names the call so the tick's caller wires one line.
 *
 * Both requires are LAZY on purpose: lib/helper-rules -> memory/ is the same direction the wait
 * path already takes (`../brain-events`), and a test or a tick that never calls the fetcher never
 * loads the client. A client without the helper throws only when the fetcher is CALLED, which
 * `runDelegateFactsRefresh` counts as `failed` -- it can never take the daily tick down.
 * @returns {function(string): Promise<object|null>} worker id -> facts, null when CTM does not know it
 */
function ctmFactsFetcher() {
  return (workerId) => {
    const client = require('../../memory/ctm-context-client');
    if (typeof client.fetchWorkerOutcomeFacts !== 'function') {
      throw new Error('ctm_facts_unavailable: memory/ctm-context-client.js exports no fetchWorkerOutcomeFacts');
    }
    return client.fetchWorkerOutcomeFacts(workerId);
  };
}

/**
 * The v3 facts a CTM outcome-facts body carries, or null when the body is unusable. Only the five
 * fields `updateDelegateFacts` is allowed to write are read; everything else on the body is ignored
 * so a CTM change cannot silently rewrite a Memda fact.
 * @param {object|null} body
 * @returns {{touched_paths_n:number|null, touched_paths_sha:string|null,
 *            lead_edits_after_terminal_n:number|null, lead_edits_overlap_n:number|null,
 *            landing:object|null}|null}
 */
function patchFromOutcomeFacts(body) {
  if (!body || typeof body !== 'object' || body.ok === false) return null;
  const count = (value) => {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.trunc(number) : null;
  };
  const landing = body.landing && typeof body.landing === 'object' ? body.landing : null;
  return {
    touched_paths_n: count(body.touched_paths_n),
    touched_paths_sha: typeof body.touched_paths_sha === 'string' && body.touched_paths_sha ? body.touched_paths_sha : null,
    lead_edits_after_terminal_n: count(body.lead_edits_after_terminal_n),
    lead_edits_overlap_n: count(body.lead_edits_overlap_n),
    landing,
  };
}

function _intOrNull(value) {
  const number = Number(value);
  return Number.isInteger(number) ? number : null;
}

function _msOrNull(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value) {
    const at = Date.parse(value);
    return Number.isFinite(at) ? at : null;
  }
  return null;
}

/**
 * Reconcile: BOTH terminal facts CTM reports for a worker Memda still holds OPEN, or null when
 * CTM does not say the worker finished. `terminal_at` and a status the label rule knows
 * (`TERMINAL_STATUSES`) are both required — a worker CTM still reports as running, or one whose
 * status is outside the rule's vocabulary, has no honest terminal, so its row keeps only its
 * opening facts and stays open. Never a fabricated `exited`.
 * @param {object|null} body the CTM outcome-facts body
 * @returns {{terminal_status:string, terminal_at:number}|null}
 */
function terminalFactsFromOutcomeFacts(body) {
  if (!body || typeof body !== 'object' || body.ok === false) return null;
  const status = typeof body.terminal_status === 'string' && TERMINAL_STATUSES.has(body.terminal_status)
    ? body.terminal_status
    : null;
  const at = _msOrNull(body.terminal_at);
  if (!status || at === null) return null;
  return { terminal_status: status, terminal_at: at };
}

/**
 * Review fix: the refresh's ORCHESTRATION, run where the CTM credential lives.
 *
 * The brain-owner worker executes ONE op at a time (`workers/brain-owner-worker.js#_pump` holds
 * `active` for the whole op, and its queue is a single FIFO of priorities), and its env carries no
 * CTM token (`lib/brain-owner-env.js`'s allowlist). Fetching `limit` workers at 5 s each from inside
 * it therefore blocks every other brain write for minutes and answers 401 while it does. So the
 * caller that has the credential reads its candidates (`store.delegateFactCandidates`, reached
 * through the `helperRulesDailyTick` phase router), fetches them HERE, and hands the result back
 * as ONE owner write (`store.applyDelegateFacts`).
 *
 * Two buckets, one fetch each:
 *   - `candidates.closed` — rows that already carry terminal facts: only the five CTM-only fields
 *     are patched;
 *   - `candidates.open` — rows whose worker Memda never saw finish. CTM's terminal facts are
 *     passed as `facts`, which `applyDelegateFacts` closes through `store.closeOutcomeByWorker` —
 *     the same close the lead's terminal-read path uses — before the patch is merged. A worker CTM
 *     still reports as running is left open.
 *
 * Never throws: a fetch error, a 404 (`worker_unknown`) or an unusable body counts as `failed` and
 * the loop moves on, so one dead worker cannot stop the pass.
 *
 * @param {{candidates?:{closed?:string[], open?:Array<{worker_id:string}>}, fetchFacts:function,
 *          applyPatches:function}} options `applyPatches(plans)` is the owner-side batch write
 *          (may be async); a plan is `{worker_id, facts?, generation?, patch}`
 * @returns {Promise<{scanned:number, fetched:number, changed:number, closed:number, failed:number,
 *                    labels:object}>}
 */
async function runDelegateFactsRefresh({ candidates, fetchFacts, applyPatches } = {}) {
  const summary = { scanned: 0, fetched: 0, changed: 0, closed: 0, failed: 0, labels: {} };
  if (typeof fetchFacts !== 'function' || typeof applyPatches !== 'function') return summary;
  const closedRows = Array.isArray(candidates && candidates.closed) ? candidates.closed : [];
  const openRows = Array.isArray(candidates && candidates.open) ? candidates.open : [];

  const ask = async (workerId) => {
    summary.scanned += 1;
    let body;
    try {
      body = await fetchFacts(String(workerId));
    } catch {
      // HANDLE: an error or a 404 is "the facts did not change" -- the row keeps its stored facts.
      // REPORT: counted in `failed` so the pass's own result says how many workers CTM could not answer for.
      summary.failed += 1;
      return null;
    }
    if (!body || typeof body !== 'object' || body.ok === false) {
      summary.failed += 1;
      return null;
    }
    summary.fetched += 1;
    return body;
  };

  const plans = [];
  for (const workerId of closedRows) {
    const body = await ask(workerId);
    if (!body) continue;
    const patch = patchFromOutcomeFacts(body);
    if (!patch) continue;
    plans.push({ worker_id: String(workerId), patch });
  }
  for (const row of openRows) {
    const workerId = String((row && row.worker_id) || '');
    if (!workerId) continue;
    const body = await ask(workerId);
    if (!body) continue;
    const facts = terminalFactsFromOutcomeFacts(body);
    // CTM does not report a terminal -> the row keeps its opening facts and stays open.
    if (!facts) continue;
    const patch = patchFromOutcomeFacts(body);
    if (!patch) continue;
    plans.push({ worker_id: workerId, facts, generation: _intOrNull(body.generation), patch });
  }

  if (plans.length) {
    const applied = await applyPatches(plans);
    if (applied && typeof applied === 'object') {
      summary.changed += Number(applied.changed) || 0;
      summary.closed += Number(applied.closed) || 0;
      for (const [label, count] of Object.entries(applied.labels || {})) {
        summary.labels[label] = (summary.labels[label] || 0) + (Number(count) || 0);
      }
    }
  }
  return summary;
}

// NOTE: there is deliberately NO in-process `refreshDelegateFacts(d, ...)` here.
// That helper reached the store (`./store`'s `delegateFactCandidates` / `applyDelegateFacts`) from
// THIS module, which put store.js — a raw-SQL writer — into the module set a scheduler worker job
// statically requires (tests/worker-job-direct-write-gate.test.js resolves the entry's requires one
// level transitively). The brain-holding caller that helper existed for is gone: production runs the
// two halves on opposite sides of the owner boundary via `runDelegateFactsRefresh` (the daemon-side
// scheduler job reads the candidates and applies the patches through `brainWrite`), and the
// candidates/patch helpers live in store.js beside the rows they touch. Callers that need the
// in-process shape compose it themselves:
//
//   runDelegateFactsRefresh({
//     candidates: store.delegateFactCandidates(d, { sinceDays, limit }),
//     fetchFacts,
//     applyPatches: (plans) => store.applyDelegateFacts(d, { patches: plans }),
//   })

module.exports = {
  DEFAULT_LIMIT,
  DEFAULT_SINCE_DAYS,
  ctmFactsFetcher,
  patchFromOutcomeFacts,
  runDelegateFactsRefresh,
  terminalFactsFromOutcomeFacts,
};
