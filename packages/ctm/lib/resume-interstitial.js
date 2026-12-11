'use strict';
// Claude Code shows a resume-cost interstitial ("Resume from summary / full / don't ask")
// when a Pro/Max session is old AND large. The CLI's own copy gates on SESSION age
// (for example, a session days old with a large token count), not transcript-file mtime: a session
// that was streaming until a CTM restart has an mtime of minutes but still gets the menu.
// So age is satisfied by EITHER signal — stale file OR old session — while size proxies the
// token gate. Thresholds sit BELOW the CLI's so prediction over-fires into softer copy
// ("checking how to resume"), never under-fires into a lying chip.
const INTERSTITIAL_MIN_AGE_MS = 45 * 60_000;
const INTERSTITIAL_MIN_SESSION_AGE_MS = 55 * 60_000;
const INTERSTITIAL_MIN_BYTES = 2 * 1024 * 1024;
function predictResumeInterstitial({ provider, fileSize, fileMtimeMs, sessionCreatedAtMs, nowMs } = {}) {
  const p = String(provider || '');
  if (p !== 'claude' && p !== 'claude-code') return { likely: false, ageMs: 0, fileSize: 0 };
  const now = Number(nowMs) || Date.now();
  const ageMs = Math.max(0, now - (Number(fileMtimeMs) || 0));
  const sessionAgeMs = Math.max(0, now - (Number(sessionCreatedAtMs) || 0));
  const size = Math.max(0, Number(fileSize) || 0);
  const oldByFile = Number(fileMtimeMs) > 0 && ageMs >= INTERSTITIAL_MIN_AGE_MS;
  const oldBySession = Number(sessionCreatedAtMs) > 0 && sessionAgeMs >= INTERSTITIAL_MIN_SESSION_AGE_MS;
  const likely = (oldByFile || oldBySession) && size >= INTERSTITIAL_MIN_BYTES;
  return { likely, ageMs, fileSize: size };
}
module.exports = {
  predictResumeInterstitial,
  INTERSTITIAL_MIN_AGE_MS,
  INTERSTITIAL_MIN_SESSION_AGE_MS,
  INTERSTITIAL_MIN_BYTES,
};
