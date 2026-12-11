'use strict';

/**
 * Pure scanner over Codex rollout JSONL text.
 *
 * A Codex tool call is opened by a `response_item` record whose payload.type is
 * one of OPEN_TYPES (carrying payload.call_id, payload.name) and closed by a
 * later record with the same call_id whose payload.type is one of CLOSE_TYPES.
 * Turn boundaries arrive as `event_msg` records with payload.type
 * `task_started` / `task_complete`.
 *
 * No fs, no clock: every op carries `at` parsed from the record's own
 * timestamp, and baselineOpenCalls takes `now` from its caller.
 */

const CODEX_TOOL_CALL_MAX_MS = 2 * 3600_000;

const OPEN_TYPES = new Set(['function_call', 'custom_tool_call', 'local_shell_call']);
const CLOSE_TYPES = new Set(['function_call_output', 'custom_tool_call_output', 'local_shell_call_output']);

/**
 * @typedef {{op:'tool-open', callId:string, name:string, at:number}
 *         | {op:'tool-close', callId:string, at:number}
 *         | {op:'turn-start', at:number} | {op:'turn-end', at:number}} ToolOp
 */

/**
 * Ops in file order.
 * Prefilter: skip a line unless it contains '"call_id"', '"task_started"' or '"task_complete"'.
 * Unparseable lines are skipped (expected: a partial line).
 * name = String(payload.name || payload.type).slice(0, 64); at = Date.parse(record.timestamp) || 0.
 * @param {string} text
 * @returns {ToolOp[]}
 */
function scanToolCallText(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const ops = [];
  for (const line of text.split('\n')) {
    if (
      line.indexOf('"call_id"') === -1 &&
      line.indexOf('"task_started"') === -1 &&
      line.indexOf('"task_complete"') === -1
    ) {
      continue;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue; /* expected: partial or non-JSON line */
    }
    if (!record || typeof record !== 'object') continue;
    const payload = record.payload;
    if (!payload || typeof payload !== 'object') continue;
    const at = Date.parse(record.timestamp) || 0;
    if (record.type === 'response_item') {
      const callId = payload.call_id;
      if (typeof callId !== 'string' || callId.length === 0) continue;
      if (OPEN_TYPES.has(payload.type)) {
        ops.push({
          op: 'tool-open',
          callId,
          name: String(payload.name || payload.type).slice(0, 64),
          at,
        });
      } else if (CLOSE_TYPES.has(payload.type)) {
        ops.push({ op: 'tool-close', callId, at });
      }
    } else if (record.type === 'event_msg') {
      if (payload.type === 'task_started') ops.push({ op: 'turn-start', at });
      else if (payload.type === 'task_complete') ops.push({ op: 'turn-end', at });
    }
  }
  return ops;
}

/**
 * Baseline ops from a tail. Returns only 'tool-open' ops for calls never
 * closed and never followed by a turn boundary in the text, whose record
 * timestamp is within maxMs of now.
 * @param {string} text
 * @param {{now?: number, maxMs?: number}} [options]
 * @returns {ToolOp[]}
 */
function baselineOpenCalls(text, { now, maxMs = CODEX_TOOL_CALL_MAX_MS } = {}) {
  if (typeof now !== 'number' || !Number.isFinite(now)) return [];
  const open = new Map();
  for (const op of scanToolCallText(text)) {
    if (op.op === 'tool-open') {
      open.set(op.callId, op);
    } else if (op.op === 'tool-close') {
      open.delete(op.callId);
    } else {
      // turn-start or turn-end: calls before a turn boundary are not in flight.
      open.clear();
    }
  }
  const out = [];
  for (const op of open.values()) {
    if (op.at > 0 && now - op.at <= maxMs) out.push(op);
  }
  return out;
}

module.exports = { scanToolCallText, baselineOpenCalls, CODEX_TOOL_CALL_MAX_MS };
