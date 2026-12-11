'use strict';

// Output schemas of the delegated-worker MCP tools, split out of mcp-contract.js.
const { ROUTE_THROTTLED_ERROR_SCHEMA, WORKER_RETENTION_SCHEMA } = require('./llm/worker-delegate-error-schemas');
const { WORKER_FAILURE_SCHEMA, WORKER_REQUEST_BUDGET_SCHEMA, WORKER_OBSERVABILITY_PROPERTIES } = require('./llm/worker-mcp-contract');
const { nativeLaunchConstraints } = require('./llm/native-delegate-selection');

const ANY_OBJECT_SCHEMA = { type: 'object', additionalProperties: true };

// Output
// shapes for the four delegated-worker tools, matching lib/api/sessions.js's
// POST /api/sessions/delegate (201 body) and GET /api/sessions/:id/worker-status exactly
// (see packages/agent/memory/ctm-context-client.js for the calls) -- explicit object schemas per
// property, never ANY_OBJECT_SCHEMA, so a host can validate structuredContent.
const WORKER_ROUTE_ENTRY_SCHEMA = {
  type: 'object',
  properties: {
    route: { type: 'string' },
    model: { type: 'string', description: 'The default-delegate model when this is the default route, else the first enabled registry model for this provider, else empty' },
    models: { type: 'array', items: { type: 'string' }, description: 'Every enabled model_registry model id for this provider (GET /api/models/registry); empty when the provider has none' },
    kind: { type: 'string' },
    upstream_apis: { type: 'array', items: { type: 'string', enum: ['anthropic-messages', 'openai-responses', 'openai-chat'] } },
    agents: { type: 'array', items: { type: 'string', enum: ['claude', 'codex', 'dsh'] } },
    // 'throttled'
    // means GET /api/sessions/delegate/admission names this route with a live hold
    // (throttled_until or quota_held), with its reason and refusal count.
    // 'open'/'throttled' now come from the
    // real circuit-breaker/admission state (route-rank.js's circuitFor/
    // admissionFor), replacing the old hard-coded 'unknown'.
    health: { type: 'string', enum: ['unknown', 'closed', 'open', 'throttled'] },
    throttled_until: { type: ['string', 'null'], description: 'ISO timestamp the throttle window on this route clears, or null when the route is not currently throttled' },
    quota_held: { type: 'boolean', description: 'True when CTM currently holds this route for quota; throttled_until remains null if no reset time is known' },
    reason: { type: ['string', 'null'], enum: ['recent_429s', 'provider_retry_after', 'quota_held', null], description: 'Why the route is held, or null when it is not' },
    refusals: { type: 'integer', description: 'Count of worker creates CTM refused on this route while held' },
    identity_id: { type: 'string', description: 'The (maker, family, version, tier) identity this route belongs to' },
    note: { type: 'string' },
    type: { type: 'string' },
  },
  required: ['route', 'models'],
  additionalProperties: true,
};

// The identity summary form (GET /api/models/identity grouped shape):
// carried on memda_list_worker_routes as `identities` alongside the flat
// `routes[]` above -- the same one-identity-feed projection every other
// surface reads, never a second normalisation.
const WORKER_IDENTITY_SUMMARY_SCHEMA = {
  type: 'object',
  properties: {
    identity_id: { type: 'string' },
    maker: { type: 'string' },
    family: { type: 'string' },
    version: { type: 'string' },
    tier: { type: 'string' },
    display_name: { type: 'string' },
    route_count: { type: 'integer' },
  },
  required: ['identity_id'],
  additionalProperties: true,
};

// The same fail-closed shape resolveWorkerModel() returns, surfaced
// on memda_list_worker_routes's `resolution` (query preview) and thrown as the
// structured error body of a failed memda_delegate_implementation resolution.
// The excluded[]/offers[] shapes shared by a successful
// identity-tier resolution (chosen + excluded + offers alongside ok:true)
// and the route_unavailable failure (excluded + offers alongside ok:false).
const RESOLUTION_EXCLUDED_ENTRY_SCHEMA = {
  type: 'object',
  properties: {
    registry_id: { type: 'string' },
    reason: { type: 'string', enum: ['circuit_open', 'throttled', 'recent_429s', 'provider_retry_after', 'quota_held', 'not_servable', 'variant', 'policy_offer_only'] },
    retry_after_ms: { type: ['number', 'null'] },
  },
  required: ['registry_id', 'reason'],
  additionalProperties: true,
};

const RESOLUTION_OFFER_ENTRY_SCHEMA = {
  type: 'object',
  properties: {
    route: { type: ['string', 'null'] },
    model: { type: ['string', 'null'] },
    variant: { type: 'string' },
    note: { type: 'string' },
  },
  additionalProperties: true,
};

const WORKER_MODEL_RESOLUTION_SCHEMA = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    route: { type: 'string' },
    model: { type: 'string' },
    matched_by: { type: 'string', enum: ['route_id', 'model_id', 'registry_id', 'family', 'display_name', 'identity'] },
    // The identity-tier fields -- present when
    // matched_by === 'identity', or (identity_id/excluded/offers) on a
    // route_unavailable failure.
    identity_id: { type: 'string' },
    revision: { type: 'string' },
    chosen: {
      type: 'object',
      properties: { registry_id: { type: 'string' }, reason: { type: 'string' } },
      additionalProperties: true,
    },
    excluded: { type: 'array', items: RESOLUTION_EXCLUDED_ENTRY_SCHEMA },
    offers: { type: 'array', items: RESOLUTION_OFFER_ENTRY_SCHEMA },
    code: { type: 'string', enum: ['model_unknown', 'model_ambiguous', 'route_unavailable'] },
    candidates: { type: 'array', items: { type: 'object' } },
    identities: { type: 'array', items: WORKER_IDENTITY_SUMMARY_SCHEMA, description: 'model_ambiguous (identity tier): candidate identities, not routes -- capped at 8' },
    suggestions: { type: 'array', items: { type: 'object' }, description: 'model_unknown: nearest identities sharing the phrase\'s family token, capped at 8' },
    tried: { type: 'array', items: { type: 'string' } },
  },
  required: ['ok'],
  additionalProperties: true,
};

const LIST_WORKER_ROUTES_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    default: {
      type: 'object',
      properties: {
        route: { type: 'string' },
        model: { type: 'string' },
        agents: { type: 'array', items: { type: 'string', enum: ['claude', 'codex', 'dsh'] } },
      },
      required: ['route', 'model'],
      additionalProperties: true,
    },
    routes: { type: 'array', items: WORKER_ROUTE_ENTRY_SCHEMA },
    // Grouped identity summaries alongside the
    // flat per-route listing above -- best-effort (never blocks the tool
    // when the identity read fails).
    identities: { type: 'array', items: WORKER_IDENTITY_SUMMARY_SCHEMA },
    resolution: WORKER_MODEL_RESOLUTION_SCHEMA,
  },
  required: ['default', 'routes'],
  additionalProperties: true,
};

// The per-key schemas of `native_launch_constraints`, defined ONCE and
// shared by the outer whitelist and the two documented SHAPES enforced inside it -- `known` carries
// all five fields, `unknown` carries only `state` plus an optional recognized harness `agent` and no
// pin field at all. One definition per enum, so the shape rules can never drift from the whitelist.
const NATIVE_LAUNCH_FIELD_SCHEMAS = {
  state: { type: 'string', enum: ['known', 'unknown'] },
  agent: { type: 'string', enum: ['codex', 'claude', 'opencode'], description: 'The lead\'s own harness (opencode = an OpenCode lead, whose native helper runs inside OpenCode) -- a native helper always runs on it; present whenever the resolved live lead reported one, even with an unknown pin' },
  kind: { type: 'string', enum: ['native', 'routed', 'inherit'], description: 'The launch class this lead was launched with: native = a model override, routed = the reserved worker alias, inherit = the lead\'s own model' },
  model: { type: 'string', description: 'The model the launch was configured with (empty = no model override was configured, which is not proof the lead will run the requested model; a routed class records the launch-time target snapshot, not the alias its role actually forces)' },
  effort: { type: ['string', 'null'], description: 'The configured Codex role effort: a bounded token, \'\' for a known "no role override", null when unknown or not applicable (Claude applies none)' },
};

const DELEGATE_IMPLEMENTATION_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    ctm_session_id: { type: 'string' },
    agent_session_id: { type: 'string' },
    report_path: { type: 'string' },
    route: { type: 'string' },
    model: { type: ['string', 'null'], description: 'The model the worker runs; for a native answer, the model the lead\'s own sub-agent tool should use (null = spawn without a model)' },
    agent: { type: 'string' },
    // Delegate-model precedence: every
    // success names its lane and the rung that decided. A native answer launched nothing.
    ok: { type: 'boolean', description: 'true on a native answer (nothing was launched)' },
    lane: { type: 'string', enum: ['routed', 'native'], description: 'routed = a worker session was launched; native = the lead spawns the helper itself with `model`' },
    source: { type: 'string', enum: ['explicit', 'session', 'default', 'vendor'], description: 'The rung that decided the model: named in the call, the lead\'s session pick, the agent default, or the vendor default' },
    harness: { type: ['string', 'null'], enum: ['claude-code', 'codex-cli', 'dsh-acp', null] },
    worker_profile: { type: ['string', 'null'], enum: ['legacy', 'implementation', 'review', null] },
    original_brief_sha256: { type: ['string', 'null'] },
    rendered_brief_sha256: { type: ['string', 'null'] },
    rendered_brief_path: { type: ['string', 'null'] },
    // Pass-through from the resolver's identity
    // tier when the delegate args resolved through it -- absent when the
    // caller named an exact route+model pair (no resolver call at all).
    identity_id: { type: 'string' },
    chosen_reason: { type: 'string', description: 'chosen.reason from the identity-tier resolution, e.g. auto-failover-from:<provider_id>; empty when not applicable' },
    offers: { type: 'array', items: RESOLUTION_OFFER_ENTRY_SCHEMA },
    // The explicit execution state, so a lead can never read `ok:true` as "a worker started".
    // resolved_native = a selection only (no CTM worker POST, no worker/report identity);
    // worker_started = CTM accepted a launch and returned the worker identity.
    execution_state: { type: 'string', enum: ['resolved_native', 'worker_started'], description: 'resolved_native = nothing was launched (the lead spawns its own native helper with `model`); worker_started = a separate worker process already started' },
    // The context boundary is the self-contained brief, never a replayed transcript. For
    // resolved_native this is the context the lead's native helper is INTENDED to receive; for
    // worker_started it is the context the launched worker was actually started with. The field
    // never claims a native worker already received anything -- nothing was launched.
    context_transport: { type: 'string', enum: ['brief'], description: 'How the task context travels: a self-contained brief file (never a replayed transcript). resolved_native = the context the lead\'s native helper is intended to be given; worker_started = the context the launched worker was started with' },
    // The effort the caller should apply to a native spawn (or the one the worker was launched
    // with); declared so a host validating structuredContent accepts a native selection answer.
    // Wording correction (a
    // source fact: Codex child_config.rs:119-121 copies the parent's effective reasoning,
    // :205-245 applies a configured per-agent default and returns the inherited value when both
    // overrides are absent, and the advertised model default only applies when a requested model
    // arrives without a requested effort, with role overrides running later (:62-74)). An empty
    // native effort therefore means OMIT the per-call override -- it is not a promise that the
    // model default is what the sub-agent runs.
    effort: { type: 'string', description: 'Native: the reasoning effort to pass to the lead\'s own sub-agent as a per-call override (empty = omit the per-call override, so the CLI\'s own inheritance/default and any configured role rule decide the value). Routed: the effort CTM was asked to apply.' },
    // The SANITIZED
    // descriptor of what the running lead process was launched with for its native subagents (from
    // CTM's resolved live-session pick). Declared so a host validating structuredContent accepts
    // it, and closed to exactly these five keys -- it can never carry env/argv/token/path data.
    // The lead's HARNESS and its PIN are two separate facts: `state:'known'` carries all five
    // fields, `state:'unknown'` carries only `state` plus the harness `agent` when the resolved
    // live lead reported one (an unknown pin proves nothing about the model, and a known harness
    // refuses a cross-harness native request on its own).
    native_launch_constraints: {
      type: 'object',
      description: 'What the running lead process was launched with for its own native subagents. state:\'known\' names the lead harness (agent), the launch class (kind) and the configured model/effort -- effort null = unknown, \'\' = a known "no role effort override"; a routed kind\'s model is the launch-time configured TARGET snapshot (that native role forces the reserved worker alias, and the live target may have moved since), never proof of the model a subagent consumed. state:\'unknown\' means applied pin evidence is unavailable: only state, plus agent when the resolved live lead reported its harness. Nothing about the model/effort is refused on an unknown pin, and it never means the requested model was applied; a harness mismatch is refused from the known agent alone. No agent means no recognized live-harness evidence was available (including older CTM responses).',
      properties: { ...NATIVE_LAUNCH_FIELD_SCHEMAS },
      required: ['state'],
      additionalProperties: false,
      // The two DOCUMENTED shapes, discriminated by a CONSTANT state, exactly like the native/routed
      // result variants below: `known` must carry all five fields, `unknown` may carry only state
      // plus the recognized harness -- so a payload that mixes them (an unknown pin with a pin
      // field, or a known pin missing one) matches neither alternative and is rejected.
      anyOf: [
        {
          type: 'object',
          properties: { ...NATIVE_LAUNCH_FIELD_SCHEMAS, state: { const: 'known' } },
          required: ['state', 'agent', 'kind', 'model', 'effort'],
          additionalProperties: false,
        },
        {
          type: 'object',
          properties: { state: { const: 'unknown' }, agent: NATIVE_LAUNCH_FIELD_SCHEMAS.agent },
          required: ['state'],
          additionalProperties: false,
        },
      ],
    },
  },
  // A launched worker, or a native answer that launched nothing, discriminated by a
  // CONSTANT lane + execution_state instead of two interchangeable alternatives:
  // `lane`/`execution_state` pin which state the payload describes, and each variant carries
  // that state's own required fields. additionalProperties stays true, and every property the
  // schema declared before is still declared above, so an existing caller that reads
  // lane/source/model alone keeps working.
  anyOf: [
    {
      type: 'object',
      properties: {
        ok: { const: true },
        lane: { const: 'native' },
        execution_state: { const: 'resolved_native' },
        context_transport: { const: 'brief' },
      },
      required: ['ok', 'lane', 'model', 'source', 'effort', 'execution_state', 'context_transport', 'native_launch_constraints'],
      additionalProperties: true,
    },
    {
      type: 'object',
      properties: {
        lane: { const: 'routed' },
        execution_state: { const: 'worker_started' },
        context_transport: { const: 'brief' },
      },
      required: ['ctm_session_id', 'report_path', 'route', 'model', 'agent', 'lane', 'execution_state', 'context_transport'],
      additionalProperties: true,
    },
  ],
  additionalProperties: true,
};

// Correction: the native answer's SHAPE is owned next to the schema that
// describes it, not inline in the dispatcher -- the dispatcher stays thin and the two can never
// drift. Pure (no I/O, no CTM call, no route listing): a native answer is a SELECTION, never a
// launch, so no worker/report identity is invented here.
//   resolved        -- resolveDelegateArgs()' native branch ({model, source, effort?})
//   execution       -- normalizeWorkerExecutionOptions() ({agent, harness, workerProfile})
//   requestedEffort -- the caller's explicit `effort` (undefined/'' when the call named none)
//   nativeConstraints -- the lead's applied native launch constraints (the sanitized
//                        descriptor the native guard returned); undefined reads as unknown, so a
//                        selection never claims more than what the running lead was launched with.
function buildNativeDelegateResult(resolved, execution, requestedEffort, nativeConstraints) {
  return {
    ok: true,
    lane: 'native',
    model: resolved.model,
    source: resolved.source,
    effort: requestedEffort || resolved.effort || '',
    execution_state: 'resolved_native',
    context_transport: 'brief',
    agent: execution.agent,
    harness: execution.harness,
    worker_profile: execution.workerProfile,
    native_launch_constraints: nativeLaunchConstraints(nativeConstraints),
  };
}

// `failure` is a machine-readable reason (null when status isn't 'failed').
// `testing` is dead (its dependency was never injected -- delegate-worker.js's getWorkerStatus
// now derives status from the worker's own event stream); `throttled` is new (a
// mid-stream retry signal, process still alive).
// The lease block a lead reads to decide a resume.
const LEASE_SCHEMA = {
  type: ['object', 'null'],
  properties: {
    current: { type: 'integer' }, ceiling: { type: 'integer' }, renewals: { type: 'array' }, scope: { type: 'string' },
    base_requests: { type: ['integer', 'null'] }, base_output_tokens: { type: ['integer', 'null'] },
    task_requests: { type: ['integer', 'null'] }, task_output_tokens: { type: ['integer', 'null'] },
    headroom_requests: { type: ['integer', 'null'] }, headroom_output_tokens: { type: ['integer', 'null'] },
    resume_accepted: { type: ['boolean', 'null'] },
  },
  additionalProperties: true,
};

// The status request_budget carries task-scoped stall counts (provider requests whose
// stream ended incomplete/aborted, and their summed duration) beside the shared budget keys.
const STATUS_REQUEST_BUDGET_SCHEMA = {
  ...WORKER_REQUEST_BUDGET_SCHEMA,
  properties: { ...WORKER_REQUEST_BUDGET_SCHEMA.properties, incomplete_streams: { type: 'integer' }, incomplete_stream_ms: { type: 'integer' } },
};

const WORKER_STATUS_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['starting', 'working', 'throttled', 'report_ready', 'failed', 'exited'] },
    generation: { type: 'integer' },
    harness: { type: ['string', 'null'], enum: ['claude-code', 'codex-cli', 'dsh-acp', null] },
    worker_profile: { type: ['string', 'null'], enum: ['legacy', 'implementation', 'review', null] },
    parent_ctm_session_id: { type: 'string' },
    report_path: { type: 'string' },
    report_present: { type: 'boolean' },
    turns: { type: ['integer', 'null'] },
    last_activity_at: { type: ['number', 'null'] },
    ...WORKER_OBSERVABILITY_PROPERTIES,
    report_text: { type: 'string' },
    report_text_truncated: { type: 'boolean' },
    // getWorkerStatus (lib/session-create/delegate-worker.js) already
    // returns these two fields; only the schema was missing them.
    exitCode: { type: ['integer', 'null'] },
    identity: { type: 'string' },
    // The machine-readable failure reason, and the canonical CTM parent
    // id. report_text_error surfaces a read failure on an existing report file (distinct
    // from report_present:false, which means no file at all).
    failure: WORKER_FAILURE_SCHEMA,
    report_text_error: { type: 'string' },
    // Which source report_text came from: report, last_message, or a successful
    // final provider result (status stays exited and report_present stays false).
    report_source: { type: ['string', 'null'], enum: ['report', 'last_message', 'final_result', null] },
    // The distinct `file:line` citation count of the text
    // report_source names -- null on a non-terminal status, never gated by include_report.
    report_citation_rows: { type: ['integer', 'null'], minimum: 0 },
    // The character count of that same text (after the 64 KiB
    // byte cap), null on a non-terminal status.
    report_chars: { type: ['integer', 'null'], minimum: 0 },
    // Present only when the report/last-message read threw --
    // the error code (or 'read_failed'), with both counts at 0.
    report_read_error: { type: 'string' },
    last_message_path: { type: 'string' },
    retention: WORKER_RETENTION_SCHEMA, poll_after_ms: { type: 'integer', minimum: 0 }, execution_profile: { type: 'object' }, // Retention; poll hint
    // Worker budget ledger: task-scoped provider
    // requests/output tokens across generations, the display-only task spend, the current
    // budget lease (scope: task), and the per-generation list.
    task_requests_so_far: { type: ['integer', 'null'] },
    task_output_tokens_so_far: { type: ['integer', 'null'] },
    spend: { type: ['object', 'null'] },
    // The CLI's own total_cost_usd beside (never added to) the journal-priced spend.usd.
    cli_reported_cost_usd: { type: ['number', 'null'] },
    request_budget: STATUS_REQUEST_BUDGET_SCHEMA,
    lease: LEASE_SCHEMA,
    // The lead posture this worker runs under -- the
    // status echo of the sandbox-parity contract (null when the recipe stored none).
    lead_posture: { type: ['object', 'null'] },
    // The terminal sentinel CTM writes next to the report (a lead may wait on the file).
    terminal_path: { type: 'string' },
    terminal_present: { type: 'boolean' },
    // Owned list, tool calls Claude Code denied, and the terminal diff audit against the owned list.
    owned_paths: { type: 'array', items: { type: 'string' } },
    denied_tool_calls: { type: 'array', items: { type: 'object', properties: { tool: { type: 'string' }, path: { type: ['string', 'null'] }, at_ms: { type: 'integer' } }, additionalProperties: true } },
    scope_violations: { type: 'array', items: { type: 'string' } },
    scope_violations_truncated: { type: 'boolean' },
    generations: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          generation: { type: 'integer' }, unit: { type: 'string', enum: ['turn', 'request'] }, turns: { type: ['integer', 'null'] },
          terminal_code: { type: 'string' }, lease: { type: ['integer', 'null'], minimum: 1, maximum: 12 },
        },
        additionalProperties: true,
      },
    },
  },
  required: ['status', 'report_path', 'report_present'],
  additionalProperties: true,
};

// Resume is a dedicated worker-process continuation -- code/message and
// generation evidence come from worker-resume's structured process-start/blocked result.
// A task_lease_ceiling refusal additionally carries next_step/lease/task_requests/base_requests.
const RESUME_WORKER_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    accepted: { type: 'boolean' },
    code: { type: 'string' },
    message: { type: 'string' },
    status: { type: 'string' },
    generation: { type: 'integer' },
    agent_consumed: { type: 'boolean' },
    retryable: { type: 'boolean' },
    // A resume refused with
    // `worker_exit_unknown` carries indeterminate: true -- CTM could not confirm the prior exit.
    indeterminate: { type: 'boolean' },
    worker_profile: { type: 'string', enum: ['legacy', 'implementation', 'review'] },
    capability_revision: { type: ['string', 'null'] },
    request_budget: WORKER_REQUEST_BUDGET_SCHEMA,
    // Present only on a route_throttled refusal (code === 'route_throttled') -- the same
    // hold fields CTM's create-path 503 carries, mirroring ROUTE_THROTTLED_ERROR_SCHEMA.
    retry_after_ms: { type: ['number', 'null'] },
    reason: { type: ['string', 'null'] },
    until: { type: ['string', 'null'] },
    route: { type: ['string', 'null'] },
    // The task-ceiling refusal's guidance and evidence.
    next_step: { type: 'string' },
    lease: { ...LEASE_SCHEMA, type: 'object' },
    task_requests: { type: 'integer' },
    base_requests: { type: 'integer' },
    // The task total spent, so a lead can say what the helper cost; null when unpriced.
    spend_usd: { type: ['number', 'null'] },
  },
  required: ['accepted', 'code', 'message'],
  additionalProperties: true,
};

// memda_worker_wait answers with the status payload plus why the wait ended.
// `woke_on` gains 'user_input' (the lead's own user typed) and 'advisory' (a no-write advisory was recorded), and
// the whole-set shape rides alongside -- `worker` (the woken worker's full status payload or
// null) and `workers[]` (one summary row per watched worker, or null for an unresolvable row).
const WORKER_WAIT_OUTPUT_SCHEMA = {
  ...WORKER_STATUS_OUTPUT_SCHEMA,
  properties: {
    ...WORKER_STATUS_OUTPUT_SCHEMA.properties,
    waited_ms: { type: 'integer', minimum: 0 },
    // 'watcher' = the parked wait's watcher saw the worker stuck, looping or
    // asking a question; 'watcher_unavailable' = it failed twice in a row and the lead is back
    // to plain-code wakes.
    // 'hook_armed' = a Claude lead whose worker's worker-watch hook is already armed -- CTM answers
    // at once instead of parking, and the lead ends its turn.
    woke_on: { type: 'string', enum: ['terminal', 'generation', 'advisory', 'attention', 'timeout', 'user_input', 'route_clear', 'watcher', 'watcher_unavailable', 'hook_armed'] },
    watcher_reason: { type: ['string', 'null'] },
    watcher_decisions: { type: 'array', items: { type: 'object', additionalProperties: true } },
    // non-null while a worker this wait
    // covered is still live -- it names that worker and says to call memda_worker_wait again
    // (or memda_stop_worker); null once every worker of the wait is terminal.
    lead_next_step: { type: ['string', 'null'] },
    route: { type: 'string' },
    admission: { type: ['object', 'null'], additionalProperties: true },
    worker: { type: 'object', additionalProperties: true },
    workers: { type: 'array', items: { anyOf: [
      { type: 'object', properties: { ctm_session_id: { type: 'string' }, status: { type: 'string' }, generation: { type: 'integer' }, terminal: { type: 'boolean' } }, additionalProperties: true },
      { type: 'null' },
    ] } },
  },
};

// The lead view:
// `memda_worker_status` and `memda_worker_wait` answer with the LEAD VIEW below by default
// (packages/agent/llm/worker-mcp-routing.js#leadView), and with today's full payload -- the
// WORKER_STATUS_OUTPUT_SCHEMA / WORKER_WAIT_OUTPUT_SCHEMA shapes -- when `verbose` is true.
// The lead view carries the fields a lead decides on and nothing else: the worker's status and
// identity, the report text ONCE per generation (CTM's report_previously_delivered decides, so a
// later read says report_delivered: true instead), the failure, the next step, the spend in usd
// and, for a whole-set wait, one summary row per watched worker.
//
// `additionalProperties: true` on purpose: the CTM refusal bodies (wait_args_conflict,
// wait_scope_unresolved, worker_status_failed) and the route-hold wait pass through the
// projection untouched -- they describe no worker, and the error/route keys are the answer.
// `required` stays at the one field every answer carries, so a host validating structuredContent
// accepts both the lead view and a verbose payload against this schema.
const WORKER_LEAD_VIEW_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', description: 'The worker\'s status: starting, working, throttled, report_ready, failed or exited (empty when the wait woke on no worker at all)' },
    woke_on: { type: 'string', enum: ['terminal', 'generation', 'advisory', 'attention', 'timeout', 'user_input', 'route_clear', 'watcher', 'watcher_unavailable'], description: 'Wait results only: why the wait ended' },
    ctm_session_id: { type: 'string', description: 'The worker this answer describes' },
    generation: { type: 'integer', description: 'The worker generation; 0 when the answer describes no worker' },
    report_text: { type: 'string', description: 'The report, handed over exactly ONCE per terminal generation (CTM stamps the delivery); absent on every later read of the same generation, which carries report_delivered instead. When no report file landed, this is the provider\'s final result -- still once' },
    report_truncated: { type: 'boolean', description: 'True when report_text was capped' },
    report_delivered: { type: 'boolean', description: 'Present and true when this generation\'s report was already handed to you: read report_path instead of waiting for the text again' },
    report_provisional: { type: 'boolean', description: 'Present and true when the worker is still running and this report_ready is its interim report: keep waiting' },
    report_superseded: { type: 'string', enum: ['finalization', 'final_answer'], description: 'Present when the worker\'s final answer supersedes an older report file at report_path: \'finalization\' when it came after the request limit (the final answer IS report_text), \'final_answer\' when the worker exited without rewriting the file in its last turn (advisory -- report_text is still the file, and the newer answer rides beside it as final_result, capped like report_text)' },
    report_path: { type: 'string' },
    failure: WORKER_FAILURE_SCHEMA,
    lead_next_step: { type: ['string', 'null'], description: 'Non-null while a worker this wait covered is still live: call memda_worker_wait again (or memda_stop_worker)' },
    // The newest
    // attention fact CTM recorded for this worker (the first refusal of a generation, or a report
    // written while the worker waits on its own background task) -- present only when there is one.
    attention: { type: ['object', 'null'], additionalProperties: true, description: 'The newest attention fact the worker recorded ({ kind, generation, tool, path, at_ms }); the wake line is a summary, this is the truth' },
    denied_tool_calls: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'The worker\'s refusals of this generation, deduped by tool+path ({ tool, path, at_ms })' },
    // The terminal completeness check -- the sites CTM's related-sites run found on the
    // worker's final diff that its ledger left with no disposition. The lead view PROJECTS it
    // (llm/worker-mcp-routing.js#completenessLeadView: state/reason, the two counts, and at most
    // three site strings); a verbose payload carries CTM's full block, whose `unaddressed` rows are
    // objects, so this declaration accepts both -- like `workers[]`, the union of the two shapes.
    // `state` is 'ok' | 'skipped' | 'error' (or 'pending' while a terminal worker's block is not
    // written yet); `reason` names the skip/error (`flag_off`, `review_profile`, `no_cwd`, `not_git`,
    // `no_changes`, `git_failed`, `budget_exceeded`).
    completeness: {
      type: 'object',
      additionalProperties: true,
      properties: {
        state: { type: 'string' },
        reason: { type: 'string' },
        candidates: { type: 'integer' },
        addressed: { type: 'integer' },
        unaddressed_count: { type: 'integer' },
        unaddressed: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'object' }] } },
      },
      description: 'The terminal completeness check for this generation: how many related sites the final diff surfaced, how many the worker\'s ledger addressed, and (at most three here) the sites it did not',
    },
    spend: { type: 'object', properties: { usd: { type: ['number', 'null'] } }, additionalProperties: true },
    workers: { type: 'array', description: 'Whole-set wait only: one summary row per watched worker', items: {
      type: 'object',
      properties: { ctm_session_id: { type: 'string' }, status: { type: 'string' }, terminal: { type: 'boolean' } },
      required: ['ctm_session_id', 'status', 'terminal'],
      additionalProperties: true,
    } },
  },
  required: ['status'],
  additionalProperties: true,
};

// The one input switch both worker read tools share.
const VERBOSE_INPUT = { type: 'boolean', default: false, description: 'true = today\'s full worker payload (receipts, budget, lease, watcher decisions, context counters, tool log); false/absent = the small lead view' };

// What `memda_worker_status` and `memda_worker_wait` DECLARE. The default answer is the
// lead view above; `verbose: true` answers with today's payload. The declaration is the UNION of the
// two shapes, derived from both so it cannot drift, so a host validating structuredContent accepts
// either one -- the contract tests pin every verbose property on this object
// (tests-integration/mcp-contract.test/init/01.js:466-545 and init/02.js:214-252), and `required`
// is the one field both shapes always carry (the lead view has no report_present, the verbose
// payload always has it).
const WORKER_READ_TOOLS_OUTPUT_SCHEMA = {
  type: 'object',
  // The lead view first, the verbose payload second: where the two declare the same key the verbose
  // declaration wins, because the contract goldens pin those exact shapes (the status enum, the
  // workers[] anyOf, the observability types). Only the lead-view-only keys (ctm_session_id,
  // report_truncated, report_delivered) come from the view.
  properties: { ...WORKER_LEAD_VIEW_OUTPUT_SCHEMA.properties, ...WORKER_WAIT_OUTPUT_SCHEMA.properties },
  required: ['status'],
  additionalProperties: true,
};

const WORKER_WAIT_TOOL = {
  name: 'memda_worker_wait',
  description: 'Block until a delegated worker reaches a terminal state or starts a new generation, or until wait_ms elapses (or, with route, until that route hold ends); returns the memda_worker_status payload plus woke_on. Use this instead of sleep loops or polling the report file, or when a watcher sees the worker stuck, looping or asking a question, or when your user types. A Claude lead whose worker is hook-armed gets woke_on "hook_armed" immediately and should end its turn.',
  inputSchema: {
    type: 'object',
    properties: {
      ctm_session_id: { type: 'string', description: 'The ctm_session_id returned by memda_delegate_implementation; omit it to wait on every live worker of yours at once' },
      wait_ms: { type: 'integer', default: 240000, minimum: 1000, maximum: 540000, description: 'Longest time to block, in milliseconds (default 240000)' },
      route: { type: 'string', minLength: 1, maxLength: 120, description: 'Route alias to wait on (from a route_throttled refusal\'s `route`); wakes with woke_on route_clear when its 429/quota hold ends. Mutually exclusive with ctm_session_id.' },
      verbose: VERBOSE_INPUT,
    },
    required: [],
  },
};

// memda_stop_worker result.
const WORKER_STOP_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    accepted: { type: 'boolean' },
    code: { type: 'string' },
    message: { type: 'string' },
    ctm_session_id: { type: 'string' },
    generation: { type: 'integer' },
    mode: { type: 'string' },
    status: { type: 'string', enum: ['stopping', 'stopped', 'terminal'] },
    stop_record_at_ms: { type: ['integer', 'null'] },
    next_step: { type: 'string' },
    // The stop verb's diagnostics, passed
    // through by resolveWorkerStopResult -- `process_stopped` (a signal was sent), `terminal_status`
    // (the row's terminal state) and `repaired` (the repair outcome: a status string, or true).
    process_stopped: { type: 'boolean' },
    repaired: { type: ['string', 'boolean'] },
    terminal_status: { type: 'string' },
  },
  required: ['accepted'],
  additionalProperties: true,
};

// memda_landing_wait's output schema, moved out of the size-frozen mcp-contract.js.
const LANDING_WAIT_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    job: { anyOf: [ANY_OBJECT_SCHEMA, { type: 'null' }] },
    woke_on: { type: 'string', enum: ['terminal', 'timeout'] },
  },
  required: ['job', 'woke_on'],
  additionalProperties: true,
};

module.exports = { LANDING_WAIT_OUTPUT_SCHEMA, WORKER_STOP_OUTPUT_SCHEMA, WORKER_WAIT_OUTPUT_SCHEMA, WORKER_WAIT_TOOL, LIST_WORKER_ROUTES_OUTPUT_SCHEMA, DELEGATE_IMPLEMENTATION_OUTPUT_SCHEMA, buildNativeDelegateResult, WORKER_STATUS_OUTPUT_SCHEMA, WORKER_LEAD_VIEW_OUTPUT_SCHEMA, WORKER_READ_TOOLS_OUTPUT_SCHEMA, VERBOSE_INPUT, RESUME_WORKER_OUTPUT_SCHEMA };
