'use strict';

// Output/error schema fragments for the delegated-worker MCP tools, kept out of
// mcp-contract.js (file-size ratchet); mcp-contract.js re-exports them.

// The structured error body
// memda_delegate_implementation now throws (via worker-delegate-args.js's
// routeThrottledError, mirrored by mcp-server.js's tools/call catch-all rendering it as
// `isError:true` text) when CTM's admission gate refuses the launch -- declared here so the
// contract names reason/retry_after_ms/until/recent_throttles/route explicitly, the same fields the
// delegate skill's templates already tell the lead to report. Not a TOOL_OUTPUT_SCHEMA
// entry (those describe a SUCCESSFUL structuredContent shape; this is the error-text body),
// kept alongside DELEGATE_IMPLEMENTATION_OUTPUT_SCHEMA for that reason.
const ROUTE_THROTTLED_ERROR_SCHEMA = {
  type: 'object',
  properties: {
    error: { type: 'string', enum: ['route_throttled'] },
    detail: { type: 'string' },
    reason: { type: 'string', enum: ['recent_429s', 'provider_retry_after', 'quota_held', 'unknown'] },
    retry_after_ms: { type: ['number', 'null'], description: 'ms until the hold clears; null when no clock is known (e.g. a quota hold with no reset)' },
    until: { type: ['string', 'null'], description: 'ISO timestamp the hold clears, or null' },
    recent_throttles: { type: 'integer' },
    route: { type: 'string' },
  },
  required: ['error', 'detail', 'reason', 'retry_after_ms', 'until', 'recent_throttles', 'route'],
  additionalProperties: true,
};

// The
// structured error body proxyHoldError() renders for CTM's two typed proxy refusals. The `hold`
// block is the episode: `since` is the FIRST refusal in it, `fallback_at` is `since + 60 s`, and
// `fallback_now:true` means the lead must stop waiting and fall back to the native lane.
// Every field is nullable -- proxyHoldError() renders `null` for anything it could not validate,
// so the shape is fixed even when CTM sent something unexpected.
const PROXY_HOLD_ERROR_SCHEMA = {
  type: 'object',
  properties: {
    error: { type: 'string', enum: ['proxy_unready', 'route_registry_unavailable'] },
    detail: { type: 'string' },
    hold: {
      type: 'object',
      properties: {
        route: { type: ['string', 'null'] },
        reason: { type: ['string', 'null'], enum: ['port_held', 'proxy_down', 'registry_unavailable', 'proxy_unready', null] },
        since: { type: ['string', 'null'], description: 'ISO timestamp of the FIRST refusal in this episode' },
        held_ms: { type: ['number', 'null'] },
        fallback_after_ms: { type: ['number', 'null'], description: '60000 (FALLBACK_AFTER_MS)' },
        fallback_at: { type: ['string', 'null'], description: 'ISO timestamp = since + fallback_after_ms' },
        fallback_now: { type: ['boolean', 'null'], description: 'true once now >= fallback_at: stop waiting, fall back' },
        detail: { type: ['string', 'null'] },
      },
      required: ['route', 'reason', 'since', 'held_ms', 'fallback_after_ms', 'fallback_at', 'fallback_now', 'detail'],
      additionalProperties: true,
    },
  },
  required: ['error', 'detail', 'hold'],
  additionalProperties: true,
};

// The structured error body memda_delegate_implementation
// throws (delegateArgsError, rendered `isError:true` text) when no route and no model were named
// and the default route cannot serve the requested agent. eligible[] is at most 5 routes that
// CAN serve that agent (one per route; keyed, then direct, then route id); Memda never picks one -- the lead names it.
const DEFAULT_ROUTE_NOT_SERVABLE_ERROR_SCHEMA = {
  type: 'object',
  properties: {
    error: { type: 'string', enum: ['default_route_not_servable'] },
    detail: { type: 'string' },
    agent: { type: 'string', enum: ['claude', 'codex'] },
    default: {
      type: 'object',
      properties: {
        route: { type: 'string' },
        model: { type: 'string' },
        agents: { type: 'array', items: { type: 'string', enum: ['claude', 'codex'] } },
      },
      required: ['route', 'model', 'agents'],
      additionalProperties: true,
    },
    eligible: {
      type: 'array',
      maxItems: 5,
      items: {
        type: 'object',
        properties: {
          route: { type: 'string' },
          model: { type: 'string' }, // '' when the route has no default model; choose from models[]
          models: { type: 'array', maxItems: 3, items: { type: 'string' } },
          identity_id: { type: ['string', 'null'] },
          reason: { type: 'string' },
        },
        required: ['route', 'model', 'identity_id', 'reason'],
        additionalProperties: true,
      },
    },
  },
  required: ['error', 'agent', 'default', 'eligible'],
  additionalProperties: true,
};

// getWorkerStatus's pure read of the worker row's retention stamps
// ('' until set) plus the configured fallback window (the schema was missing it).
const WORKER_RETENTION_SCHEMA = {
  type: 'object',
  properties: {
    terminal_at: { type: 'string' },
    consumed_at: { type: 'string' },
    acknowledged_at: { type: 'string' },
    hide_at: { type: 'string' },
    retain_ms: { type: 'number' },
  },
  required: ['terminal_at', 'consumed_at', 'acknowledged_at', 'hide_at', 'retain_ms'],
  additionalProperties: true,
};

module.exports = { ROUTE_THROTTLED_ERROR_SCHEMA, PROXY_HOLD_ERROR_SCHEMA, DEFAULT_ROUTE_NOT_SERVABLE_ERROR_SCHEMA, WORKER_RETENTION_SCHEMA };
