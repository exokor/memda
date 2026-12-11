'use strict';

const WORKER_FAILURE_SCHEMA = {
  type: ['object', 'null'],
  properties: {
    source: { type: 'string', enum: ['stream', 'exit', 'proxy'] },
    // `budget` joins the class enum -- a stop at a lease
    // limit is not a terminal failure, and the lead branches on it differently.
    class: { type: 'string', enum: ['transient', 'quota', 'terminal', 'budget'] },
    http_status: { type: ['integer', 'null'] },
    code: { type: 'string' },
    message: { type: 'string' },
    retry_after_ms: { type: ['integer', 'null'] },
    // Every failure carries its next step (what the lead should do next), and the
    // resumable verdict a budget stop owns.
    resumable: { type: 'boolean' },
    next_step: { type: 'string' },
    budget: {
      type: ['object', 'null'],
      properties: {
        kind: { type: ['string', 'null'] }, limit: { type: ['number', 'null'] }, used: { type: ['number', 'null'] }, unit: { type: ['string', 'null'] },
        lease: { type: ['integer', 'null'] }, lease_ceiling: { type: ['integer', 'null'] }, reason: { type: ['string', 'null'], enum: ['no_progress', 'ceiling', null] },
      },
      additionalProperties: true,
    },
  },
  additionalProperties: true,
};

const WORKER_PROGRESS_SCHEMA = {
  type: ['object', 'null'],
  properties: {
    scope: { type: ['string', 'null'] },
    at_ms: { type: ['number', 'null'] },
    files_changed: { type: ['integer', 'null'] },
    lines_added: { type: ['integer', 'null'] },
    lines_removed: { type: ['integer', 'null'] },
    untracked_files: { type: ['integer', 'null'] },
    fingerprint: { type: ['string', 'null'] },
    baseline_changed: { type: ['boolean', 'null'] },
    partial: { type: ['boolean', 'null'] },
    error: { type: ['string', 'null'] },
  },
  additionalProperties: true,
};

const WORKER_REQUEST_BUDGET_SCHEMA = {
  type: ['object', 'null'],
  properties: {
    generation: { type: 'integer' },
    policyRevision: { type: 'string' },
    capabilityRevision: { type: 'string' },
    requestCount: { type: 'integer' },
    knownOutputTokens: { type: 'integer' },
    reservedOutputTokens: { type: 'integer' },
    limits: { type: 'object', additionalProperties: true },
    terminalCode: { type: 'string' },
  },
  additionalProperties: true,
};

const WORKER_OBSERVABILITY_PROPERTIES = {
  request_budget: WORKER_REQUEST_BUDGET_SCHEMA,
  context_tokens: { type: ['integer', 'null'] },
  peak_context_tokens: { type: ['integer', 'null'] },
  compactions: { type: 'array', items: { type: 'object' } },
  provider_thread_id: { type: 'string' },
  agent_consumed: { type: 'boolean' },
  report_provisional: { type: 'boolean' },
  final_result: { type: ['string', 'null'] },
  progress: WORKER_PROGRESS_SCHEMA,
  tool_counts: { type: ['object', 'null'], additionalProperties: { type: 'integer' } },
  read_tool_calls: { type: ['integer', 'null'] },
  bash_calls: { type: ['integer', 'null'] },
  advisories: { type: 'array', items: { type: 'object', additionalProperties: true } },
  receipt_state: { type: ['string', 'null'] },
  event_receipts: { type: 'array', items: { type: 'object', additionalProperties: true } },
};

module.exports = { WORKER_FAILURE_SCHEMA, WORKER_PROGRESS_SCHEMA, WORKER_REQUEST_BUDGET_SCHEMA, WORKER_OBSERVABILITY_PROPERTIES };
