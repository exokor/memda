'use strict';

const { terminalBudgetFailure, budgetEvidence } = require('../model-proxy/request-budget');
const { readStopRecord } = require('../model-proxy/request-budget-store');
const { ANTHROPIC_OAUTH_ALIAS } = require('../model-proxy/routes');

// A proxied worker routes through CTM's model proxy, which owns its budget; the legacy OAuth route and policy-less recipes are proxyless.
function isProxiedRecipe(recipe) {
  return !!(recipe && recipe.requestPolicy && recipe.route !== ANTHROPIC_OAUTH_ALIAS);
}

// A CREDENTIAL RELEASE,
// not a generation verdict. lib/session-create/worker-boot-retire.js#releaseWorkerCredential
// journals its `stopWorkerToken` call through the SAME store a real budget stop uses, so a worker
// whose process simply ended (or whose CTM exited) carries `kind:'worker_exited'`
// (`requestedBy:'ctm-exit'`) in `runtime_json.requestBudget` -- and every reader below read that
// record as the generation's own failure, so report_ready workers read back as
// `failed worker_exited`, handing leads false failures. A worker whose own evidence is
// terminal keeps its own status; only a stop that says something about the WORK is a failure.
const CREDENTIAL_RELEASE_KINDS = new Set(['worker_exited']);
function isCredentialRelease(kind) {
  return CREDENTIAL_RELEASE_KINDS.has(String(kind || ''));
}

// Copy the proxy's journaled stop record into the worker row, so every later status read sees it.
// The copy is
// fenced by the numeric generation this call was HANDED -- the one the exit path read BEFORE the awaited
// journal read -- against the row's existing `Number(row.generation) || 1` interpretation. A row that is
// absent, or whose number moved while the read was in flight, is observed only: no merge and no write.
// This is a fence across one await on a numeric column, not a claim of physical launch identity and not
// a claim that a numeric generation can never be reused.
async function persistStopRecord(db, ctmSessionId, generation) {
  const record = await readStopRecord({ ctmSessionId, generation });
  if (!record) return null;
  try {
    const row = db.getWorkerSession(ctmSessionId);
    // Observation only: nothing is copied into a row this call cannot confirm still owns `generation`.
    if (!row || (Number(row.generation) || 1) !== generation) return record;
    let runtime = {};
    try { runtime = JSON.parse(row.runtime_json) || {}; } catch { /* expected: a malformed runtime row is treated as empty */ }
    // The merge is unchanged; the captured generation travels beside the patch as the existing helper's
    // storage predicate, so a row that advanced since the read above matches zero rows.
    db.updateWorkerSession(ctmSessionId, { runtime_json: JSON.stringify({ ...runtime, requestBudget: { ...(runtime.requestBudget || {}), stop: record, terminalCode: record.kind } }) }, { expectedGeneration: generation });
  } catch (error) {
    console.warn(`[worker-budget-setup] stop record not persisted (${String(error && error.code || 'persist_failed').slice(0, 48)})`);
  }
  return record;
}

function tokenOptions({ ctmSessionId, aliases, ttlMs, generation, modelId, routeId, harness, policy, capabilityRevision, capabilityBasis, delegationInvocationId }) {
  return {
    ctmSessionId, aliases, ttlMs, generation, modelId, routeId, harness,
    policyRevision: policy ? policy.revision : '', capabilityRevision: capabilityRevision || '', capabilityBasis: capabilityBasis || '', policy,
    ...(delegationInvocationId ? { delegationInvocationId } : {}),
  };
}

async function mintToken(supervisor, options, onError) {
  try { return await supervisor.mintWorkerToken(options); }
  catch (error) { throw onError(error); }
}

function initialSnapshot(generation, policy, capabilityRevision = '') {
  return policy ? {
    generation, policyRevision: policy.revision, capabilityRevision: capabilityRevision || '',
    requestCount: 0, knownOutputTokens: 0, reservedOutputTokens: 0,
    limits: policy, terminalCode: '',
  } : null;
}

// Proxied: persist the journaled stop (if any), then run(); proxyless (or no readable row): run() synchronously, as before.
// The numeric generation read BEFORE the await is retained across it and handed
// to run(), which never re-derives its target from a post-await status or runtime. The post-await recheck
// sits INSIDE the existing catch boundary (it is part of the returned chain), so an unreadable current row
// reports on the existing path and no callback runs -- including when the journal read returned null.
function retireAfterStopRecord(getDb, ctmSessionId, readRecipe, run) {
  let db = null, row = null;
  try { db = getDb(); row = db.getWorkerSession(ctmSessionId); } catch { row = null; /* expected: an unreadable row is handled as proxyless */ }
  if (!row || !isProxiedRecipe(readRecipe(row))) return run();
  const generation = Number(row.generation) || 1;
  return persistStopRecord(db, ctmSessionId, generation).then(() => {
    const current = db.getWorkerSession(ctmSessionId);
    if (!current || (Number(current.generation) || 1) !== generation) return;
    return run(generation);
  })
    .catch((error) => { console.warn(`[worker-budget-setup] retire after exit failed (${String(error && error.code || 'retire_failed').slice(0, 48)})`); /* REPORT: the row stays un-stamped; the boot reload retries */ });
}

function failure(runtime, fallbackCode = '', fallbackEvidence = null) {
  const budget = runtime && runtime.requestBudget;
  const journaled = budget && budget.terminalCode;
  // A journaled credential release is skipped here too — `persistStopRecord` copies
  // the stop's own kind into `requestBudget.terminalCode`, so a reader that only has that field would
  // otherwise invent the very failure the stop above stopped reporting. The caller's own evidence
  // (progressStop / noVerifiedWriteAction) then answers, exactly as it did before the release.
  const code = isCredentialRelease(journaled) ? fallbackCode : (journaled || fallbackCode);
  return code
    ? terminalBudgetFailure(code, journaled && !isCredentialRelease(journaled) ? budgetEvidence(code, budget) : fallbackEvidence || {})
    : null;
}

function failureForGeneration(runtime, generation) {
  const journaled = runtime && runtime.requestBudget && runtime.requestBudget.stop;
  // The credential release is not this generation's verdict, whatever else the row
  // says — fall through to the progress-stop / legacy evidence below instead of returning it.
  if (journaled && !isCredentialRelease(journaled.kind) && journaled.kind && Number(journaled.generation) === Number(generation)) {
    const { limit, used, unit, lease, leaseCeiling } = journaled;
    return terminalBudgetFailure(journaled.kind, { limit, used, unit, lease, leaseCeiling, stop: journaled });
  }
  const stop = runtime && runtime.progressStop;
  const legacy = runtime && runtime.noVerifiedWriteAction;
  const stopped = Number(stop && stop.generation) === Number(generation) && stop.terminalCode;
  const fallback = stopped ? stop.terminalCode : (Number(legacy && legacy.generation) === Number(generation) ? legacy.terminalCode : '');
  return failure(runtime, fallback, stopped ? { limit: stop.limit, used: stop.used } : fallback ? { limit: legacy.limit, used: legacy.noWriteTurns } : null);
}

function receiptEvidence(budget) {
  return {
    provider_requests: (budget && budget.requestCount) ?? null,
    known_output_tokens: (budget && budget.knownOutputTokens) ?? null,
    reserved_output_tokens: (budget && budget.reservedOutputTokens) ?? null,
    consecutive_truncations: (budget && budget.consecutiveTruncationsNoAction) ?? null,
    request_budget_code: budget && budget.terminalCode || '',
    capability_revision: budget && budget.capabilityRevision || '',
  };
}

async function mintInitialToken(supervisor, { sessionId, alias, model, harness, ttlMs, policy, capabilityRevision, capabilityBasis, delegationInvocationId }, onError) {
  return mintToken(supervisor, tokenOptions({
    ctmSessionId: sessionId, aliases: [alias], ttlMs, generation: 1,
    modelId: model, routeId: alias, harness, policy, capabilityRevision, capabilityBasis, delegationInvocationId,
  }), onError);
}

module.exports = { tokenOptions, mintToken, mintInitialToken, initialSnapshot, failureForGeneration, receiptEvidence, isProxiedRecipe, persistStopRecord, retireAfterStopRecord, isCredentialRelease };
