'use strict';

const queuePolicy = require('../queue-session-policy');
const execProfile = require('./worker-exec-profile');
const { LEASE_CEILING } = require('../model-proxy/request-budget');
const { checkTaskCard } = require('./task-card');
const { policyFromValues } = execProfile;

async function prepareWorkerResume({ id, recipe, workerProfile, task, row, parentId, deps, helpers, blocked }) {
  const fail = (...args) => ({ ok: false, result: blocked(...args) });
  let queueOrigin;
  try {
    ({ queueOrigin } = await admitQueueResume({ row, parentId, recipe, deps, helpers }));
  } catch (error) {
    return fail(error.code || 'queue_model_unproven', 'Queue continuation policy could not be satisfied.', { ctm_session_id: id });
  }
  // A dsh worker is an ACP child, and this path
  // relaunches an argv CLI against its provider transcript. Until ACP session/resume is wired here,
  // refuse explicitly instead of launching the wrong process.
  if (recipe.agent === 'dsh') {
    return fail('worker_resume_unsupported', 'A DeepSeek Harness worker cannot be resumed yet; delegate a new worker with the correction.', { ctm_session_id: id, retryable: false });
  }
  const oldProfile = recipe.workerProfile || 'legacy';
  // A review recipe is
  // capability-pinned exactly like an implementation one.
  if ((oldProfile === 'implementation' || oldProfile === 'review') && !recipe.capabilityRevision && recipe.capabilityBasis !== 'route-default-v1') {
    const harness = recipe.harness || (recipe.agent === 'codex' ? 'codex-cli' : 'claude-code');
    return fail('worker_capability_unavailable', `The ${oldProfile} recipe for route "${recipe.route}", model "${recipe.model}", harness "${harness}" has no pinned capability revision. Qualify this route before retrying.`, { ctm_session_id: id });
  }
  // A resume may not CHANGE a worker's profile through this path. Allowed: no profile
  // supplied, the SAME profile, or the single legacy -> implementation upgrade below (which
  // this rule exempts). Everything else -- review -> implementation, implementation -> review,
  // legacy -> review -- is refused with the same code.
  const profileChanged = workerProfile !== undefined && workerProfile !== oldProfile;
  const legacyImplementationUpgrade = workerProfile === 'implementation' && oldProfile === 'legacy';
  if (profileChanged && !legacyImplementationUpgrade) {
    return fail('worker_profile_downgrade', 'A worker cannot change its profile through resume.', { ctm_session_id: id });
  }
  // A resume may
  // carry a task card. Validate it against the worker's STORED profile (its class default) with
  // the same checker the create path uses -- BEFORE any archive/destroy/mint/row write, so a
  // malformed card refuses with task_invalid (400) and starts nothing. A valid card is persisted
  // under runtime_json.resumeTask = { generation, task } (this runtime has no per-generation
  // `generations[].task` slot to hang it on: `generations[]` holds only the REPLACED
  // generations' terminal facts).
  const resumeTaskCard = checkTaskCard(task, { workerProfile: oldProfile });
  let effectiveRecipe = recipe;
  let preflightResolved = null;
  // A review recipe re-resolves its route/model on every resume exactly like an
  // implementation one, so a route that no longer resolves identically is refused with
  // worker_recipe_mismatch even when the recipe carries no pinned capability revision (a
  // route-default-v1 basis). The legacy -> implementation UPGRADE inside the guard stays
  // implementation-only -- its condition is already false for a review row.
  if (workerProfile === 'implementation' || recipe.capabilityRevision || oldProfile === 'implementation' || oldProfile === 'review') {
    const harness = recipe.harness || (recipe.agent === 'codex' ? 'codex-cli' : 'claude-code');
    try {
      preflightResolved = preflightResolved || await helpers.resolveRoute({ route: recipe.route, model: recipe.model, agent: recipe.agent });
    } catch {
      return fail('worker_recipe_mismatch', 'Stored worker route/model cannot be resolved for continuation.', { ctm_session_id: id });
    }
    if (!preflightResolved || preflightResolved.alias !== recipe.route || preflightResolved.model !== recipe.model) {
      return fail('worker_recipe_mismatch', 'Stored worker route/model no longer resolves identically.', { ctm_session_id: id });
    }
    if ((workerProfile === 'implementation' || oldProfile === 'implementation')
        && (oldProfile === 'legacy' || recipe.capabilityBasis === 'route-default-v1')) {
      const selection = require('./worker-capability-selection');
      const chosen = selection.forLaunch({ workerProfile: 'implementation', capabilities: preflightResolved.workerCapabilities, modelId: recipe.model, harness });
      if (chosen.error) return fail(chosen.error, `Capability records for route "${recipe.route}", model "${recipe.model}", harness "${harness}" are unsafe.`, { ctm_session_id: id });
      // Legacy -> implementation upgrade of a pre-profile row: the route's current profile (else baseline) limits.
      const upgraded = execProfile.resolveExecutionProfile({ routeProfile: preflightResolved.executionProfile, harness, proxied: true });
      effectiveRecipe = {
        ...recipe,
        workerProfile: 'implementation',
        maxTurns: execProfile.cliMaxTurns(upgraded.values, true),
        executionProfile: { ...upgraded, lease: { current: 1, ceiling: LEASE_CEILING } },
        ...(chosen.revision ? { capabilityRevision: chosen.revision } : { capabilityRevision: '' }),
        ...(chosen.basis ? { capabilityBasis: chosen.basis } : { capabilityBasis: '' }),
        effort: chosen.effort || recipe.effort,
        requestPolicy: policyFromValues(upgraded.values),
      };
    } else if ((workerProfile === 'implementation' || oldProfile === 'implementation' || oldProfile === 'review') && recipe.capabilityRevision) {
      const pinned = require('./worker-capability-selection').selectCapability({ capabilities: preflightResolved.workerCapabilities, modelId: recipe.model, harness });
      if (!pinned || String(pinned.revision) !== String(recipe.capabilityRevision)) {
        return fail('worker_capability_changed', 'The pinned worker capability changed or is no longer available.', { ctm_session_id: id });
      }
    }
  }
  return { ok: true, oldProfile, resumeTaskCard, effectiveRecipe, preflightResolved, queueOrigin };
}

async function admitQueueResume({ row, parentId, recipe, deps, helpers }) {
  // Queue ancestry is retained as provenance and the child/parent/root recipe binding
  // is still checked, but the resumed worker's model is its ORIGINAL stored recipe model, re-resolved
  // by the ordinary `_resolveRoute` path below -- never substituted with a queue-model pin, and
  // never gated on a queue-only Codex binary proof.
  const queueOrigin = await queuePolicy.continuationOrigin(row, parentId, deps.dbModule);
  if (!queueOrigin && recipe.queueOriginRootId) throw queuePolicy.refusal('queue_origin_unproven');
  return { queueOrigin };
}

module.exports = { prepareWorkerResume, admitQueueResume };
