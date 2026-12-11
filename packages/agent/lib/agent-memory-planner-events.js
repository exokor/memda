'use strict';

// A planner FAILURE that
// is NOT this recall's own deadline is NAMED — one Memda runtime event, written through the caller's
// OWN `brainWrite` seam. That seam is the right one rather than a new wire: `appendRuntimeEvent` is
// already on the owner-call whitelist (brain/owner-call-whitelist.js), so the write lands on a
// read-write brain directly and on a read-only-brained caller through the brain owner — no CTM schema
// change, no new column. Only fixed codes travel: the planner error's own `code`/`name` (bounded here
// at 64 characters) and the planner's own duration. No value, query, prompt or exception message is
// ever written — a runtime event row has no summary/metrics column, so nothing else CAN ride it.
//
// This lives in its own pure leaf because `lib/agent-memory-tools.js` sits on its file-size ratchet
// (maxFileLines 1500, not frozen); the write needs no edge of its own, so it moves out rather than
// growing the caller.

const SOURCE = 'memda.memory-planner';
const EVENT_TYPE = 'planner_fallback_error';
// A thrown non-object (or an object naming neither a code nor a class) still writes a row; the bounded
// placeholder keeps the failure visible rather than silently absent.
const UNKNOWN_CODE = 'unknown';
const MAX_CODE_CHARS = 64;

// REPORT disposition (AGENTS.md §"silent catch"): a failed append is reported out of band — one fixed
// reason, the error's class only, never its message — and never breaks the recall.
function _reportWriteFailure(error) {
  const cls = error && error.name ? error.name : typeof error;
  console.error(`[agent-memory] catch (reason=planner_fallback_event_failed class=${cls})`);
}

// Fire-and-forget: the caller's result object is already built, so neither a synchronous throw nor a
// rejected promise from the write seam may escape here.
function recordPlannerFallbackEvent(deps, planErrorCode, plannerMs, sessionId) {
  const write = deps && typeof deps.brainWrite === 'function' ? deps.brainWrite : null;
  if (!write) return;
  const code = typeof planErrorCode === 'string' && planErrorCode
    ? planErrorCode.slice(0, MAX_CODE_CHARS)
    : UNKNOWN_CODE;
  const ms = Number.isFinite(plannerMs) && plannerMs > 0 ? Math.floor(plannerMs) : 0;
  const event = {
    source: SOURCE,
    event_type: EVENT_TYPE,
    status: code,
    duration_ms: ms,
    session_id: sessionId || null,
  };
  try {
    Promise.resolve(write('appendRuntimeEvent', event)).catch(_reportWriteFailure);
  } catch (error) {
    _reportWriteFailure(error);
  }
}

module.exports = { recordPlannerFallbackEvent };
