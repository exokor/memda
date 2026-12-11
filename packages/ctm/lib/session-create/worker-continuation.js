'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const admissionDefault = require('../worker-admission');
const { restoreSucceeded } = require('../resume-rung-enrich');
const transcriptRetention = require('../transcript-retention-check');
const transcriptSource = require('../transcript-source');
// The derived-transcript-path helper and its verifier (see the preflight at the
// transcript link below). serverConfig is the same live-read env seam production uses for the
// Claude config dir (server.js:6743 getClaudeConfigDir).
const serverConfig = require('../server-config');
const { deriveClaudeTranscriptPath } = require('../resume-cwd');
const { verifyClaudeTranscriptAt } = require('../transcript-link');
const { isColdDeferredSession, isWorkerProcessRunning, notifyWorkerGeneration, whenProcessExited } = require('./worker-observability');
// A resume may
// RE-ISSUE the worker's write scope, and it passes exactly the brief's gates -- normalizeOwnedPathList
// and findScopeOverlap are the manifest parser's own helpers, never a second rule set.
const { budgetSentence, normalizeOwnedPathList, findScopeOverlap } = require('./worker-brief');
const { attachProgressGuard } = require('./worker-progress-guard');
const execProfile = require('./worker-exec-profile');
const { LEGACY_LEASE_CEILING, LEASE_CEILING, TASK_LEASE_CEILING_MAX } = require('../model-proxy/request-budget');
const { readTaskLedger } = require('../model-proxy/request-budget-store');
const { isProxiedRecipe } = require('./worker-budget-setup');
const { removeTerminalSentinel, leaseHeadroom } = require('./worker-ledger');
const { checkCallerAuthority, READ_ONLY_LEAD_MESSAGE } = require('./worker-launch-sandbox');
// Resume resolves the caller through the same
// resolver as the create path -- today's CTM resolver first, then an ext: id -- and re-verifies the
// ext: caller's evidence (requireEvidence) so a dead pid is refused `external_evidence_unverified`.
const { resolveDelegateLead } = require('./external-lead');
const { nextStepFor } = require('../worker-failure-classify');
// buildWorkerPrompt is the ONE initial-worker prompt builder; a resume reuses it rather
// than restating its role/scope/report sentences.
const { claudeCliVersion, buildWorkerPrompt } = require('../create/resolve-launch-params');
// The one catalog decision/writer, shared with the create path (delegate-worker.js).
const { writeRoutedCodexCatalogIfNeeded } = require('../codex-worker-model-catalog');
// The SAME card check the
// create path runs -- a resume carrying a `task` validates it against the worker's stored
// profile before any side effect, and stores the normalised card under runtime_json.resumeTask.
const { checkTaskCard } = require('./task-card');
// A resumed `browser: true` worker keeps the ctm-chrome mount.
const { resolveResumedWorkerChromeMount } = require('../chrome-door/lead-mount');
// The bounded resume wait is the kill
// timeout plus a margin, and it is derived from the ONE existing literal -- never a second one.
const { DEFAULT_KILL_TIMEOUT_MS } = require('../session-host-helpers');

const CLIENT_MESSAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const MAX_CORRECTION_BYTES = 64 * 1024;
const RECEIPT_LIMIT = 32;
// How long a resume may wait on an exit already under way (a stop the manager itself asked
// for: 3000 ms kill timeout + 2000 ms margin). A resume that exhausts it returns today's worker_busy.
const RESUME_EXIT_WAIT_MS = DEFAULT_KILL_TIMEOUT_MS + 2000;
const locks = new Map();

// The lead's own tool-call id, as CTM persists
// it on a launch receipt (`delegationInvocations[0].callerToolUseId` / a continuation's
// `callerToolUseId`). The value arrives from the Memda proxy (an MCP `_meta` call id), so it
// is untrusted text: a string, trimmed, 1..200 characters of the id alphabet, nothing else.
// Anything else is null -- the field keeps the shape it has always had (present, nullable).
// Defined here (and exported) because delegate-worker.js already requires this module: a
// definition in delegate-worker.js would close a require cycle.
const CALLER_TOOL_USE_ID_RE = /^[A-Za-z0-9_.:-]+$/;
const CALLER_TOOL_USE_ID_MAX = 200;

function validCallerToolUseId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > CALLER_TOOL_USE_ID_MAX) return null;
  return CALLER_TOOL_USE_ID_RE.test(trimmed) ? trimmed : null;
}

function parseJson(value, fallback = null) {
  try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback; }
  catch { return fallback; }
}

function blocked(code, message, extra = {}) {
  return { accepted: false, code, status: 'blocked', message, ...extra };
}

function receiptResult(id, receipt) {
  if (receipt.state === 'blocked') {
    return blocked(receipt.code || 'worker_resume_failed', receipt.message || 'Worker continuation was blocked.', {
      ctm_session_id: id, generation: receipt.generation, retryable: receipt.retryable === true,
    });
  }
  if (!['process_started', 'agent_consumed', 'terminal'].includes(receipt.state)) {
    return blocked('worker_continuation_indeterminate', 'A prior continuation has an incomplete receipt; check worker status before retrying.', {
      ctm_session_id: id,
      generation: receipt.generation,
      retryable: false,
      indeterminate: true,
    });
  }
  return {
    accepted: true,
    code: '',
    status: receipt.state === 'terminal' ? 'exited' : 'starting',
    ctm_session_id: id,
    generation: receipt.generation,
    agent_consumed: receipt.agentConsumed === true,
    delegation_invocation_id: receipt.delegationInvocationId || null,
    client_message_id: receipt.clientMessageId || null,
    worker_provider_turn_id: receipt.workerProviderTurnId || null,
    ...(receipt.workerProfile ? { worker_profile: receipt.workerProfile } : {}),
    ...(Object.hasOwn(receipt, 'capabilityRevision') ? { capability_revision: receipt.capabilityRevision || null } : {}),
    // An idempotent replay answers the same effective scope the generation started with.
    ...(Object.hasOwn(receipt, 'ownedPaths') ? { owned_paths: receipt.ownedPaths, owned_paths_changed: receipt.ownedPathsChanged === true } : {}),
    ...(Object.hasOwn(receipt, 'requestBudget') ? { request_budget: receipt.requestBudget } : {}),
  };
}

function _receipts(runtime) {
  return Array.isArray(runtime && runtime.continuations) ? runtime.continuations.filter((item) => item && typeof item === 'object') : [];
}

function _delegationInvocations(runtime, workerSessionId, maxGeneration) {
  const receipts = Array.isArray(runtime && runtime.delegationInvocations) ? runtime.delegationInvocations : [];
  const byGeneration = new Map();
  const ambiguous = new Set();
  for (const receipt of receipts) {
    const generation = Number(receipt?.workerGeneration || receipt?.generation);
    const invocationId = receipt?.delegationInvocationId;
    if (receipt?.workerSessionId !== workerSessionId || !Number.isSafeInteger(generation) || generation < 1
      || generation > maxGeneration || typeof invocationId !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(invocationId)) continue;
    if (ambiguous.has(generation)) continue;
    const prior = byGeneration.get(generation);
    if (prior && prior.delegationInvocationId !== invocationId) {
      byGeneration.delete(generation);
      ambiguous.add(generation);
      continue;
    }
    byGeneration.set(generation, { ...receipt, workerGeneration: generation });
  }
  return [...byGeneration.values()].sort((a, b) => a.workerGeneration - b.workerGeneration).slice(-32);
}

// The stored
// named-MCP resolution for one resumed generation. Extracted VERBATIM from `_resume`
// (lint/function-size-baseline.json baselines `createWorkerContinuation>_resume`), so the resume's
// chrome-door mount costs that function nothing.
async function _resumeMcpServers({ recipe, deps, helpers }) {
  const names = Array.isArray(recipe.mcpServerNames) ? recipe.mcpServerNames : [];
  if (!names.length) return {};
  const mcp = await helpers.resolveNamedMcpServers(names, { cwd: recipe.cwd, homedir: deps.homedir });
  if (mcp.missing.length) throw Object.assign(new Error(`stored MCP server(s) are no longer available: ${mcp.missing.join(', ')}`), { code: 'worker_recipe_missing' });
  return mcp.mcpServers;
}

function _writeRuntime(db, id, runtime) {
  const updated = db.updateWorkerSession(id, { runtime_json: JSON.stringify(runtime) });
  if (updated === false) throw new Error('worker runtime update was not persisted');
  return updated;
}

// The SAME helper the create path uses decides and rewrites this generation's per-worker Codex
// catalog (flag 'w' -- a resume refreshes it), so create and resume cannot drift; `harness` is
// derived exactly as the surrounding code derives it. Returns null on every non-chat-translate
// lane. An unknown deployment context keeps `model_context_unknown`, which the resume caller
// (lib/api/sessions/parts/01-functions.js) maps to 409 like every other blocked continuation;
// every other catalog-write failure stays `session_setup_failed`.
async function _writeWorkerCatalog({ harness, resolved, reportPath }) {
  try {
    return await writeRoutedCodexCatalogIfNeeded({ harness, resolved, reportPath });
  } catch (error) {
    throw Object.assign(
      new Error(`could not write codex worker model catalog: ${error.message}`),
      { code: error && error.code === 'model_context_unknown' ? 'model_context_unknown' : 'session_setup_failed' },
    );
  }
}

// Every `worker_sessions` write of ONE resume waits out a
// busy SQLite write lock with a bounded, non-blocking retry. On the CTM main thread the write lock
// is fail-fast (timeout 0), so a write that lands while the DB-owner worker thread holds the core
// lock throws at once with one of these codes. The main thread must never block: the wait is an
// awaited `setTimeout`, never a busy-wait or `Atomics.wait`.
const RESUME_WRITE_BUSY_BUDGET_MS = 6000; // above the largest owner-thread core hold observed; leaves room inside the 30000 ms deadline Memda gives the CTM resume call.
const RESUME_WRITE_BUSY_DELAYS_MS = [50, 100, 200, 400, 800]; // the last value repeats
const RESUME_WRITE_BUSY_CODES = new Set(['SQLITE_WRITE_LOCK_BUSY', 'SQLITE_BUSY', 'SQLITE_LOCKED']);

function _sleepMs(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function _isBusyWriteError(error) {
  return !!error && RESUME_WRITE_BUSY_CODES.has(String(error.code || ''));
}

// one instance per resume call; the budget is shared by every write of that resume
function _createBusyWriteRetry({ budgetMs = RESUME_WRITE_BUSY_BUDGET_MS, sleep = _sleepMs, now = Date.now } = {}) {
  const startedAt = now();
  let attempt = 0;
  return async function writeThroughBusy(write) {
    for (;;) {
      try {
        return write();
      } catch (error) {
        if (!_isBusyWriteError(error)) throw error; // RETHROW: a non-busy write failure is the caller's own error
        const remaining = budgetMs - (now() - startedAt);
        if (remaining <= 0) throw error; // RETHROW: the budget is spent; the LAST busy error is the answer
        const step = RESUME_WRITE_BUSY_DELAYS_MS[Math.min(attempt, RESUME_WRITE_BUSY_DELAYS_MS.length - 1)];
        attempt += 1;
        await sleep(Math.min(step, remaining)); // clipped to the remaining budget; awaited, never blocking
      }
    }
  };
}

// The refusal when the first receipt write still fails. Callers key on the code; the busy case
// names the real cause (and how long to wait) instead of a bare retryable refusal. Only the error
// CODE is ever logged -- never the message text, a row value or a path.
function _resumeWriteRefusal(id, error) {
  const busy = _isBusyWriteError(error);
  const cause = busy ? String(error.code) : String((error && error.code) || 'write_failed').slice(0, 48);
  console.warn(`[delegate-worker] resume receipt write failed (${cause})`);
  const message = busy
    ? `The CTM database was busy for ${Math.round(RESUME_WRITE_BUSY_BUDGET_MS / 1000)} s and the resume was not recorded. Nothing changed: the worker is still finished and can be resumed. Try again.`
    : 'Could not persist the continuation receipt.';
  return blocked('worker_state_unavailable', message, {
    ctm_session_id: id, retryable: true, cause, ...(busy ? { retry_after_ms: 5000 } : {}),
  });
}

function _validRecipe(row) {
  const recipe = parseJson(row && row.launch_json);
  if (!recipe || typeof recipe.cwd !== 'string' || !recipe.cwd || typeof (recipe.renderedBriefPath || recipe.briefPath) !== 'string' || !(recipe.renderedBriefPath || recipe.briefPath)) return null;
  const agent = String(row.agent || recipe.agent || '');
  const route = String(row.route_alias || recipe.route || '');
  const model = String(row.model || recipe.model || '');
  if (!['claude', 'codex', 'dsh'].includes(agent) || !route || !model) return null;
  if (recipe.route && recipe.route !== route) return null;
  if (recipe.model && recipe.model !== model) return null;
  return { ...recipe, briefPath: recipe.renderedBriefPath || recipe.briefPath, agent, route, model };
}

function _safeFailure(result) {
  const failure = result && result.failure;
  if (!failure || typeof failure !== 'object') return null;
  const out = {};
  for (const key of ['class', 'code', 'http_status', 'retry_after_ms', 'message']) {
    if (failure[key] === null || ['string', 'number'].includes(typeof failure[key])) out[key] = failure[key];
  }
  return out;
}

// ── The stricter-posture order ──
// A resumed worker's sandbox is never looser than either its stored recipe or its live
// caller. Total order (lower = stricter):
//   read-only(0) < workspace-write/off(1) < workspace-write/on(2) < danger-full-access = none(3)
// A null/non-object loses to any object; on a tie `a` is kept; when BOTH are
// workspace-write with network on, the result's allowedDomains is the intersection when
// both lists are arrays (else the non-null one, else null). An unrecognized sandbox value
// ranks strictest (0) so it can never be dropped by a looser peer -- fail toward
// confinement, never toward escape.
const _POSTURE_STRICTEST = 0;

function _postureRank(posture) {
  if (!posture || typeof posture !== 'object') return -1;
  switch (String(posture.sandbox || '')) {
    case 'read-only': return _POSTURE_STRICTEST;
    case 'workspace-write': return posture.network === 'on' ? 2 : 1;
    case 'danger-full-access':
    case 'none': return 3;
    default: return _POSTURE_STRICTEST;
  }
}

function _intersectAllowedDomains(aDomains, bDomains) {
  const aList = Array.isArray(aDomains) ? aDomains : null;
  const bList = Array.isArray(bDomains) ? bDomains : null;
  if (aList && bList) return aList.filter((domain) => bList.includes(domain));
  return aList || bList || null;
}

/** Pure: the stricter of two lead postures under the total order. `a` wins ties. */
function stricterPosture(a, b) {
  const aObj = a && typeof a === 'object' ? a : null;
  const bObj = b && typeof b === 'object' ? b : null;
  if (!aObj) return bObj;
  if (!bObj) return aObj;
  const rankA = _postureRank(aObj);
  const rankB = _postureRank(bObj);
  if (rankA < rankB) return aObj;
  if (rankB < rankA) return bObj;
  if (rankA === 2) return { ...aObj, allowedDomains: _intersectAllowedDomains(aObj.allowedDomains, bObj.allowedDomains) };
  return aObj;
}

// Generations 2+ cannot re-read an edited brief, so the extended budget rides on the resume prompt.
// The sentence names the task's lease/ceiling/used numbers (defaults for a proxyless resume).
// `reviewShell` is the re-derived review decision (the SAME
// object the launch takes) so a warm-resumed reviewer's shell sentence matches its argv. Absent/null
// for every non-review worker, where budgetSentence never reads it -- the output stays byte-identical.
function _resumeBudgetSuffix(recipe, task, reviewShell) {
  const values = recipe.executionProfile && recipe.executionProfile.values;
  const sentence = budgetSentence({ proxied: isProxiedRecipe(recipe), values: { ...values, maxTurns: values?.maxTurns ?? (recipe.agent === 'codex' ? undefined : recipe.maxTurns) }, profile: recipe.workerProfile, ...(task ? { task } : {}), reviewShell });
  return sentence ? ` ${sentence}` : '';
}

async function archiveWorkerGenerationArtifacts(reportPath, lastMessagePath, id, generation, archived) {
  for (const artifactPath of [reportPath, lastMessagePath]) {
    try {
      await fs.promises.access(artifactPath, fs.constants.F_OK);
      const ext = artifactPath === lastMessagePath ? `.g${Number(generation) || 1}.last.md` : `.g${Number(generation) || 1}.md`;
      const archivePath = path.join(path.dirname(artifactPath), `${id}${ext}`);
      await fs.promises.rename(artifactPath, archivePath);
      archived.push({ path: artifactPath, archivePath });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

/**
 * `continuation` names the
 * KIND of resume. Today there is exactly one -- 're_review', the warm final-review re-review, which
 * replaces the "Apply this correction:" element with the final-review text. It belongs to the review profile
 * alone, and an unknown value is refused HERE, before any state read, receipt or lock: a refused resume
 * starts nothing.
 *
 * `rowProfile` is the profile the WORKER ROW records (only `_resume` knows it, after the policy read);
 * the caller-side check uses `workerProfile` (what this request DECLARES). Both must be 'review' -- a
 * caller that omits `workerProfile` cannot smuggle the review prompt onto an implementation worker.
 *
 * @returns {{code:string, message:string}|null} the refusal to hand `blocked(...)`, or null when accepted.
 */
function continuationRefusal({ continuation, workerProfile, rowProfile, reviewContinuation, finalReviewId }) {
  if (continuation !== undefined && continuation !== 're_review') {
    return { code: 'continuation_invalid', message: 'continuation must be "re_review" when supplied.' };
  }
  if (continuation === 're_review' && workerProfile !== undefined && workerProfile !== 'review') {
    return { code: 'worker_profile_invalid', message: 'continuation "re_review" is only valid for the review profile.' };
  }
  if (continuation === 're_review' && rowProfile !== undefined && rowProfile !== 'review') {
    return { code: 'worker_profile_invalid', message: 'continuation "re_review" is only valid for the review profile.' };
  }
  if (continuation === 're_review' && (!reviewContinuation || typeof reviewContinuation !== 'object' || Array.isArray(reviewContinuation))) {
    return { code: 'review_continuation_required', message: 'continuation "re_review" requires a reviewContinuation object.' };
  }
  if (finalReviewId !== undefined && (typeof finalReviewId !== 'string' || !finalReviewId.trim())) {
    return { code: 'final_review_id_required', message: 'finalReviewId must be a non-empty string when supplied.' };
  }
  return null;
}

/**
 * This turn's continuation element -- the ONLY element a `'re_review'` resume
 * changes. A re-review renders the final-review text (the round, the NEW diff path, merge-base..head, the delta
 * path); every other resume carries the verbatim correction, exactly as before.
 */
function correctionElement({ continuation, reviewContinuation, message }) {
  return continuation === 're_review'
    ? require('../lane-trial/checkpoint-brief').renderReReviewContinuation(reviewContinuation)
    : `Apply this correction: ${message}`;
}

/**
 * The resumed generation's prompt: the immutable-brief line, the ONE `buildWorkerPrompt` set (the same
 * current role/scope/report instructions the create path mints), and this turn's continuation element.
 * Identical for both harnesses: nothing here branches on agent or harness.
 */
// Resume parity: a warm resume
// re-derives the review read-only-shell decision with the SAME function the cold launch uses
// (helpers.reviewShellFor is 01-read-worker.js's _reviewShellFor: probe, git common dir, tmp root), so
// generation N gets exactly generation 1's grant -- or none, when the probe now refuses. It returns
// null for every non-claude or non-review worker; an absent helper also yields null (fail-closed).
// The caller passes `reviewShell`/`gitCommonDir` to the launch and the brief sentence, and records
// `result` on the resume receipt as `review_shell`, the cold delegate result's field name.
async function _resumeReviewShell(helpers, args) {
  return typeof helpers.reviewShellFor === 'function' ? await helpers.reviewShellFor(args) : null;
}

// The review
// worker's read-only-shell grant is PINNED at spawn. `_reviewShellFor` (01-read-worker.js) records
// its whole decision on the recipe (`reviewShell`: `{ reviewShell, gitCommonDir, result }`), so a
// warm resume reuses the SAME grant and the resume's tool block can never differ from the spawn's.
// The tool block depends only on `granted` and the launch env prefix only on `pathPrefix`; `reason`
// is a human label, so a re-labelled refusal is NOT a disagreement. Compare exactly those two.
function _reviewShellAgrees(recorded, live) {
  const norm = (v) => (v && typeof v === 'object'
    ? { granted: v.granted === true, pathPrefix: typeof v.pathPrefix === 'string' && v.pathPrefix ? v.pathPrefix : null }
    : null);
  return JSON.stringify(norm(recorded)) === JSON.stringify(norm(live));
}

// Reconcile the recorded grant against the live probe.
//   * no recorded grant on the recipe (pre-change rows) -> today's behaviour: use the probe, never refuse;
//   * a recorded grant -> reuse it VERBATIM (so the launch argv equals the spawn's), refusing
//     `review_shell_changed` when the live probe now disagrees.
// It returns `{ reviewShellInfo }` (the value the launch/brief/receipt use) or `{ refusal: true }`.
function _reconciledReviewShell(recipe, probeInfo) {
  if (!Object.hasOwn(recipe, 'reviewShell')) return { reviewShellInfo: probeInfo };
  const recorded = recipe.reviewShell && typeof recipe.reviewShell === 'object' ? recipe.reviewShell : null;
  const liveDecision = probeInfo && typeof probeInfo === 'object' ? probeInfo.reviewShell : null;
  if (!_reviewShellAgrees(recorded ? recorded.reviewShell : null, liveDecision)) return { refusal: true };
  return { reviewShellInfo: recorded };
}

// The resume's ONE review-shell step: probe once, then reconcile against the spawn-recorded grant.
// `_resume` folds this into a single call so its own body stays flat (file-size ratchet); the
// refusal shape is the same `{ refusal: true }`, which `_resume` turns into the 409
// `blocked('review_shell_changed', ...)`.
async function _pinnedReviewShell(helpers, recipe, launchRecipe, reportPath) {
  const probeInfo = await _resumeReviewShell(helpers, { agent: recipe.agent, workerProfile: recipe.workerProfile, cwd: launchRecipe.cwd, reportPath });
  return _reconciledReviewShell(recipe, probeInfo);
}

function resumePromptFor({ recipe, reportPath, profile, continuation, reviewContinuation, message }) {
  return [
    `Continue the task from the immutable brief at ${recipe.briefPath}.`,
    buildWorkerPrompt({ briefPath: recipe.briefPath, cwd: recipe.cwd, reportPath, profile }),
    correctionElement({ continuation, reviewContinuation, message }),
  ].join('\n\n');
}

/**
 * The review row THIS generation must settle. The terminal settle
 * (`delegate-worker/parts/02-retire-worker.js#_settleFinalReviewForWorker`) reads `finalReviewId` off the
 * launch record, so a resumed reviewer settles the NEW round's row -- never the row it replaced. The
 * SAME recipe object comes back when nothing changes (and when no id was supplied), so the
 * `effectiveRecipe !== recipe` launch_json gate below stays byte-identical for every other resume.
 */
function withFinalReviewId(recipe, finalReviewId) {
  if (finalReviewId === undefined) return recipe;
  if (String(recipe.finalReviewId || '') === String(finalReviewId)) return recipe;
  return { ...recipe, finalReviewId: String(finalReviewId) };
}

/** A stop record counts for the CURRENT generation only. Both writers stamp the row
 *  generation they stopped and neither is cleared by a resume, so a record left on the row by
 *  an earlier generation must not make a working generation N look like an exit in progress:
 *  `worker-stop.js:163,177` writes `runtime_json.leadStop` (`{type,kind,generation,mode,...}`) and
 *  `worker-budget-setup.js:43` copies the proxy's journal (`model-proxy/request-budget.js:409`,
 *  `generation: identity.generation`) into `runtime_json.requestBudget.stop`. The row's own reader
 *  scopes the same field the same way (`worker-budget-setup.js:106`).
 *  @param {object} record  a leadStop / requestBudget.stop record, or null
 *  @param {number} generation  the row generation the resume is acting on
 *  @returns {boolean} */
function stopForGeneration(record, generation) {
  return !!record && Number(record.generation) === generation;
}

/** An exit of this live process is already under way -- CTM or the proxy is ending it, its
 *  row is terminal, or its final provider turn ended with no background task left. Only then may a
 *  resume wait on the exit event instead of answering worker_busy at once.
 *  `liveSession._killReason` needs no generation scope: it is written only by `killSessionProcess`
 *  (`session-class.js:58`) and never cleared, but a resume destroys that very session object
 *  (`worker-continuation.js:992-993`, `deleteSession: true` -> `server/parts/08-get-headless.js:93`
 *  `S.sessions.delete`) before the next generation is created, so a new generation always reads a
 *  fresh object on which only its OWN kill can set it.
 *  @param {object} liveSession  the live session object from deps.getSession(id)
 *  @param {object} runtime      the parsed runtime_json of the row
 *  @param {boolean} hasTerminalProof  the caller's row/receipt terminality proof
 *  @param {number} generation   the row generation this resume acts on
 *  @returns {boolean} */
function exitInProgress(liveSession, runtime, hasTerminalProof, generation) {
  const observer = liveSession && liveSession._workerTurnCounter;
  const gen = Number(generation) || 1;
  return hasTerminalProof
    || !!liveSession._killReason                                   // session-class.js:58
    || stopForGeneration(runtime && runtime.leadStop, gen)         // worker-stop.js:163,177
    || stopForGeneration(runtime && runtime.requestBudget && runtime.requestBudget.stop, gen)
    || !!(observer && observer.terminal && observer.backgroundTaskCount === 0);
}

/** Today's worker_busy refusal, built in ONE place so both the immediate and the waited
 *  case carry the identical two messages -- `waited_ms` rides along only when a wait actually ran. */
function resumeBusyResult(blocked, id, row, hasTerminalProof, waitedMs) {
  return blocked('worker_busy', hasTerminalProof
    ? 'The worker wrote its terminal report but its process is still running. Call memda_stop_worker (mode now), then resume.'
    : 'The worker process is still running.', {
    ctm_session_id: id, generation: Number(row.generation || 1), retryable: true,
    ...(waitedMs == null ? {} : { waited_ms: waitedMs }),
  });
}

/** The resume-side exit gate, kept out of `_resume` so both the refusal and the re-entry stay
 *  in one readable place. A genuinely working worker is refused AT ONCE (no wait, no waited_ms); an exit
 *  already under way is waited on for `exitWaitMs` and either resolves (`{ waitedMs }`) or refuses with
 *  the bound it actually waited. `request.exitWaited` marks the second pass, which never waits again: if
 *  the process is somehow still running it falls through to the plain refusal.
 *  @param {object} args  { blocked, id, row, liveSession, runtime, hasTerminalProof, exitWaitMs, request }
 *  @returns {Promise<{refusal: object}|{waitedMs: number}>} */
async function awaitExitGate({ blocked, id, row, liveSession, runtime, hasTerminalProof, exitWaitMs, request }) {
  if (!exitInProgress(liveSession, runtime, hasTerminalProof, Number(row.generation || 1))) {
    return { refusal: resumeBusyResult(blocked, id, row, hasTerminalProof, null) };
  }
  if (request.exitWaited) {
    return { refusal: resumeBusyResult(blocked, id, row, hasTerminalProof, request.exitWaitedMs == null ? null : request.exitWaitedMs) };
  }
  const startedMs = Date.now();
  if (!await whenProcessExited(liveSession, exitWaitMs)) {
    return { refusal: resumeBusyResult(blocked, id, row, hasTerminalProof, Date.now() - startedMs) };
  }
  return { waitedMs: Date.now() - startedMs };
}

function createWorkerContinuation({ getDeps, admission = admissionDefault, helpers = {}, resumeExitWaitMs = RESUME_EXIT_WAIT_MS } = {}) {
  if (typeof getDeps !== 'function') throw new TypeError('getDeps is required');
  const exitWaitMs = Number.isFinite(resumeExitWaitMs) && resumeExitWaitMs >= 0 ? resumeExitWaitMs : RESUME_EXIT_WAIT_MS;

  async function resumeWorkerSession(ctmSessionId, { message, clientMessageId, workerProfile, parentAgentSessionId, extraLeases, callerToolUseId, task, ownedPaths, callerLead, remoteIsLoopback, externalLeadState, continuation, reviewContinuation, finalReviewId } = {}) {
    const id = String(ctmSessionId || '');
    if (!(helpers.validSessionId ? helpers.validSessionId(id) : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) {
      return blocked('session_invalid', 'ctm_session_id is not a valid session id');
    }
    if (typeof message !== 'string' || !message.trim()) return blocked('message_required', 'A correction message is required.');
    if (Buffer.byteLength(message, 'utf8') > MAX_CORRECTION_BYTES) return blocked('message_too_large', 'Correction message exceeds 64 KiB.');
    if (typeof clientMessageId !== 'string' || !CLIENT_MESSAGE_ID_RE.test(clientMessageId)) {
      return blocked('client_message_id_required', 'A kernel-compatible clientMessageId is required.');
    }
    // A review worker
    // is resumable as itself; any other supplied profile is refused here, before any state read.
    if (workerProfile !== undefined && workerProfile !== 'implementation' && workerProfile !== 'review') {
      return blocked('worker_profile_invalid', 'worker_profile must be implementation or review when supplied.');
    }
    // The `continuation` request, validated by the same rule `_resume`
    // re-applies against the ROW's own stored profile -- here, before any state read, receipt or lock.
    const badContinuation = continuationRefusal({ continuation, workerProfile, reviewContinuation, finalReviewId });
    if (badContinuation) return blocked(badContinuation.code, badContinuation.message);
    // A delegated worker
    // cannot resume a worker either, and an unresolved caller is REFUSED -- the check runs
    // ALWAYS (not only when an id was supplied), BEFORE the lock is taken, any receipt is
    // written or a token is minted. worker-launch-sandbox.js owns the "is a worker"
    // predicate and takes the parent resolver as an injected helper so it never requires
    // this module back.
    // The same check reads the lead posture -- a read-only lead cannot
    // resume a worker either (403), and the live caller's posture re-confines the resumed
    // worker. caller_unresolved maps like the other 403 codes, carrying reason/next_step.
    let callerLeadPosture = null;
    let callerParentId = '';
    try {
      // Resume is a launch verb, so an ext: caller carries its own process
      // claim (callerLead) and the loopback flag, and the evidence is re-verified here
      // (requireEvidence) -- a dead pid is refused `external_evidence_unverified`. Every field is
      // undefined for a CTM-started caller, so its resume is byte-identical.
      const authority = await checkCallerAuthority(
        getDeps(),
        {
          parentAgentSessionId: String(parentAgentSessionId == null ? '' : parentAgentSessionId),
          checkCwd: false,
          callerLead,
          remoteIsLoopback,
          requireEvidence: true,
          externalLeadState,
        },
        { resolveParent: (d, input) => resolveDelegateLead(d, input, helpers.resolveParent) },
      );
      callerLeadPosture = authority.leadPosture || null;
      callerParentId = String(authority.parent_ctm_session_id || '');
    } catch (error) {
      if (error.code === 'worker_nesting_refused' || error.code === 'worker_exceeds_lead_sandbox') {
        return { accepted: false, code: error.code, status: 'blocked', message: error.message, http_status: 403, ctm_session_id: id };
      }
      if (error.code === 'caller_unresolved') {
        return { accepted: false, code: 'caller_unresolved', status: 'blocked', message: error.message, http_status: 403, reason: error.reason, next_step: error.next_step, ctm_session_id: id };
      }
      return blocked(error.code || 'worker_resume_failed', error.message || 'Worker continuation was blocked.', { ctm_session_id: id });
    }
    // Resume is OWNED. Only the lead the worker row
    // records as parent may resume it -- a live lead that is not that parent is refused
    // here, BEFORE the lock is taken, any receipt is written, a token is minted or the row
    // is touched at all. A row whose parent is empty (and a row that cannot be read at
    // all, which resolves the same way) is owned by NOBODY, so the refusal is the same
    // 403: ownership is proven only by the recorded parent, never by the caller's say-so
    // -- the same fail-closed evidence rule the caller door applies to the caller
    // side.
    let ownerRow = null;
    try { ownerRow = getDeps().dbModule.getWorkerSession(id); } catch { ownerRow = null; /* expected: an unreadable worker row proves no ownership -- denied the same way as an absent parent, never an ownership bypass */ }
    if (!ownerRow || String(ownerRow.parent_ctm_session_id || '') !== callerParentId) {
      return {
        accepted: false,
        code: 'worker_not_owned',
        status: 'blocked',
        message: 'Only the lead that created this worker can resume it.',
        http_status: 403,
        next_step: nextStepFor({ code: 'worker_not_owned' }),
        ctm_session_id: id,
      };
    }
    try {
      const recipe = _validRecipe(ownerRow);
      if (recipe) await require('./worker-resume-policy').admitQueueResume({ row: ownerRow,
        parentId: callerParentId, recipe, deps: getDeps(), helpers });
    } catch (error) {
      return blocked(error.code || 'queue_model_unproven', 'Queue continuation policy could not be satisfied.', { ctm_session_id: id });
    }
    // The continuation KIND is part of the request identity -- the same clientMessageId replayed
    // with a different continuation is a conflict, never a silent re-delivery. A plain resume's hash is
    // unchanged (`continuation` is absent), so every existing receipt still matches byte for byte.
    const messageSha256 = workerProfile === undefined
      ? crypto.createHash('sha256').update(message, 'utf8').digest('hex')
      : crypto.createHash('sha256').update(`worker-profile\0${JSON.stringify({ message, workerProfile, ...(continuation === undefined ? {} : { continuation }) })}`, 'utf8').digest('hex');
    const current = locks.get(id);
    if (current) {
      if (current.clientMessageId === clientMessageId) {
        if (current.messageSha256 === messageSha256 && current.workerProfile === workerProfile) return current.promise;
        return blocked('client_message_id_conflict', 'clientMessageId was already used with a different correction.', { ctm_session_id: id });
      }
      return blocked('worker_busy', 'A worker continuation is already starting.', { ctm_session_id: id, retryable: true });
    }
    const promise = _resume(ctmSessionId, { id, message, clientMessageId, messageSha256, workerProfile, extraLeases, leadPosture: callerLeadPosture, callerToolUseId, task, ownedPaths, verifiedParentId: callerParentId, continuation, reviewContinuation, finalReviewId });
    locks.set(id, { clientMessageId, messageSha256, workerProfile, promise });
    try { return await promise; }
    finally { if (locks.get(id)?.promise === promise) locks.delete(id); }
  }

  async function _resume(originalId, request) {
    const { id, message, clientMessageId, messageSha256, workerProfile, extraLeases, leadPosture, callerToolUseId, task, ownedPaths, verifiedParentId, continuation, reviewContinuation, finalReviewId } = request;
    const deps = getDeps();
    const db = deps.dbModule;
    // ONE busy-write retry instance per resume; its budget is shared by every row write below.
    const writeRetry = _createBusyWriteRetry({ sleep: deps.busyRetrySleep, now: deps.busyRetryNow });
    let row;
    try { row = db.getWorkerSession(id); } catch { row = null; }
    if (!row) return blocked('worker_not_found', 'No delegated worker exists for this CTM session.', { ctm_session_id: id });

    let runtime = parseJson(row.runtime_json, {}) || {};
    const previousReceipt = _receipts(runtime).find((item) => item.clientMessageId === clientMessageId);
    if (previousReceipt) {
      const priorWorkerProfile = Object.hasOwn(previousReceipt, 'requestedWorkerProfile') ? previousReceipt.requestedWorkerProfile : undefined;
      if (previousReceipt.messageSha256 !== messageSha256 || priorWorkerProfile !== workerProfile) return blocked('client_message_id_conflict', 'clientMessageId was already used with a different correction or worker profile.', { ctm_session_id: id, generation: previousReceipt.generation });
      return receiptResult(id, previousReceipt);
    }

    let liveSession = null;
    try { liveSession = deps.getSession(id); } catch { liveSession = null; }
    const coldPlaceholder = isColdDeferredSession(liveSession);
    const hasTerminalProof = !!row.terminal_at || ['report_ready', 'exited', 'failed'].includes(String(row.terminal_status || ''))
      || _receipts(runtime).some((item) => Number(item.generation) === Number(row.generation || 1) && item.state === 'terminal');
    // A worker whose report is already terminal is
    // not "busy" in the ordinary sense -- its process has not exited -- so name the verb that ends it.
    if (liveSession && !coldPlaceholder && isWorkerProcessRunning(liveSession)) {
      // A working worker is refused at once; an exit already under way is waited out, and
      // the resume then re-enters from the top -- the exit handler wrote terminal state through
      // markWorkerTerminal (`02-retire-worker.js:329`) while we waited, so `row`/`runtime` as read
      // above are stale and a write derived from them would undo that stamp.
      const gate = await awaitExitGate({ blocked, id, row, liveSession, runtime, hasTerminalProof, exitWaitMs, request });
      if (gate.refusal) return gate.refusal;
      return _resume(originalId, { ...request, exitWaited: true, exitWaitedMs: gate.waitedMs });
    }
    if ((!liveSession || coldPlaceholder) && !hasTerminalProof) {
      return blocked('worker_exit_unknown', 'The prior worker exit is not confirmed; check worker status before retrying.', {
        ctm_session_id: id, generation: Number(row.generation || 1), retryable: false, indeterminate: true,
      });
    }
    if (coldPlaceholder && typeof deps.destroySession !== 'function') {
      return blocked('worker_placeholder_cleanup_unavailable', 'The cold restore placeholder cannot be cleared safely before continuation.', {
        ctm_session_id: id, generation: Number(row.generation || 1), retryable: true,
      });
    }

    const recipe = _validRecipe(row);
    if (!recipe) return blocked('worker_recipe_missing', 'The durable worker launch recipe is unavailable.', { ctm_session_id: id });
    const policy = await require('./worker-resume-policy').prepareWorkerResume({
      id, recipe, workerProfile, task, row, parentId: verifiedParentId, deps, helpers, blocked,
    });
    if (!policy.ok) return policy.result;
    const { oldProfile, resumeTaskCard, queueOrigin } = policy;
    const badContinuation = continuationRefusal({ continuation, rowProfile: oldProfile, reviewContinuation, finalReviewId });
    if (badContinuation) return blocked(badContinuation.code, badContinuation.message, { ctm_session_id: id });
    let { effectiveRecipe, preflightResolved } = policy;
    // The resume carries the worker's COMPLETE new scope.
    // `owned_paths` is a replacement list, never an addition, and it is the only channel -- a file
    // named in `message` prose is not writable (the argv is rendered from this list alone). When
    // defined it passes the brief's own gates here, BEFORE the lock's receipt, the token mint or
    // any row write, so a refusal launches nothing and advances no generation:
    //   * a review worker owns no files (a non-empty list is a caller error);
    //   * every entry normalises through worker-brief's manifest rules (inside cwd, one path per
    //     entry, no permission-rule metacharacters) -- the parser's own codes come back;
    //   * an empty list on a non-review worker is refused: resolve-launch-params.js:888/930 would
    //     read it as "no owned rules" and relaunch with --permission-mode acceptEdits (unrestricted
    //     edits), the one thing a resume must never widen a worker into;
    //   * no newly owned path may already belong to another LIVE worker in the same cwd,
    //     the same 409 the create path raises.
    let effectiveOwnedPaths = Array.isArray(effectiveRecipe.ownedPaths) ? effectiveRecipe.ownedPaths : [];
    let ownedPathsChanged = false;
    let resumeScope = null;
    if (ownedPaths !== undefined) {
      const resumeProfile = effectiveRecipe.workerProfile || 'legacy';
      if (resumeProfile === 'review' && ownedPaths.length) {
        return blocked('resume_owned_paths_review', 'A review worker owns no files; resume it without owned_paths.', { ctm_session_id: id, http_status: 400 });
      }
      let nextOwnedPaths;
      try { nextOwnedPaths = normalizeOwnedPathList(ownedPaths, recipe.cwd); }
      catch (error) {
        return blocked(error.code || 'brief_owned_files_invalid', error.message, {
          ctm_session_id: id, http_status: 400, ...(error.details ? { details: error.details } : {}),
        });
      }
      if (resumeProfile !== 'review' && !nextOwnedPaths.length) {
        return blocked('resume_owned_paths_empty', 'An implementation worker cannot be resumed with an empty owned_paths list: an empty list relaunches it with unrestricted edits (--permission-mode acceptEdits). Name at least one file, or stop this worker and delegate a new one.', { ctm_session_id: id, http_status: 400 });
      }
      const live = typeof db.listLiveWorkerSessions === 'function' ? db.listLiveWorkerSessions() : [];
      const overlap = findScopeOverlap(nextOwnedPaths, recipe.cwd, live);
      if (overlap) {
        return blocked('worker_scope_overlap', `owned_paths names file(s) a live worker already owns: ${overlap.paths.join(', ')} (worker ${overlap.ctm_session_id})`, {
          ctm_session_id: id, http_status: 409,
          live_ctm_session_id: overlap.ctm_session_id, paths: overlap.paths,
          next_step: 'Stop that worker with memda_stop_worker or give this resume disjoint files.',
        });
      }
      ownedPathsChanged = JSON.stringify(nextOwnedPaths) !== JSON.stringify(effectiveOwnedPaths);
      effectiveOwnedPaths = nextOwnedPaths;
      effectiveRecipe = { ...effectiveRecipe, ownedPaths: nextOwnedPaths };
      resumeScope = { ownedPaths: nextOwnedPaths, previous: Array.isArray(recipe.ownedPaths) ? recipe.ownedPaths : [], atMs: Date.now() };
    }
    // The resumed worker keeps the STRICTER of the stored recipe's posture
    // and the live caller's fresh read (total order: read-only < workspace-write/off <
    // workspace-write/on < danger-full-access = none; a null loses to any object). The old
    // fail-open `caller || recipe` rule let any lead with a `none` posture un-confine a
    // confined worker. The caller door already refused
    // unresolved and read-only CALLERS with 403 above; a stricter RESULT here is refused
    // below with the same 403 the door uses, so a worker can never relaunch read-only.
    // Stored back onto the recipe only when the value actually changed (the
    // effectiveRecipe !== recipe write below persists it with everything else).
    const resumeLeadPosture = stricterPosture(
      recipe.leadPosture && typeof recipe.leadPosture === 'object' ? recipe.leadPosture : null,
      leadPosture,
    );
    if (resumeLeadPosture && resumeLeadPosture.sandbox === 'read-only') {
      return blocked('worker_exceeds_lead_sandbox', READ_ONLY_LEAD_MESSAGE, { ctm_session_id: id, http_status: 403 });
    }
    if (JSON.stringify(resumeLeadPosture) !== JSON.stringify(effectiveRecipe.leadPosture ?? null)) {
      effectiveRecipe = { ...effectiveRecipe, leadPosture: resumeLeadPosture };
    }
    effectiveRecipe = withFinalReviewId(effectiveRecipe, finalReviewId);
    // The replaced generation's terminal facts, kept in the runtime history; the next generation launches with the recipe's base budget (a new proxy token starts at lease 1).
    const rowRuntime = parseJson(row.runtime_json, {}) || {};
    const priorFailure = parseJson(row.failure_json, {}) || {};
    const priorBudget = rowRuntime.requestBudget;
    const priorLease = rowRuntime.lease && Number(rowRuntime.lease.generation) === Number(row.generation) ? rowRuntime.lease.lease : null;
    const priorGeneration = {
      generation: row.generation,
      turns: rowRuntime.turns ?? null,
      exitCode: rowRuntime.exitCode ?? null,
      cliReportedCostUsd: rowRuntime.cliReportedCostUsd ?? rowRuntime.costUsd ?? null,
      terminalStatus: row.terminal_status || '',
      terminalCode: priorFailure.code || '',
      failureClass: priorFailure.class || '',
      lease: Number.isInteger(priorLease) ? priorLease : 1,
      requestBudget: priorBudget ? {
        requestCount: priorBudget.requestCount, knownOutputTokens: priorBudget.knownOutputTokens,
        terminalCode: priorBudget.terminalCode, limits: priorBudget.limits,
        incompleteStreams: priorBudget.incompleteStreams, incompleteStreamMs: priorBudget.incompleteStreamMs, // task-scoped stall counts
      } : null,
      terminalAt: row.terminal_at || '',
    };
    // The task-scoped resume rule. A proxied
    // resume mints its budget with the TASK's counts and lease state, refuses at the task
    // ceiling, and accepts the user's explicit extra_leases. Everything here runs BEFORE
    // any side effect (archive, destroy, mint, updateWorkerSession); a proxyless recipe
    // resumes exactly as before (startLease stays 1, no carry, no ledger read).
    // A resume never advances the lease; only the headroom climb below can.
    let startLease = 1;
    let taskCeiling = LEASE_CEILING;
    let taskCarry = null;
    if (isProxiedRecipe(effectiveRecipe)) {
      if (extraLeases !== undefined && (!Number.isInteger(extraLeases) || extraLeases < 1 || extraLeases > 4)) {
        return blocked('extra_leases_invalid', 'extra_leases must be an integer from 1 to 4.', { ctm_session_id: id, http_status: 400 });
      }
      const base = effectiveRecipe.requestPolicy;
      let ledger = null;
      try {
        const dataDir = typeof deps.getDataDir === 'function' ? deps.getDataDir() : undefined;
        ledger = await (dataDir === undefined ? readTaskLedger({ ctmSessionId: id }) : readTaskLedger({ ctmSessionId: id, dataDir }));
      } catch (err) {
        // Name the store's own reason; a bare refusal hid which invariant the journal broke.
        const reason = String((err && (err.message || err.code)) || 'unknown error').slice(0, 200);
        return blocked('worker_budget_storage_error', `The task budget journal could not be read (${reason}); report this to the user and do not resume.`, { ctm_session_id: id, http_status: 409 });
      }
      const persistedCeiling = Number.isInteger(rowRuntime.lease?.ceiling) && rowRuntime.lease.ceiling >= LEGACY_LEASE_CEILING && rowRuntime.lease.ceiling <= TASK_LEASE_CEILING_MAX
        ? rowRuntime.lease.ceiling
        : null;
      const priorCeiling = persistedCeiling !== null ? persistedCeiling : ledger.leaseCeiling;
      taskCeiling = Math.max(priorCeiling, LEASE_CEILING) + (extraLeases || 0); // Old tasks lift to the default; nobody is asked below it
      if (taskCeiling > TASK_LEASE_CEILING_MAX) {
        return blocked('extra_leases_invalid', 'extra_leases must be an integer from 1 to 4.', { ctm_session_id: id, http_status: 400 });
      }
      // Refuse when the task totals leave no headroom even at the ceiling.
      const noHeadroomAt = (lease) => ledger.priorRequests >= base.maxProviderRequests * lease || ledger.priorOutputTokens >= base.maxOutputTokensTotal * lease;
      if (noHeadroomAt(taskCeiling)) {
        return blocked('task_lease_ceiling', `This task used every lease it is allowed (${taskCeiling} of ${taskCeiling}).`, {
          ctm_session_id: id, http_status: 409,
          // One table owns the wording (the literal now comes from nextStepFor, byte for byte).
          next_step: nextStepFor({ code: 'task_lease_ceiling' }),
          lease: leaseHeadroom({ current: ledger.endLease, ceiling: taskCeiling, base, taskRequests: ledger.priorRequests, taskOutputTokens: ledger.priorOutputTokens }),
          task_requests: ledger.priorRequests, base_requests: base.maxProviderRequests, spend_usd: typeof ledger.spend?.usd === 'number' ? ledger.spend.usd : null,
        });
      }
      // A lead-decided resume
      // never advances the lease. The generation mints at the task's current lease and
      // climbs only to the first lease with headroom (a usage fact, never a round fact);
      // the lease otherwise moves only when the progress guard renews it in place.
      // A crash retry and a report/budget resume are identical.
      startLease = ledger.endLease;
      while (startLease < taskCeiling && noHeadroomAt(startLease)) startLease += 1;
      taskCarry = {
        priorRequests: ledger.priorRequests, priorOutputTokens: ledger.priorOutputTokens,
        spendUsd: ledger.spend.usd, pricedRequests: ledger.spend.pricedRequests, unpricedRequests: ledger.spend.unpricedRequests,
      };
    }
    const nextGeneration = Math.max(1, Number(row.generation) || 1) + 1;
    const receivedAt = new Date().toISOString();
    const receipt = {
      clientMessageId, messageSha256, generation: nextGeneration, delegationInvocationId: crypto.randomUUID(),
      workerSessionId: id, workerGeneration: nextGeneration, callerToolUseId: validCallerToolUseId(callerToolUseId), workerProviderTurnId: null,
      state: 'received', receivedAt, agentConsumed: false,
      ...(workerProfile === undefined ? {} : { requestedWorkerProfile: workerProfile }),
      // The scope this generation launched with, so an idempotent replay answers the
      // same owned_paths/owned_paths_changed a fresh call would.
      ownedPaths: effectiveOwnedPaths, ownedPathsChanged,
    };
    const history = [..._receipts(runtime), receipt].slice(-RECEIPT_LIMIT);
    runtime = { ...runtime, continuations: history };
    try { await writeRetry(() => _writeRuntime(db, id, runtime)); }
    catch (error) { return _resumeWriteRefusal(id, error); }

    const failReceipt = async (code, text, { retryable = false, restoreRow = false, archived = [], originalSnapshot = null, alias = recipe.route, extra = {} } = {}) => {
      const blockedReceipt = { ...receipt, state: 'blocked', code, message: text, retryable, blockedAt: new Date().toISOString() };
      const prior = _receipts(runtime).filter((item) => item.clientMessageId !== clientMessageId);
      const updatedRuntime = { ...(originalSnapshot || runtime), continuations: [...prior, blockedReceipt].slice(-RECEIPT_LIMIT) };
      try {
        if (restoreRow && originalSnapshot) {
          await writeRetry(() => db.updateWorkerSession(id, {
            generation: Number(row.generation) || 1,
            launch_json: row.launch_json || '',
            terminal_at: row.terminal_at || '', terminal_status: row.terminal_status || '', failure_json: row.failure_json || '',
            consumed_at: row.consumed_at || '', acknowledged_at: row.acknowledged_at || '', hidden_at: row.hidden_at || '', hide_at: row.hide_at || '',
            runtime_json: JSON.stringify(updatedRuntime),
          }));
        } else await writeRetry(() => _writeRuntime(db, id, updatedRuntime));
      } catch (error) {
        console.warn(`[delegate-worker] continuation receipt persistence failed (${String(error && error.code || 'database_error').slice(0, 48)})`);
      }
      for (const file of archived) {
        try { await fs.promises.rename(file.archivePath, file.path); }
        catch (error) {
          if (!['ENOENT', 'EEXIST'].includes(error && error.code)) {
            console.warn(`[delegate-worker] continuation archive rollback failed (${String(error && error.code || 'filesystem_error').slice(0, 48)})`);
          }
        }
      }
      if (restoreRow && row.hide_at && helpers.retireWorkerLater) {
        const hideAtMs = Date.parse(row.hide_at);
        if (Number.isFinite(hideAtMs)) helpers.retireWorkerLater(id, { hideAtMs });
      }
      if (alias && helpers.cancelRetirement) {
        // no-op here; the existing retirement schedule is only cancelled after every preflight.
        void alias;
      }
      return blocked(code, text, { ctm_session_id: id, generation: nextGeneration, retryable, ...extra });
    };

    const admitted = admission.admit(recipe.route);
    if (!admitted.ok) {
      console.warn(`[worker-admission] refused resume on ${recipe.route}: reason=${admitted.reason} until=${admitted.until || 'none'} recent_429s=${admitted.recent_throttles} lead=${row.parent_ctm_session_id || 'unknown'}`);
      return failReceipt('route_throttled', `Route "${recipe.route}" is held: ${admitted.reason} until ${admitted.until || 'unknown'}.`, {
        retryable: true,
        extra: { reason: admitted.reason, retry_after_ms: admitted.retry_after_ms, until: admitted.until, recent_throttles: admitted.recent_throttles, route: recipe.route },
      });
    }

    let agentRow;
    try { agentRow = db.getAgentSessionByCtmId(id); }
    catch {
      return failReceipt('worker_transcript_unavailable', 'The provider transcript link could not be read.', { retryable: true });
    }
    // An empty jsonl_path is "we never recorded the link", not "the transcript is gone". Claude Code
    // writes a session's transcript at a path derivable from (cwd, session id) alone, so derive
    // it, VERIFY it through the one transcript reader (lib/transcript-link.js -- the file's own
    // first line must name this session), link it, and continue. A derived path that verifies
    // false, or a row with no cwd to derive from, refuses exactly as before -- now naming what
    // was checked. Codex rows never enter this branch (their resume identity is the rollout
    // thread, and a missing link there is a different failure).
    let transcriptPath = String(agentRow && agentRow.jsonl_path || '').trim();
    if (!transcriptPath && agentRow && recipe.agent === 'claude') {
      const cwd = String(recipe.cwd || agentRow.project_path || agentRow.cwd || '').trim();
      const providerSessionId = String(agentRow.agent_session_id || id);
      let derived = '';
      try {
        derived = deriveClaudeTranscriptPath({
          cwd,
          agentSessionId: providerSessionId,
          // The house coercion for this dep (lib/session-create/worker-mcp-servers.js:45): production's
          // deps carries no `homedir` at all, and the test corpus injects both a getter and a string.
          homeDir: typeof deps.homedir === 'function' ? deps.homedir() : deps.homedir,
          claudeConfigDir: deps.claudeConfigDir || serverConfig.CLAUDE_CONFIG_DIR || '',
        });
      } catch { /* expected: a row with no cwd (or no agent_session_id) has nothing to derive -- fall through to the unchanged refusal */ }
      if (derived) {
        const verified = await verifyClaudeTranscriptAt(derived, providerSessionId, {
          ...(typeof deps.resolveTranscriptSource === 'function' ? { resolveTranscriptSource: deps.resolveTranscriptSource } : {}),
          ...(typeof deps.readTranscriptHead === 'function' ? { readTranscriptHead: deps.readTranscriptHead } : {}),
        });
        if (!verified.ok) {
          return failReceipt('worker_transcript_missing', 'The provider transcript is not linked to this worker.', {
            extra: { derived_path: derived, derived_state: verified.state },
          });
        }
        if (typeof db.updateAgentSessionTranscriptLink === 'function') db.updateAgentSessionTranscriptLink(providerSessionId, derived);
        transcriptPath = derived;
      }
    }
    if (!transcriptPath) return failReceipt('worker_transcript_missing', 'The provider transcript is not linked to this worker.');

    let providerId = '';
    if (recipe.agent === 'claude') {
      providerId = String(agentRow.agent_session_id || id);
    } else {
      const storedProviderId = String(runtime.providerThreadId || agentRow.provider_resume_id || '');
      const rowProviderId = agentRow.provider === 'codex' && agentRow.agent_session_id !== id ? String(agentRow.agent_session_id || '') : '';
      providerId = storedProviderId || rowProviderId;
      if (!providerId) return failReceipt('worker_provider_identity_missing', 'The Codex provider thread identity was not observed.');
    }

    let transcript;
    try {
      const resolveSource = typeof deps.resolveTranscriptSource === 'function'
        ? deps.resolveTranscriptSource
        : transcriptSource.resolveTranscriptSource;
      transcript = await resolveSource(transcriptPath);
    } catch {
      return failReceipt('worker_transcript_unavailable', 'The provider transcript could not be resolved.', { retryable: true });
    }
    if (!transcript || transcript.state === 'missing') {
      return failReceipt('worker_transcript_missing', 'The provider transcript is not available.');
    }
    if (transcript.state !== 'plain') {
      if (typeof deps.restoreTranscript !== 'function') {
        return failReceipt('worker_transcript_restore_unavailable', 'The archived provider transcript cannot be restored for native resume.', { retryable: true });
      }
      try {
        const restored = await deps.restoreTranscript({ ctmSessionId: id, provider: recipe.agent, sourcePath: transcriptPath });
        if (!restoreSucceeded(restored, transcriptPath)) {
          return failReceipt('worker_transcript_restore_failed', 'The archived provider transcript could not be restored.', { retryable: true });
        }
        const resolveSource = typeof deps.resolveTranscriptSource === 'function'
          ? deps.resolveTranscriptSource
          : transcriptSource.resolveTranscriptSource;
        transcript = await resolveSource(transcriptPath);
      } catch {
        return failReceipt('worker_transcript_restore_failed', 'The archived provider transcript could not be restored.', { retryable: true });
      }
      if (!transcript || transcript.state !== 'plain') {
        return failReceipt('worker_transcript_missing', 'The provider transcript is not available as a local file.');
      }
    }
    try {
      const readHead = typeof deps.readTranscriptHead === 'function'
        ? deps.readTranscriptHead
        : transcriptSource.readTranscriptHead;
      await readHead(transcriptPath, 1);
    } catch {
      return failReceipt('worker_transcript_missing', 'The provider transcript is not readable.');
    }

    let token = '';
    let launched = false;
    let archived = [];
    let originalSnapshot = runtime;
    try {
      const resolved = preflightResolved || await helpers.resolveRoute({ route: recipe.route, model: recipe.model, agent: recipe.agent });
      if (resolved.alias !== recipe.route || resolved.model !== recipe.model) throw Object.assign(new Error('stored route/model no longer resolves identically'), { code: 'worker_recipe_mismatch' });
      if (recipe.capabilityRevision) {
        const currentCapability = require('./worker-capability-selection').selectCapability({
          capabilities: resolved.workerCapabilities, modelId: recipe.model,
          harness: recipe.harness || (recipe.agent === 'codex' ? 'codex-cli' : 'claude-code'),
        });
        if (!currentCapability || String(currentCapability.revision) !== String(recipe.capabilityRevision)) {
          throw Object.assign(new Error('the pinned worker capability changed or is no longer available'), { code: 'worker_capability_changed' });
        }
      }
      if (!deps.oauthProxySupervisor.isRunning()) {
        let started;
        try { started = deps.oauthProxySupervisor.start(); }
        catch (error) { throw Object.assign(new Error(`could not start oauth-proxy: ${error.message}`), { code: 'proxy_unready' }); }
        if (!started || started.ok === false) {
          throw Object.assign(new Error(`could not start oauth-proxy: ${started && started.error || 'unknown error'}`), { code: 'proxy_unready' });
        }
      }
      const health = await helpers.waitForProxyHealth(helpers.readinessBudgetMs || 2500);
      void health;
      await helpers.pushRoutesIfNeeded(resolved.alias);
      const budgetMs = helpers.readinessBudgetMs || 2500;
      await helpers.probeUpstream({ alias: resolved.alias, baseUrl: resolved.baseUrl, budgetMs });

      // This generation's MCP set, and — for a worker whose ORIGINAL
      // delegate asked for the owner's Chrome — the ctm-chrome mount rebuilt from the SAME token
      // path (`ensure` is idempotent). The grant is deliberately NOT re-derived here: the derived
      // grant is keyed on this worker session id, and the stored recipe is the flag's home.
      const mcpServers = await _resumeMcpServers({ recipe, deps, helpers });
      const chromeMount = await resolveResumedWorkerChromeMount({ sessionId: id, browser: recipe.browser, deps });
      try {
        const requestPolicy = effectiveRecipe.requestPolicy || null;
        token = await deps.oauthProxySupervisor.mintWorkerToken({
          ctmSessionId: id, aliases: [recipe.route], ttlMs: helpers.tokenTtlMs,
          generation: nextGeneration, modelId: recipe.model, routeId: recipe.route,
          delegationInvocationId: receipt.delegationInvocationId,
          harness: recipe.harness || (recipe.agent === 'codex' ? 'codex-cli' : 'claude-code'),
          policyRevision: requestPolicy ? requestPolicy.revision : '', policy: requestPolicy,
          capabilityRevision: effectiveRecipe.capabilityRevision || '',
          capabilityBasis: effectiveRecipe.capabilityBasis || '',
          // The task's counts and lease state ride the mint; a proxyless recipe has no carry.
          ...(taskCarry ? { carry: { priorRequests: taskCarry.priorRequests, priorOutputTokens: taskCarry.priorOutputTokens, startLease, leaseCeiling: taskCeiling } } : {}),
        });
      }
      catch (error) { throw Object.assign(new Error(`could not mint a fresh worker token: ${error.message}`), { code: 'proxy_unready' }); }

      const reportPath = helpers.reportPathForSession(deps, id);
      const pinnedReviewShell = await _pinnedReviewShell(helpers, effectiveRecipe, recipe, reportPath); // The spawn-recorded grant wins; a disagreeing live probe refuses below
      if (pinnedReviewShell.refusal) return blocked('review_shell_changed', 'The review worker\'s read-only-shell grant changed since it was spawned; refusing to resume it with a different tool set.', { ctm_session_id: id, http_status: 409 });
      const reviewShellInfo = pinnedReviewShell.reviewShellInfo;
      const lastMessagePath = helpers.lastMessagePathForSession(deps, id);
      await archiveWorkerGenerationArtifacts(reportPath, lastMessagePath, id, row.generation, archived);

      // Rewrite this generation's per-worker Codex
      // catalog through _writeWorkerCatalog (create/resume cannot drift; null on other lanes).
      const workerModelCatalogPath = await _writeWorkerCatalog({
        harness: recipe.harness || (recipe.agent === 'codex' ? 'codex-cli' : 'claude-code'),
        resolved, reportPath,
      });

      if (helpers.cancelRetirement) helpers.cancelRetirement(id);
      if (liveSession && deps.destroySession) {
        await deps.destroySession(id, 'worker-continued', { deleteSession: true });
      }
      originalSnapshot = parseJson(row.runtime_json, {}) || {};
      const priorProgress = originalSnapshot.progress || {};
      let baseline = null;
      try { if (helpers.captureWorkerProgress) baseline = await helpers.captureWorkerProgress(recipe.cwd, { paths: effectiveOwnedPaths.length ? effectiveOwnedPaths : null }); } // The resume baseline uses the same owned pathspec as the guard (the effective one, so a re-issued scope is measured, not the replaced one)
      catch {
        baseline = { scope: 'workspace', atMs: Date.now(), filesChanged: null, linesAdded: null, linesRemoved: null, untrackedFiles: null, fingerprint: null, error: 'git_measurement_failed' };
      }
      const generations = Array.isArray(priorProgress.generations) ? priorProgress.generations : [];
      const progress = { ...priorProgress, generations: [...generations.filter((item) => Number(item.generation) !== nextGeneration), { generation: nextGeneration, baseline, current: baseline, advisories: [] }].slice(-RECEIPT_LIMIT) };
      const startingRuntime = {
        generations: [...(Array.isArray(originalSnapshot.generations) ? originalSnapshot.generations : []).filter((g) => Number(g && g.generation) !== row.generation), priorGeneration].slice(-32),
        generation: nextGeneration, turns: 0, exitCode: null, lastActivityAt: null,
        // The first launch's accepted invocation is immutable evidence. Continuation
        // runtime replacement must carry it forward so historical generation journals
        // remain attributable after a resume.
        delegationInvocations: _delegationInvocations(originalSnapshot, id, Number(row.generation) || 1),
        contextTokens: null, peakContextTokens: null, compactions: [], finalText: '',
        providerThreadId: recipe.agent === 'codex' ? providerId : '',
        requestBudget: effectiveRecipe.requestPolicy ? {
          generation: nextGeneration, policyRevision: effectiveRecipe.requestPolicy.revision,
          capabilityRevision: effectiveRecipe.capabilityRevision || '',
          requestCount: 0, knownOutputTokens: 0, reservedOutputTokens: 0,
          limits: effectiveRecipe.requestPolicy, terminalCode: '',
        } : null,
        continuations: history,
        progress,
        // The runtime lease is the authority for status (scope: task); the
        // taskCarry keeps the task totals a proxied resume inherited, for task-scoped status.
        ...(isProxiedRecipe(effectiveRecipe) ? {
          lease: { generation: nextGeneration, lease: startLease, ceiling: taskCeiling, renewals: [] },
          taskCarry,
        } : {}),
        event_receipts: Array.isArray(originalSnapshot.event_receipts) ? originalSnapshot.event_receipts : [],
        // The resume's normalised card, tagged with the generation it
        // describes. Absent when the resume carried no card -- a plain resume changes nothing.
        ...(task === undefined || task === null ? {} : { resumeTask: { generation: nextGeneration, task: resumeTaskCard } }),
        // The scope re-issue, kept beside the generation it describes (the recipe's
        // launch_json holds the list itself; this is the audit of what changed and when). Absent
        // when the resume carried no owned_paths -- a plain resume writes nothing new.
        ...(resumeScope ? { scope: { generation: nextGeneration, ownedPaths: resumeScope.ownedPaths, previous: resumeScope.previous, at_ms: resumeScope.atMs } } : {}),
      };
      receipt.workerProfile = effectiveRecipe.workerProfile || 'legacy';
      receipt.capabilityRevision = effectiveRecipe.capabilityRevision || '';
      receipt.requestBudget = startingRuntime.requestBudget;
      if (reviewShellInfo) receipt.review_shell = reviewShellInfo.result;
      const startingReceipt = { ...receipt, state: 'process_starting', processStartingAt: new Date().toISOString() };
      startingRuntime.continuations = [..._receipts(startingRuntime).filter((item) => item.clientMessageId !== clientMessageId), startingReceipt].slice(-RECEIPT_LIMIT);
      const updateAccepted = await writeRetry(() => db.updateWorkerSession(id, {
        generation: nextGeneration, terminal_at: '', terminal_status: '', failure_json: '',
        consumed_at: '', acknowledged_at: '', hidden_at: '', hide_at: '', runtime_json: JSON.stringify(startingRuntime),
        ...(effectiveRecipe !== recipe ? { launch_json: JSON.stringify(effectiveRecipe) } : {}),
      }));
      if (updateAccepted === false) throw Object.assign(new Error('worker generation setup was not persisted'), { code: 'worker_state_unavailable' });
      const settingSources = recipe.inheritUserSettings === true ? ['user', 'project', 'local'] : ['project', 'local'];
      // A resumed generation gets the SAME current role/scope/report instructions the create
      // path mints -- the one buildWorkerPrompt, never a second copy of its sentences -- framed by
      // the immutable-brief continuation line and this turn's (verbatim) correction. Identical for
      // both harnesses: nothing here branches on agent or harness. The budget suffix stays the
      // LAST element, the contract its tests pin.
      const resumePrompt = resumePromptFor({ recipe, reportPath, profile: effectiveRecipe.workerProfile, continuation, reviewContinuation, message });
      // maxTurns and the request policy come from effectiveRecipe: the recipe's stored base limits (no resume-time extension; the proxy lease starts at 1).
      const launch = helpers.resolveWorkerLaunchParams({
        agent: effectiveRecipe.agent, alias: effectiveRecipe.route, model: effectiveRecipe.model, token,
        proxyPort: deps.oauthProxyPort(), allowedTools: recipe.allowedTools, maxTurns: effectiveRecipe.maxTurns,
        mcpServers, settingSources, effort: effectiveRecipe.effort, leadPosture: resumeLeadPosture,
        chrome: chromeMount,
        modelCatalogPath: workerModelCatalogPath,
        resolvedRoute: resolved,
        cleanupPeriodDays: recipe.agent === 'claude'
          ? (Number.isFinite(recipe.cleanupPeriodDays)
            ? recipe.cleanupPeriodDays
            : transcriptRetention.effectiveCleanupPeriodDays())
          : undefined,
        briefPath: recipe.briefPath, cwd: recipe.cwd,
        reportPath, resumeSessionId: providerId,
        prompt: `${resumePrompt}${_resumeBudgetSuffix(effectiveRecipe, taskCarry ? { lease: startLease, ceiling: taskCeiling, used: taskCarry.priorRequests } : null, reviewShellInfo ? reviewShellInfo.reviewShell : null)}`,
        workerProfile: effectiveRecipe.workerProfile,
        // Resume parity: the cold launch's reviewShell + gitCommonDir (see _resumeReviewShell).
        reviewShell: reviewShellInfo ? reviewShellInfo.reviewShell : null, gitCommonDir: reviewShellInfo ? reviewShellInfo.gitCommonDir : null,
        // The EFFECTIVE list -- a re-issued scope renders the next generation's
        // Edit(//<abs>) rules, and the CLI-version probe that guards them follows the same list.
        ownedPaths: effectiveOwnedPaths,
        // A review launch needs the CLI-version probe too (mirrors the cold launch in 01-read-worker.js).
        claudeVersion: recipe.agent === 'claude' && ((effectiveRecipe.workerProfile === 'implementation' && effectiveOwnedPaths.length) || effectiveRecipe.workerProfile === 'review') ? await claudeCliVersion() : null,
      });
      const created = await require('./worker-creation-policy').createSessionWithOrigin({ deps, parentId: verifiedParentId, origin: queueOrigin }, {
        id, cmd: launch.cmd, args: launch.args, env: launch.env, cwd: recipe.cwd,
        title: agentRow.title || path.basename(recipe.briefPath).replace(/\.[^.]+$/, ''),
        model_id: recipe.model, createCwd: false, _isRestore: true, agentRole: 'worker',
      });
      if (!created) throw Object.assign(new Error('session create did not complete'), { code: 'session_setup_failed' });
      const session = deps.getSession(id);
      if (!session) throw Object.assign(new Error('session create returned without a live worker session'), { code: 'session_setup_failed' });
      // The resume is committed only now. Every earlier throw rolls the row back to the old
      // terminal generation, so the old sentinel must survive until here (a lead waiting on the
      // file still wakes) and no generation wake may fire for a generation that never started.
      // Only a sentinel from an older generation is removed: the new process may already have
      // stopped and written its own.
      await removeTerminalSentinel(reportPath, id, { beforeGeneration: nextGeneration });
      notifyWorkerGeneration(id, nextGeneration);
      session.agentRole = 'worker';
      session._workerToken = token;
      session._workerAlias = recipe.route;
      session._parentAgentSessionId = row.parent_ctm_session_id || '';
      session._workerAgent = recipe.agent;
      session._workerHarness = recipe.harness || (recipe.agent === 'codex' ? 'codex-cli' : 'claude-code');
      session._workerProfile = effectiveRecipe.workerProfile || 'legacy';
      session._workerRenderedBriefPath = recipe.renderedBriefPath || recipe.briefPath;
      session._workerOriginalBriefSha256 = recipe.originalBriefSha256 || '';
      session._workerRenderedBriefSha256 = recipe.renderedBriefSha256 || '';
      session._workerGeneration = nextGeneration;
      session.model_selected = recipe.model;
      session.model_provider = recipe.route;
      session._workerTurnCount = 0;
      session._workerFileProbe = null;
      attachProgressGuard(session, { recipe: effectiveRecipe, generation: nextGeneration, deps });
      launched = true;
      try {
        const currentRow = db.getWorkerSession(id);
        if (currentRow && !currentRow.terminal_at) {
          const currentRuntime = parseJson(currentRow.runtime_json, startingRuntime) || startingRuntime;
          const currentReceipts = _receipts(currentRuntime).map((item) => item.clientMessageId === clientMessageId
            ? { ...item, state: 'process_started', processStartedAt: new Date().toISOString() }
            : item);
          currentRuntime.continuations = currentReceipts.slice(-RECEIPT_LIMIT);
          db.updateWorkerSession(id, { runtime_json: JSON.stringify(currentRuntime) });
        }
      } catch { /* expected: the process started, so a late receipt write must not revoke its token */ }
      if (helpers.recordWorkerEvent) helpers.recordWorkerEvent(id, 'started', {
        scope: baseline?.scope || 'workspace', at_ms: baseline?.atMs || Date.now(),
        files_changed: baseline?.filesChanged ?? null, lines_added: baseline?.linesAdded ?? null,
        lines_removed: baseline?.linesRemoved ?? null, untracked_files: baseline?.untrackedFiles ?? null,
        fingerprint: baseline?.fingerprint || null, partial: baseline?.partial ?? null, error: baseline?.error || null,
      });
      return { accepted: true, code: '', status: 'starting', ctm_session_id: id, generation: nextGeneration,
        delegation_invocation_id: receipt.delegationInvocationId, client_message_id: clientMessageId,
        agent_consumed: false, worker_provider_turn_id: null,
        harness: session._workerHarness, worker_profile: session._workerProfile,
        // The effective scope is ALWAYS echoed -- a lead can see what this
        // generation may write -- and owned_paths_changed says whether this resume re-issued it.
        owned_paths: effectiveOwnedPaths, owned_paths_changed: ownedPathsChanged,
        capability_revision: effectiveRecipe.capabilityRevision || null,
        request_budget: startingRuntime.requestBudget,
        original_brief_sha256: recipe.originalBriefSha256 || null, rendered_brief_sha256: recipe.renderedBriefSha256 || null,
        brief_chars: Number.isInteger(recipe.briefChars) ? recipe.briefChars : null, // Same count as the first start response
        rendered_brief_path: recipe.renderedBriefPath || recipe.briefPath };
    } catch (error) {
      if (token && deps.oauthProxySupervisor.revokeWorkerToken) {
        try { await deps.oauthProxySupervisor.revokeWorkerToken(token); } catch { /* expected: fresh token cleanup is best-effort */ }
      }
      if (launched) return blocked('session_setup_failed', 'Worker process launch did not complete.', { ctm_session_id: id, generation: nextGeneration });
      return failReceipt(error.code || 'session_setup_failed', error.message || 'Worker continuation could not start.', {
        restoreRow: !!originalSnapshot,
        archived,
        originalSnapshot,
        alias: recipe.route,
      });
    }
  }

  async function probeWorkerRoute({ route, model } = {}) {
    if (typeof route !== 'string' || !route.trim() || typeof model !== 'string' || !model.trim()) {
      return { generation_succeeded: false, code: 'route_model_required', message: 'route and model are required.' };
    }
    const deps = getDeps();
    try {
      const providers = await deps.listProviders();
      const row = route === 'anthropic-oauth' ? null : (providers || []).find((item) => item && item.id === route);
      const apis = Array.isArray(row && row.upstream_apis) ? row.upstream_apis : [];
      const agent = route === 'anthropic-oauth' || apis.includes('anthropic-messages') || apis.includes('openai-chat') ? 'claude' : 'codex';
      const resolved = await helpers.resolveRoute({ route, model, agent });
      if (!deps.oauthProxySupervisor.isRunning()) {
        const started = deps.oauthProxySupervisor.start();
        if (!started || started.ok === false) throw Object.assign(new Error('could not start the route proxy'), { code: 'proxy_unready' });
      }
      await helpers.waitForProxyHealth(helpers.readinessBudgetMs || 2500);
      await helpers.pushRoutesIfNeeded(resolved.alias);
      const result = await deps.oauthProxySupervisor.probeRouteGeneration(resolved.alias, { model: resolved.model, timeoutMs: 30_000 });
      const safe = {
        generation_succeeded: result && result.generation_succeeded === true,
        http_status: Number.isInteger(result && result.http_status) ? result.http_status : null,
      };
      const failure = _safeFailure(result);
      if (failure) safe.failure = failure;
      if (safe.generation_succeeded) admission.onUpstreamReady(resolved.alias);
      return safe;
    } catch (error) {
      return { generation_succeeded: false, code: error.code || 'generation_probe_failed', message: error.message || 'Generation probe failed.' };
    }
  }

  function markAgentConsumed(ctmSessionId) {
    const id = String(ctmSessionId || '');
    if (!(helpers.validSessionId ? helpers.validSessionId(id) : /^[0-9a-f-]{36}$/i.test(id))) return false;
    const deps = getDeps();
    const row = deps.dbModule.getWorkerSession(id);
    if (!row) return false;
    const runtime = parseJson(row.runtime_json, {});
    const receipts = _receipts(runtime);
    const index = receipts.findIndex((item) => Number(item.generation) === Number(row.generation || 1) && item.state !== 'blocked');
    if (index < 0 || receipts[index].state === 'terminal' || receipts[index].agentConsumedAt) return false;
    const session = deps.getSession(id);
    if (!session || !session._workerTurnCounter || Number(session._workerTurnCounter.count || 0) < 1) return false;
    const now = new Date().toISOString();
    receipts[index] = { ...receipts[index], state: 'agent_consumed', agentConsumed: true, agentConsumedAt: now };
    runtime.continuations = receipts.slice(-RECEIPT_LIMIT);
    return _writeRuntime(deps.dbModule, id, runtime);
  }

  function restoreQuotaHoldsAtBoot() {
    const deps = getDeps();
    let rows = [];
    try { rows = deps.dbModule.listLatestTerminalWorkerSessionsByRoute() || []; }
    catch (error) { console.warn('[delegate-worker] quota hold restore read failed:', error && error.message); return 0; }
    const latestByRoute = new Map();
    for (const row of rows) {
      const prior = latestByRoute.get(row.route_alias);
      if (!prior || String(row.terminal_at || '') > String(prior.terminal_at || '')) latestByRoute.set(row.route_alias, row);
    }
    let restored = 0;
    for (const row of latestByRoute.values()) {
      let failure;
      try { failure = row.failure_json ? JSON.parse(row.failure_json) : null; } catch { failure = null; }
      if (!failure || failure.class !== 'quota') continue;
      // Count only holds this process actually applied -- a route it already touched since
      // listen is skipped by the guard, and must not be reported as restored.
      if (admission.restoreQuotaHold(row.route_alias, failure, { observedAtMs: Date.parse(row.terminal_at) })) restored++;
    }
    return restored;
  }

  return { resumeWorkerSession, probeWorkerRoute, restoreQuotaHoldsAtBoot, markAgentConsumed };
}

module.exports = {
  createWorkerContinuation, stricterPosture, validCallerToolUseId,
  // The bounded resume wait, and the exit-in-progress predicate it guards (test seam).
  RESUME_EXIT_WAIT_MS, exitInProgress,
  // Test seams (never production entry points): the busy-write retry and its budget constants.
  _createBusyWriteRetry, _resumeWriteRefusal, RESUME_WRITE_BUSY_BUDGET_MS, RESUME_WRITE_BUSY_DELAYS_MS,
};
