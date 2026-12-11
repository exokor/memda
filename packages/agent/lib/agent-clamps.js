'use strict';

const MIN_INTERVAL_MS = 10000; // 10 seconds minimum
const MAX_INTERVAL_MS = 3600000; // 1 hour maximum
function clampInterval(value, fallback) {
  const n = Number(value) || fallback;
  return Math.max(MIN_INTERVAL_MS, Math.min(MAX_INTERVAL_MS, n));
}

function clampTimeoutMs(value, fallback) {
  const n = Number(value);
  const ms = Number.isFinite(n) && n > 0 ? n : fallback;
  return Math.max(1000, Math.min(15 * 60 * 1000, Math.trunc(ms)));
}

// clampPositiveInt() fed the `tasks` registration's per-tick budget
// (maxTasks/maxTickMs/…) and was deleted with it: the redesign
// runs at most one job per tick with no budget knobs.

function restartCatchupMax(env = process.env) {
  const raw = env.MEMDA_RESTART_CATCHUP_MAX;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.max(0, Math.min(5, Math.trunc(n)));
}

module.exports = { MIN_INTERVAL_MS, MAX_INTERVAL_MS, clampInterval, clampTimeoutMs, restartCatchupMax };
