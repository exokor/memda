'use strict';

function projectWorkerResumeResult(result, { ctmSessionId } = {}) {
  const code = (result && (result.code || result.error)) || '';
  const out = {
    accepted: Boolean(result) && result.accepted === true,
    code,
    message: (result && (result.message || result.detail || (result.blocker && result.blocker.message))) || '',
  };
  if (typeof result?.ctm_session_id === 'string') out.ctm_session_id = result.ctm_session_id;
  else if (typeof ctmSessionId === 'string' && /^[A-Za-z0-9._:@/+\-]{1,160}$/.test(ctmSessionId)) out.ctm_session_id = ctmSessionId;
  if (result && typeof result.status === 'string') out.status = result.status;
  if (result && Number.isInteger(result.generation)) out.generation = result.generation;
  if (result && typeof result.agent_consumed === 'boolean') out.agent_consumed = result.agent_consumed;
  if (typeof result?.delegation_invocation_id === 'string' && /^[A-Za-z0-9._:@/+\-]{1,160}$/.test(result.delegation_invocation_id)) {
    out.delegation_invocation_id = result.delegation_invocation_id;
  }
  if (typeof result?.client_message_id === 'string' && /^[A-Za-z0-9._:@/+\-]{1,160}$/.test(result.client_message_id)) {
    out.client_message_id = result.client_message_id;
  }
  out.worker_provider_turn_id = typeof result?.worker_provider_turn_id === 'string'
      && /^[A-Za-z0-9._:@/+\-]{1,160}$/.test(result.worker_provider_turn_id) ? result.worker_provider_turn_id : null;
  if (result && typeof result.retryable === 'boolean') out.retryable = result.retryable;
  // A resume refused with `worker_exit_unknown` carries `indeterminate: true` — CTM could not
  // confirm the prior exit, so the refusal is not a clean "not busy". Pass the flag through
  // rather than dropping it from the allowlist.
  if (typeof result?.indeterminate === 'boolean') out.indeterminate = result.indeterminate;
  for (const key of ['retry_after_ms', 'reason', 'until', 'route']) if (result && typeof result[key] !== 'undefined') out[key] = result[key];
  if (typeof result?.worker_profile === 'string') out.worker_profile = result.worker_profile;
  if (typeof result?.capability_revision === 'string' || result?.capability_revision === null) out.capability_revision = result.capability_revision;
  if (result && typeof result.request_budget !== 'undefined') out.request_budget = result.request_budget;
  for (const key of ['next_step', 'lease', 'task_requests', 'base_requests', 'spend_usd']) if (result && result[key] != null) out[key] = result[key];
  if (Array.isArray(result?.owned_paths)) out.owned_paths = result.owned_paths;
  if (typeof result?.owned_paths_changed === 'boolean') out.owned_paths_changed = result.owned_paths_changed;
  return out;
}

module.exports = { projectWorkerResumeResult };
