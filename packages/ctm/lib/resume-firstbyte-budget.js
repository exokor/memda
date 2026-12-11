'use strict';

// The resume first-byte watchdog was a FLAT 25s (server.js _resumeFirstByteWatchdogMs) no matter
// how much history the agent had to load. A session with a large Claude transcript can be declared
// dead at firstByteMs 0 — "Claude Code started but produced no terminal output" — while the SAME
// session had legitimately taken many minutes to paint earlier. A deadline that cannot tell "still
// loading" from "wedged" condemns exactly the sessions with the most history in them.
//
// The budget therefore scales with the transcript the agent must load:
//   - floored at the caller's configured base, so every small session is byte-identical to the
//     previous behavior (0 -> base, 200 KB -> base);
//   - +PER_MB_MS for each MB of transcript;
//   - capped at RESUME_FIRSTBYTE_MAX_MS so a genuinely wedged spawn still fails in bounded time
//     rather than hanging the user's tab forever.
// Pure: no I/O, no clock, no globals — the size comes from the caller, which already stats the
// transcript for the `sizeMB` field it prints on every [resume] line.

const RESUME_FIRSTBYTE_BASE_MS = 25000;   // today's flat default
const RESUME_FIRSTBYTE_MAX_MS = 180000;   // 3 min: past any real cold load, short of "forever"
const PER_MB_MS = 2000;                   // per-MB scaling that clears a cold load with comfortable margin
const SCALE_FLOOR_BYTES = 1024 * 1024;    // below 1 MB there is nothing to load slowly: keep the flat base EXACTLY

function resumeFirstByteBudgetMs(input) {
  const o = input && typeof input === 'object' ? input : {};
  const base = Number.isFinite(Number(o.baseMs)) && Number(o.baseMs) > 0
    ? Number(o.baseMs)
    : RESUME_FIRSTBYTE_BASE_MS;
  const bytes = Number(o.transcriptBytes);
  if (!Number.isFinite(bytes) || bytes <= SCALE_FLOOR_BYTES) return base;
  const mb = bytes / (1024 * 1024);
  const scaled = base + Math.round(mb * PER_MB_MS);
  return Math.min(Math.max(base, scaled), Math.max(base, RESUME_FIRSTBYTE_MAX_MS));
}

module.exports = {
  resumeFirstByteBudgetMs,
  RESUME_FIRSTBYTE_BASE_MS,
  RESUME_FIRSTBYTE_MAX_MS,
  PER_MB_MS,
  SCALE_FLOOR_BYTES,
};
