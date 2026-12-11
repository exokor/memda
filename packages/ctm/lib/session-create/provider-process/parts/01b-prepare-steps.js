'use strict';
// Two self-contained steps of `prepareProviderSession`, moved
// here verbatim so that function is back under its function-size budget (tools/file-size-lint.js).
// Behaviour, ordering, refusal semantics and every `[resume-prep]` mark are exactly the inline form's
// — the only change is WHERE the code lives.
//
// This is a plain module, not a provider-process part: it is required by `01-read-codex.js` like that
// file's other siblings and holds no state of its own. It is deliberately NOT listed in the split plan,
// so the logical-source composition (`tools/logical-source.js`) sees the entry file exactly as before.

const queueSessionPolicy = require('../../../queue-session-policy');

/**
 * Queue-policy admission: `prepareAttempt` then `prepareLaunch`, in that order, with the two marks the
 * `[resume-prep]` line reports as `queueAttemptMs` / `queueLaunchMs`. Returns the attempt receipt —
 * the caller's supersede check needs it, and so does `abandonAttempt` on the superseded path.
 *
 * @param {{id: string, modelProcessGeneration: number, ptyStartupAttempt: unknown, state: object,
 *          dbModule: object, getDeps: () => object, prepTiming: null | {mark: (f: string) => unknown}}} input
 */
async function prepareQueueSteps({ id, modelProcessGeneration, ptyStartupAttempt, state, dbModule, getDeps, prepTiming }) {
  const queueReceipt = await queueSessionPolicy.prepareAttempt({ sessionId: id,
    generation: modelProcessGeneration, attempt: ptyStartupAttempt, db: dbModule });
  prepTiming?.mark('queueAttemptMs');
  await queueSessionPolicy.prepareLaunch(queueReceipt, state, { ...(0, getDeps)() });
  prepTiming?.mark('queueLaunchMs');
  return queueReceipt;
}

/**
 * The private source-recovery environment's owner check: a restore may only carry the environment back
 * when it is the SAME session, agent, provider thread, model and route it was captured from (`false`
 * here means "keep going"); any mismatch records `source-recovery-environment-rejected` and makes the
 * caller refuse with its own `{ handled: false, providerState: null }`, exactly as before.
 *
 * @returns {boolean} true when the caller must bail out of the prep chain
 */
function sourceRecoveryRejectsRestore({ sourceRecoveryEnvironment, msg, id, createAgentType, resolvedProviderThreadId, recordSessionDiagnostic }) {
  const providerThreadId = resolvedProviderThreadId || '';
  const routeId = msg._launchLeadRoute?.routeId || null;
  const mismatched = !msg._isRestore || msg._leadModelTransition
    || sourceRecoveryEnvironment.ctmSessionId !== id
    || sourceRecoveryEnvironment.agent !== createAgentType
    || (sourceRecoveryEnvironment.providerThreadId !== providerThreadId && !(sourceRecoveryEnvironment.freshRelaunch === true && providerThreadId === ''))
    || sourceRecoveryEnvironment.modelId !== String(msg._launchModelOverride || '')
    || sourceRecoveryEnvironment.routeId !== routeId;
  if (!mismatched) return false;
  recordSessionDiagnostic?.(id, 'source-recovery-environment-rejected', { reason: 'source_owner_mismatch' });
  return true;
}

/**
 * The restore-time model-pin
 * backfill, moved here VERBATIM from `prepareProviderSession` (precedent
 * above: it keeps that function under its function-size budget). The guard, the order and the
 * `pinBackfillMs` mark are exactly the inline form's — the only change is WHERE the code lives and
 * that `backfillLeadModelPin` (the caller's `S.backfillLeadModelPin`, which tests stub) and the
 * caller's own `explicitClaudeSessionId` helper are passed in rather than reached through `S`.
 *
 * A native Claude LEAD restoring with NO pin row chose its model before the pin writers existed, so
 * nothing will ever write one: rebuild it once, from the CLI's own `/model` confirmation in the
 * transcript, by INSERT-IF-ABSENT only — the caller's sync replay then reads the row and adds
 * `--model <pin>`. It never throws and never blocks the launch; a row of any value skips it with no
 * I/O. (The recorded no-echo scan offset rides the same call, beside the pin row.)
 *
 * @returns {boolean} true when the backfill ran (the caller needs nothing from it; the mark is taken here)
 */
async function runLeadModelPinBackfill({ msg, leadRoute, createAgentType, id, preparedLaunchPlan, claudeResumeId,
  args, transitionSignal, signal, dbModule, insertLeadModelPinIfAbsent, prepTiming, backfillLeadModelPin,
  explicitClaudeSessionId, recordSessionDiagnostic }) {
  if (!(msg._isRestore === true && msg.agentRole !== 'worker' && createAgentType === 'claude'
      && !leadRoute && !msg._launchModelOverride)) return false;
  await backfillLeadModelPin({
    ctmSessionId: id,
    transcriptPath: preparedLaunchPlan?.resume?.preflight?.transcriptPath || '',
    providerSessionId: claudeResumeId || explicitClaudeSessionId(args) || '',
    signal: transitionSignal || signal || null,
    readPin: (sid) => (typeof dbModule?.getSessionLeadModel === 'function' ? dbModule.getSessionLeadModel(sid) : null),
    insertPinIfAbsent: insertLeadModelPinIfAbsent || (async () => 0),
    // The recorded no-echo
    // scan offset, beside the pin row and through the same DB module. Absent surface (a test double,
    // or a checkout before the table exists) means "no record" — the scan starts at EOF as today.
    readScan: (sid) => (typeof dbModule?.getLeadModelPinScan === 'function' ? dbModule.getLeadModelPinScan(sid) : null),
    // The ternary form returned the owner promise but the static owner-safety scan
    // (tests-integration/main-write-owner-migration.test.js) only sees a disposition on the
    // call's own line; a block with an explicit `return` keeps the awaited promise (the
    // backfill awaits recordScan) and stays inside the owner-safe zone.
    recordScan: (input) => {
      if (typeof dbModule?.recordLeadModelPinScan !== 'function') return undefined;
      return dbModule.recordLeadModelPinScan(input);
    },
    diagnostic: (event, details) => recordSessionDiagnostic?.(id, event, details),
  });
  prepTiming?.mark('pinBackfillMs');
  return true;
}

exports.prepareQueueSteps = prepareQueueSteps;
exports.sourceRecoveryRejectsRestore = sourceRecoveryRejectsRestore;
exports.runLeadModelPinBackfill = runLeadModelPinBackfill;
