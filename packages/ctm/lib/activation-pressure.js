'use strict';

// "an activation deadline is a function of host pressure, not a constant."
//
// The pressure verdict (lib/pressure-verdict.js, surfaced as
// /api/diagnostics/perf-summary.pressure) already knows when the host is shedding. The client's
// deadline ladder did not: during a busy primary boot, many restoring sessions drove
// loadPerCore high and the foreground session re-minted an activation epoch every few seconds
// against a constant 8,000 ms deadline until the client tore its own attachment down
// again and again. The server KNEW; the client did not.
//
// This module is the ONE place a pressure summary is projected for the wire and the ONE builder
// for the reconnect-manifest demand, so no call site can ship an activation ack or a manifest
// without the summary the client's ladder needs. It is PURE: no I/O, no globals, no Date.now().
// The caller supplies the verdict (server.js: `_loadPressure.getStatus()`), exactly as every
// other verdict consumer does -- this module never samples pressure itself.
//
// The client half of the rule (how a summary stretches a deadline, and how it suppresses an
// epoch-churn teardown) lives in public/js/activation-pressure.js; index.html is at its
// file-size ceiling and the arithmetic must run in the browser.

// The calm projection. Returned for a missing/garbage verdict too: a client that cannot be told
// the host is busy must behave EXACTLY as it did before this change (base deadline, teardown armed),
// never as if the host were quiet-but-unknown or busy-by-default.
const CALM = Object.freeze({ shedding: false, pauseBatch: false, winningTerm: 'none' });

const MAX_WINNING_TERM = 24;

// {shedding, pauseBatch, winningTerm} -- the wire summary, and nothing else. The verdict's
// inputs/rule/hostPressure stay server-side: the client's only decision is "stretch or not", and
// shipping the raw sample would invite a second, client-side pressure authority, which this module exists to prevent.
function activationPressureSummary(status) {
  if (!status || typeof status !== 'object') return { ...CALM };
  const winningTerm = typeof status.winningTerm === 'string' && status.winningTerm
    ? status.winningTerm.slice(0, MAX_WINNING_TERM)
    : 'none';
  return {
    shedding: status.shedding === true,
    pauseBatch: status.pauseBatch === true,
    winningTerm,
  };
}

// Additive stamp on an outbound activation message (accepted/pending/seed/ready/degraded). Never
// mutates the caller's object: _sendTerminalActivationMessage builds its payload by spread and
// several call sites reuse a literal across retries.
function withActivationPressure(message, pressure) {
  return { ...message, pressure: activationPressureSummary(pressure) };
}

module.exports = {
  activationPressureSummary,
  withActivationPressure,
};
