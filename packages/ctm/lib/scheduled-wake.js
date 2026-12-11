'use strict';

// Self-scheduled /loop detection. A Claude Code session running an autonomous
// loop schedules its own next turn with the harness `ScheduleWakeup` tool, which
// lands in the JSONL transcript as an assistant `tool_use`. While that wake is
// pending, the session is "looping" — idle between turns, not waiting on a human.
// Pure logic only (server.js is not unit-testable).

const DELAY_MIN_S = 60;
const DELAY_MAX_S = 3600;            // harness clamps delaySeconds to [60,3600]
const RESUME_GRACE_MS = 3 * 60 * 1000; // bridge wake→ingest latency before expiring

function parseScheduledWake(contentBlocks, timestampMs) {
  if (!Array.isArray(contentBlocks)) return null;
  let found = null;
  for (const b of contentBlocks) {
    if (b && b.type === 'tool_use' && b.name === 'ScheduleWakeup') found = b; // last wins
  }
  if (!found) return null;
  const raw = Number(found.input && found.input.delaySeconds);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const rowAt = Number(timestampMs);
  if (!Number.isFinite(rowAt) || rowAt <= 0) return null;
  const delayS = Math.min(DELAY_MAX_S, Math.max(DELAY_MIN_S, raw));
  return {
    at: rowAt + delayS * 1000,
    reason: String((found.input && found.input.reason) || ''),
    rowAt,
  };
}

function hasPendingScheduledWake(scheduledWake, opts = {}) {
  if (!scheduledWake || !Number.isFinite(scheduledWake.at)) return false;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const graceMs = Number.isFinite(opts.graceMs) ? opts.graceMs : RESUME_GRACE_MS;
  if (now >= scheduledWake.at + graceMs) return false; // wake fired and no resume → expire
  const human = Number(opts.lastUserPromptInputAt) || 0; // human steered after scheduling → defer
  if (human && human > (Number(scheduledWake.rowAt) || 0)) return false;
  return true;
}

module.exports = { parseScheduledWake, hasPendingScheduledWake, RESUME_GRACE_MS, DELAY_MIN_S, DELAY_MAX_S };
