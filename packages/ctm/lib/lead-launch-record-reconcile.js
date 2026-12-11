'use strict';

/*
 * After each
 * durably committed `completed-turn` observation of a CLAUDE owner, and only when no lead-model switch
 * is pending for that session, the durable launch record (`session_lead_route` / `session_lead_token`
 * and `session_lead_effort`) is reconciled to what the LIVE process actually ran.
 *
 * Why: the launcher reads those rows on EVERY launch — `session_lead_route` at
 * lib/session-create/provider-process.js:341 (becomes `--model` + the route token env) and
 * `session_lead_effort` at :919 (becomes `--effort`). A native `/model` + `/effort` in the TUI, or a
 * CTM switch that failed while its target kept serving turns (a session whose durable row still named
 * a stale route while the process ran another), used to survive until the next
 * CTM restart relaunched onto the stale row. Nothing compared the rows with what ran; this module
 * does, at the one place every committed turn already passes through
 * (lib/coding-session-model-runtime.js `applyResultLocked`, next to `launchModelPin.observeServed`).
 *
 * "native vs routed" comes from the PROCESS, never from the durable row. `input.processRoute` is
 * the caller's per-launch PROJECTION of the live session object (`session.lead_route`, built fresh on
 * every launch). `null` is explicitly native; `undefined` is unknown (the caller could not tie the
 * session object to this owner generation), which skips the route rule while the effort rule still
 * applies. `owner.routeId` is deliberately NOT used: it falls back to the durable row
 * (lib/coding-session-model-runtime.js:73), so a stale row would confirm itself.
 *
 * `input.processStartedAtMs` is the LIVE process's spawn stamp (`session._ptySpawnedAt`,
 * lib/session-create/provider-process.js:1209) and it guards the EFFORT rule only: a committed
 * `completed-turn` can describe an OLDER turn than the process that just started — after a relaunch,
 * the transcript's last turn (written by the PREVIOUS process) is committed to the new owner's ledger
 * before the new process has answered anything. Copying that turn's effort onto the new process is
 * exactly the effort defect (an old Opus/medium turn bound to a DeepSeek/xhigh process). The route rule
 * needs no such guard: when the live process is native, its row is stale whichever turn we look at.
 *
 * The deps are INJECTED, not imported (no cycle): the two reads are the caller's db module, the two
 * writes go through the same DB-owner `runDbMutation` ops the neighbouring launch-model pin uses,
 * `hasPendingSwitch` is the lead-model switch controller and `diagnostic` is the caller's
 * session-diagnostic sink. This module writes NOTHING else: never `startup_tasks.model_id`, never
 * `session_model_intent` (neither reaches argv).
 *
 * Synchronous and never throwing: it runs inside the apply loop's commit branch, where an exception
 * would abort the page. Every dep call is wrapped; a failure is REPORTED through `diagnostic` as
 * `lead-launch-record-reconcile-failed` and the remaining rules still run. A returned Promise's
 * rejection is caught the same way (the write is fire-and-forget — reconcile never awaits).
 */

const RECONCILE_FAILED = 'lead-launch-record-reconcile-failed';
const RECONCILED = 'lead-launch-record-reconciled';
const ROUTE_DELETED = 'route_deleted';
const EFFORT_SET = 'effort_set';
// The stored agent column is part of the effort row's key, and the rule is Claude-only.
const CLAUDE_AGENT = 'claude';

function cleanError(error) { return String((error && error.message) || error || 'unknown error').slice(0, 200); }

// The observed effort is compared lower-cased and trimmed; a missing, blank or non-string value is the
// empty string, which means "this turn did not report an effort" and never a write.
function observedEffort(observation) {
  const raw = observation && observation.effort;
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/*
 * The ROW's process generation, or null when it carries none. A non-integer, a negative or a
 * non-numeric string name no process, so the row cannot be proven to belong to a live generation.
 */
function rowGeneration(row) {
  const raw = row && row.process_generation;
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  if (typeof raw === 'string' && /^(0|[1-9][0-9]*)$/.test(raw)) {
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/*
 * The route rule, as a pure predicate: a row is stale (and so is DELETED) when it records no
 * generation — an older writer that never stamped one — or a generation OLDER than the process that
 * served this turn. A row written for this or a NEWER process is never touched: it describes this
 * process, or one that replaced it.
 */
function routeRowIsStale(row, processGeneration) {
  if (!Number.isSafeInteger(processGeneration) || processGeneration < 0) return false;
  const generation = rowGeneration(row);
  return generation === null || generation < processGeneration;
}

/*
 * The effort rule's own guard: only a turn observed AT OR AFTER this process spawned may speak
 * for the effort row. A caller that cannot say when the process started (a non-finite stamp, e.g. a
 * session object it could not tie to a spawn) makes the claim unprovable, so the rule is skipped —
 * unlike the route rule, whose native case is safe under any turn. A missing/unparseable
 * `observedAtMs` is NaN and so fails the comparison: no proof, no write.
 */
function turnBelongsToProcess(input, observation) {
  if (!Number.isFinite(input.processStartedAtMs)) return false;
  return Number(observation && observation.observedAtMs) >= input.processStartedAtMs;
}

/*
 * MIRROR of the runtime's `safeGenerationValue` (lib/coding-session-model-runtime.js:44-49) — copied
 * verbatim, comment included, because this module owns the projection and the runtime may not grow.
 * Read that function before changing either; `0` is legitimate, a missing/non-numeric value is NO
 * generation (and so not comparable).
 */
function safeGenerationValue(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
  const generation = Number(value);
  return Number.isSafeInteger(generation) ? generation : null;
}

/*
 * "native vs routed" comes from the PROCESS, never from the durable row. This is the live session's
 * own per-launch PROJECTION (`session.lead_route`, built fresh on every launch): the route object, or
 * `null` when the session is explicitly native. `undefined` = this session object could not be tied to
 * the owner generation at all, which skips the route rule while the effort rule still applies.
 * `owner.routeId` is deliberately NOT used — it falls back to the durable row
 * (coding-session-model-runtime.js:73), so a stale row would confirm itself.
 */
function liveProcessRoute(session, owner) {
  return safeGenerationValue(session?._modelProcessGeneration) === owner.processGeneration
    ? (session?.lead_route || null)
    : undefined;
}

function createLeadLaunchRecordReconciler(deps = {}) {
  function report(id, error) {
    try { deps.diagnostic(id, RECONCILE_FAILED, { message: cleanError(error) }); }
    catch { /* expected: the diagnostic sink is the last resort — a throwing sink must not escape reconcile */ }
  }

  // A wrapped READ: a throwing store is REPORTED and reads as "no row", so the other rule still runs.
  function read(id, fn) {
    try { return { ok: true, value: fn() }; }
    catch (error) { report(id, error); return { ok: false, value: null }; }
  }

  // A wrapped WRITE: a synchronous throw is REPORTED and answers false (the action did not happen); a
  // returned Promise is fire-and-forget, with its rejection reported through the same diagnostic.
  function write(id, fn) {
    try {
      const result = fn();
      if (result && typeof result.then === 'function') result.then(undefined, (error) => report(id, error));
      return true;
    } catch (error) { report(id, error); return false; }
  }

  function diagnostic(id, code, detail) {
    try { deps.diagnostic(id, code, detail); }
    catch (error) { report(id, error); }
  }

  function skip(reason) { return { changed: false, actions: [], skipped: reason }; }

  function reconcile(input) {
    if (!input || typeof input !== 'object') return skip('not_claude');
    const id = String(input.ctmSessionId || '');
    // This is Claude-only: the effort row and the route row are the Claude launcher's argv.
    if (input.agentType !== CLAUDE_AGENT) return skip('not_claude');
    const observation = input.observation;
    if (!observation || observation.kind !== 'completed-turn') return skip('not_completed_turn');
    /*
     * A switch in flight owns the record until it settles. When the query itself fails we cannot prove
     * no switch is pending, so the conservative answer is "pending" (skip) rather than write over a
     * live transition; the failure is already reported by `read`.
     */
    const pending = read(id, () => deps.hasPendingSwitch(id));
    if (!pending.ok || pending.value === true) return skip('switch_pending');

    const actions = [];
    // Route rule — only when the caller PROVED this process is native (`null`; `undefined` is unknown).
    if (input.processRoute === null) {
      const row = read(id, () => deps.getSessionLeadRoute(id));
      if (row.ok && row.value && routeRowIsStale(row.value, input.processGeneration)) {
        if (write(id, () => deps.deleteLeadRoute(id))) actions.push(ROUTE_DELETED);
      }
    }
    /*
     * Effort rule — a MISSING row stays missing: the CLI's own default/saved level owns that case, and
     * writing one would turn a save into a `--effort` flag the user never asked for. An observed effort
     * that differs from an EXISTING row is the user's newer in-session `/effort` — but
     * only while the turn is one THIS process could have served (`turnBelongsToProcess`); a
     * replayed older turn is silently skipped and contributes no action.
     */
    const effort = observedEffort(observation);
    if (effort && turnBelongsToProcess(input, observation)) {
      const row = read(id, () => deps.getSessionLeadEffort(id));
      const rowEffort = row.ok && row.value && typeof row.value.effort === 'string' ? row.value.effort : '';
      if (row.ok && row.value && rowEffort !== effort) {
        if (write(id, () => deps.setSessionLeadEffort(id, CLAUDE_AGENT, effort))) actions.push(EFFORT_SET);
      }
    }

    if (!actions.length) return skip('no_drift');
    diagnostic(id, RECONCILED, { actions, processGeneration: input.processGeneration, model: observation.value });
    return { changed: true, actions };
  }

  /*
   * The call site's entry point. Both values the runtime must NOT compute for itself are derived
   * here — the process route (`liveProcessRoute`) and the spawn stamp (`session._ptySpawnedAt`) —
   * so the commit branch stays a single statement and a second caller cannot forget the timing rule. Never
   * throws: `liveProcessRoute` reads `owner.processGeneration`, so a malformed owner would throw OUTSIDE
   * the per-dep wrappers, which is exactly what this catch is for. A failure is REPORTED and the turn is
   * otherwise ignored.
   */
  function reconcileTurn(session, owner, observation) {
    const id = String((owner && owner.ctmSessionId) || '');
    try {
      return reconcile({
        ctmSessionId: id,
        agentType: owner && owner.agentType,
        processGeneration: owner && owner.processGeneration,
        processRoute: liveProcessRoute(session, owner),
        processStartedAtMs: Number(session?._ptySpawnedAt) || null,
        observation,
      });
    } catch (error) {
      report(id, error);
      return { changed: false, actions: [], skipped: 'reconcile_failed' };
    }
  }

  return { reconcile, reconcileTurn };
}

module.exports = { createLeadLaunchRecordReconciler, liveProcessRoute };
