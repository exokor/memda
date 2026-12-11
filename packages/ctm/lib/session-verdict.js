'use strict';

// The ONE definition of
// "no turn is running". Moved verbatim from lib/stop-compact.js, so the drain's busy gate
// (lib/program/events-wiring.js#isLocalIdle) and stop-compact's idle gate read the same predicate
// instead of two that could drift.

/**
 * Is the verdict "no turn is running"? An IDLE verdict passes; a `running` verdict passes only
 * when the only thing running is declared BACKGROUND work (the owner's case 2 — the ledger reports
 * that as `running`/`background:<type>`, lib/session-status-ledger.js:773-780). Every turn-shaped
 * state (running-turn, stalled, needs_you, exited, unknown) refuses.
 */
function verdictIsTurnless(verdict) {
  if (!verdict || typeof verdict !== 'object') return false; // an unreadable verdict is never "idle"
  const status = String(verdict.status || '');
  if (status === 'idle') return true;
  return status === 'running' && /^background:/.test(String(verdict.reason || ''));
}

module.exports = { verdictIsTurnless };
