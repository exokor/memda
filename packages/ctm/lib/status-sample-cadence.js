'use strict';

// Adaptive process-evidence cadence. Pure: no timers, no I/O.
// Baseline is CTM_RESOURCE_SAMPLE_MS (60 s, lib/session-lifecycle.js); while ANY session is at risk of a
// wrong verdict the cheap cpu-time sample runs every STATUS_FAST_SAMPLE_MS. Not an env knob (design value).

const STATUS_FAST_SAMPLE_MS = 10_000;
// How long a CPU-active sighting keeps its session in the fast lane. Review fix: at-risk must
// not require an open turn, or one dropped sample after the turn record expires would end the evidence.
const STATUS_CPU_FAST_HOLD_MS = 60_000;

// `entries` = [{ verdict, stallMs }] for the live non-Memda sessions; verdict is a ledger verdict.
// At risk (fast lane): unknown; a probable turn; an authoritative open turn
// whose agent-evidence age has reached stallMs / 2 (approaching stall); CPU-active within the hold.
function statusSampleCadenceMs({ entries = [], now = Date.now(), baselineMs = 60_000, fastMs = STATUS_FAST_SAMPLE_MS, enabled = true } = {}) {
  const base = Math.max(0, Number(baselineMs) || 0);
  if (!enabled) return base;
  const fast = Math.min(base || fastMs, Math.max(1, Number(fastMs) || STATUS_FAST_SAMPLE_MS));
  for (const entry of entries) {
    const v = entry && entry.verdict;
    if (!v) continue;
    if (v.status === 'unknown') return fast;
    if (v.status === 'running' && typeof v.reason === 'string' && v.reason.startsWith('probable:')) return fast;
    const t = v.turn;
    if (t && t.open && t.authoritative) {
      const stallMs = Math.max(0, Number(entry.stallMs) || 0);
      const last = Math.max(Number(t.startedAt) || 0, Number(v.lastAgentEvidenceAt) || 0);
      if (stallMs > 0 && now - last >= stallMs / 2) return fast;
    }
    const cpuAt = Number(v.lastCpuActiveAt) || 0;
    if (cpuAt > 0 && now - cpuAt <= STATUS_CPU_FAST_HOLD_MS) return fast;
  }
  return base;
}

module.exports = { STATUS_FAST_SAMPLE_MS, STATUS_CPU_FAST_HOLD_MS, statusSampleCadenceMs };
