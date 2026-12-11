'use strict';

// The ONE mapping from a budget-admission refusal to the refusal a bound CLI reads off the wire.
//
// Why it exists: every refusal used to answer 403 with its bare refusal code, and the installed
// Claude CLI renders a 403 as an authentication failure ("Failed to authenticate"), so a locally
// enforced stop sent the worker chasing a credential problem that does not exist. A local stop is
// not an authorization decision: the caller presented a valid token and CTM simply will not spend
// another provider request on it. Such a refusal is a 400 invalid_request_error carrying the stop
// kind as its stable machine code; the caller adds `x-should-retry: false` so no client retries a
// spent budget (409/429/5xx are rejected precisely because the SDKs retry those).
//
// Contract: pure, no I/O, no imports. Classification is an EXACT membership test over the codes CTM
// itself produces (lib/model-proxy/request-budget.js STOP_KINDS + the identity/endpoint refusals
// from tokens.admitRequest). The local-stop subset is restated here so this leaf never requires the
// budget module (request-budget must never import this file); the unit test pins the subset against
// the real STOP_KINDS. Upstream text is never inspected -- a provider's own 403 stays the provider's
// 403, and no pattern over an error message can promote it to a local stop.

// Local terminal stops: the generation is over (or CTM cannot account for it), the caller's token is
// intact, and repeating the same request changes nothing. Each keeps its own code on the wire.
//   * provider_request_budget / provider_output_budget -- a configured limit was reached;
//   * worker_deadline_exceeded / worker_absolute_deadline_exceeded -- active and 24 h lifetimes;
//   * worker_clock_unavailable -- this host has no readable OS awake clock;
//   * model_output_limit_exhausted -- truncation without action;
//   * worker_budget_storage_error -- the generation's own journal is broken;
//   * route_contract_failed -- the route broke its output contract;
//   * worker_lead_stop -- the lead stopped this worker.
//   * worker_finalization_exhausted -- the generation's ONE finalizing request was already
//     admitted (or has completed), so no further provider call is possible;
//   * worker_output_allowance_incompatible -- the request's own protocol minimum (a valid
//     manual thinking budget needs budget_tokens+1 output tokens) cannot fit the cap CTM could
//     admit, so CTM refuses instead of silently changing the caller's thinking.
// Everything else -- a token/binding mismatch, an endpoint-authorization refusal, an unusable
// recovered identity (worker_token_lost) and any code this build does not know -- keeps today's
// exact 403 refusal.
const LOCAL_TERMINAL_STOPS = new Set([
  'provider_request_budget',
  'provider_output_budget',
  'worker_deadline_exceeded',
  'worker_absolute_deadline_exceeded',
  'worker_clock_unavailable',
  'model_output_limit_exhausted',
  'worker_budget_storage_error',
  'route_contract_failed',
  'worker_lead_stop',
  'worker_finalization_exhausted',
  'worker_output_allowance_incompatible',
]);

// One short sentence per stop, addressed to whoever reads the CLI error: what stopped, and that no
// provider call was made. The stop kind is named in parentheses because the installed CLI renders
// `error.message` and never the `error.code` field (measured: the lead's cli-error probe prints
// "API Error: 400 <message>"), so the machine reason has to survive in the visible line too. No
// token, credential, path or upstream text ever appears here.
const MESSAGES = Object.freeze({
  provider_request_budget: 'This worker generation spent its provider-request budget (provider_request_budget); the request was refused before any provider call.',
  provider_output_budget: 'This worker generation spent its output-token budget (provider_output_budget); the request was refused before any provider call.',
  worker_deadline_exceeded: 'This worker generation reached its active work deadline (worker_deadline_exceeded); the request was refused before any provider call.',
  worker_absolute_deadline_exceeded: 'This worker generation reached its absolute lifetime limit (worker_absolute_deadline_exceeded); the request was refused before any provider call.',
  worker_clock_unavailable: 'This host has no readable OS awake clock (worker_clock_unavailable), so the generation stopped instead of charging wall-clock time.',
  model_output_limit_exhausted: 'The model was truncated repeatedly without acting (model_output_limit_exhausted), so this worker generation stopped.',
  worker_budget_storage_error: 'This worker generation\'s budget could not be recorded (worker_budget_storage_error), so the request was refused.',
  route_contract_failed: 'The route reported more output than this generation reserved (route_contract_failed), so the generation stopped.',
  worker_lead_stop: 'The lead stopped this worker (worker_lead_stop), so the request was refused.',
  worker_finalization_exhausted: 'This worker generation already admitted its one final report request (worker_finalization_exhausted); no further provider call was made.',
  worker_output_allowance_incompatible: 'The output allowance CTM could admit cannot fit this request\'s configuration (worker_output_allowance_incompatible); no provider call was made.',
});

/**
 * @param {string} code the refusal code reported by tokens.admitRequest / budget.admit
 * @returns {{status: 400|403, type: string, code: string, message: string}} a known local terminal
 *   stop answers 400 invalid_request_error with its own code; everything else keeps the exact 403
 *   refusal it has today (type and message are the code), including an unknown code -- fail closed.
 */
function budgetRefusalResponse(code) {
  // A non-string is never promoted, and its value is never echoed into the response body.
  const text = typeof code === 'string' ? code : '';
  if (!LOCAL_TERMINAL_STOPS.has(text)) return { status: 403, type: text, code: text, message: text };
  return { status: 400, type: 'invalid_request_error', code: text, message: MESSAGES[text] };
}

module.exports = { budgetRefusalResponse };
