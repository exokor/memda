'use strict';

// The two read-only wait tools (`memda_landing_wait`, `memda_worker_wait`)
// recompute their whole answer from CTM on every call, so a reachability failure in the middle
// of one is safe to re-issue with the caller's remaining budget. A CTM restart kills the Memda
// daemon (it is CTM's child) but not the stdio proxy (Claude Code's child), so the loop lives
// in the proxy -- these two functions are it, with every side effect injected so the loop is
// unit-testable without a daemon.
//
// The classifier lives here too: one definition of "the CTM leg is unreachable" is shared by
// the daemon's two wait handlers (`lib/landing-mcp-tools.js`, `llm/worker-mcp-routing.js`) and
// by the proxy. This module requires nothing, so nothing can require-cycle through it.
//

// The caller's budget when it passes no budget argument. The landing wait caps itself at
// LANDING_WAIT_MAX_MS (lib/landing-mcp-tools.js:18) and the worker wait at 240000
// (llm/worker-mcp-routing.js resolveWorkerWaitResult). COPIED, not imported: both of those
// modules import THIS one for the classifier, so a require back would be a cycle.
const RESUMABLE_WAIT_BUDGET_DEFAULTS_MS = Object.freeze({
  memda_landing_wait: 540000,
  memda_worker_wait: 240000,
});

// Exactly these two tools are re-issued after a reachability failure, each with
// its own DECLARED budget argument. This is the one copy of the map: the daemon handlers
// (lib/landing-mcp-tools.js, llm/worker-mcp-routing.js), the stdio proxy's re-issue spec and its
// per-attempt transport deadline all resolve their budget through normalizeWaitToolBudget below.
const RESUMABLE_WAIT_TOOLS = Object.freeze({ memda_landing_wait: 'timeout_ms', memda_worker_wait: 'wait_ms' });

// A re-issue never carries a smaller budget than this -- a sub-second wait could not
// observe anything and would turn the loop into a spin.
const MIN_RESUME_BUDGET_MS = 1000;

// The ONE wait-budget policy. The tool's
// declared field is used when it is an integer -- `0` stays `0` (a deliberate one-observation
// exception, never a floor) -- and anything else (missing, string, float, null) is the tool's
// existing daemon default. The value is clamped into the tool's existing floor and the shared
// 540000 ceiling. A tool that is not a resumable wait has no budget here: `null`, so the caller
// keeps its own (generic) timeout handling. Only these declared fields define wait semantics; a
// generic `timeoutMs` alias never becomes a different proxy-only budget.
function normalizeWaitToolBudget(toolName, args = {}) {
  // OWN membership, never a prototype read: a tool name such as `constructor`, `toString` or
  // `__proto__` would otherwise resolve through Object.prototype to a truthy non-budget and be
  // returned as if it were one (llm/worker-mcp-routing.js guards HARNESS_AGENT the same way).
  if (!Object.prototype.hasOwnProperty.call(RESUMABLE_WAIT_TOOLS, toolName)) return null;
  const declared = args?.[RESUMABLE_WAIT_TOOLS[toolName]];
  if (!Number.isInteger(declared)) return RESUMABLE_WAIT_BUDGET_DEFAULTS_MS[toolName];
  // The 540000 ceiling is LANDING_WAIT_MAX_MS (lib/landing-mcp-tools.js:19) and the worker
  // wait's own cap (llm/worker-mcp-routing.js:473). COPIED for the same no-cycle reason as the
  // defaults above; the worker's 1000 ms floor is its own existing clamp, MIN_RESUME_BUDGET_MS.
  const floorMs = toolName === 'memda_worker_wait' ? MIN_RESUME_BUDGET_MS : 0;
  return Math.min(540000, Math.max(floorMs, declared));
}

// The socket codes a CTM-leg failure surfaces as (directly, or under `cause.code` when
// undici wraps it).
const CTM_NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE']);

// A network failure of the CTM leg -- NOT an HTTP status and not a parsed refusal.
// `fetch failed` is what undici throws for a dead socket (a TypeError whose cause holds the
// code); the three codes cover the direct case; `socket hang up` covers node:http/clients that
// spell it out in prose. Anything else (an HTTP 500 from CTM, a typed refusal body) is not
// this class and keeps its current shape.
function isCtmNetworkFailure(error) {
  if (!error) return false;
  const code = String(error.cause?.code || error.code || '').toUpperCase();
  if (CTM_NETWORK_CODES.has(code)) return true;
  const message = String(error.message || error);
  if (String(error.name || '') === 'TypeError' && /fetch failed/i.test(message)) return true;
  return /socket hang up/i.test(message);
}

// The daemon's wait handlers rethrow a CTM-leg network failure as this typed error, whose
// `code` rides the MCP tool-error reply (mcp-server.js) and lets the proxy key on a CODE rather
// than on prose. Every other error is returned untouched, so a 500 keeps its shape.
function asCtmUnreachable(error) {
  if (!isCtmNetworkFailure(error)) return error;
  return Object.assign(new Error(`CTM unreachable: ${error.message}`), { code: 'ctm_unreachable' });
}

// The same verdict can arrive as a daemon REPLY rather than a transport failure -- the
// typed `ctm_unreachable` tool error, relayed by the daemon as a normal JSON-RPC result.
function replyIsCtmUnreachable(reply) {
  return reply?.result?.structuredContent?.error?.code === 'ctm_unreachable';
}

// The SAME message (same JSON-RPC id, same args) with only the budget argument replaced.
// Nothing else in the caller's request is touched.
function withRemainingBudget(message, budgetArg, remainingMs) {
  const params = message.params || {};
  return {
    ...message,
    params: { ...params, arguments: { ...(params.arguments || {}), [budgetArg]: remainingMs } },
  };
}

function _resumeWaitMs(failure, cooldownMs) {
  const suggested = Number(failure?.retryAfterMs);
  return Number.isFinite(suggested) && suggested >= 0 ? suggested : cooldownMs;
}

// The ONE refusal both expiry paths return -- the same shape and fields as before, so the
// proxy (stdio) and any caller keying on the code see no change.
function _recoveringError(toolName, failure, cooldownMs, resumed) {
  return Object.assign(new Error(`Memda daemon is restarting; ${toolName || 'the wait'} was not answered`), {
    code: 'MEMDA_MCP_DAEMON_RECOVERING',
    retryAfterMs: _resumeWaitMs(failure, cooldownMs),
    resumed,
  });
}

// Run one resumable wait. `send` performs exactly one attempt (the proxy's own
// breaker-wrapped proxy call, so the probe admission applies to every re-issue as usual)
// and resolves with the daemon's parsed JSON-RPC reply. `totalMs` is the caller's original
// budget: it is both the deadline and the value the first re-issue subtracts elapsed time from.
//   - a reply that is not a `ctm_unreachable` tool error is returned as-is;
//   - a non-resumable failure (every other tool, and any application error) is rethrown
//     immediately, so the caller sees exactly one attempt;
//   - a resumable failure waits `min(suggested cooldown, remaining)` and then re-issues with the
//     TRUE remaining budget -- checked again after the cooldown, so a late wake or a cooldown
//     that lands on the deadline refuses instead of minting another attempt. Fewer than
//     MIN_RESUME_BUDGET_MS left on either check throws the refusal (code
//     MEMDA_MCP_DAEMON_RECOVERING) carrying `resumed` = the number of re-issues. It never
//     fabricates an answer of its own.
async function runResumableWait({ message, toolName, budgetArg, totalMs, send, sleep, now, cooldownMs, isResumable }) {
  const startedAt = now();
  const budgetMs = Math.max(0, Number(totalMs) || 0);
  const cooldown = Math.max(0, Number(cooldownMs) || 0);
  let request = message;
  let resumed = 0;
  const remaining = () => Math.floor(budgetMs - (now() - startedAt));
  for (;;) {
    let reply = null;
    let failure = null;
    try {
      reply = await send(request);
    } catch (error) {
      failure = error; // RETHROW (or re-issue): the decision is below, never swallowed here
    }
    if (!failure && !replyIsCtmUnreachable(reply)) return reply;
    if (failure && !isResumable(failure)) throw failure;
    const beforeCooldownMs = remaining();
    if (beforeCooldownMs < MIN_RESUME_BUDGET_MS) throw _recoveringError(toolName, failure, cooldown, resumed);
    await sleep(Math.max(0, Math.min(_resumeWaitMs(failure, cooldown), beforeCooldownMs)));
    // The cooldown may have woken late (or spent the budget exactly). Re-check the TRUE
    // remainder BEFORE arming the re-issue -- a sub-second remainder is never inflated to 1000.
    const afterCooldownMs = remaining();
    if (afterCooldownMs < MIN_RESUME_BUDGET_MS) throw _recoveringError(toolName, failure, cooldown, resumed);
    request = withRemainingBudget(request, budgetArg, afterCooldownMs);
    resumed += 1;
  }
}

module.exports = {
  RESUMABLE_WAIT_BUDGET_DEFAULTS_MS,
  RESUMABLE_WAIT_TOOLS,
  MIN_RESUME_BUDGET_MS,
  normalizeWaitToolBudget,
  isCtmNetworkFailure,
  asCtmUnreachable,
  replyIsCtmUnreachable,
  runResumableWait,
};
