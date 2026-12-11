'use strict';

// (server.js's provider-process resume path): the resume preflight/rollout stat already
// captured the transcript's on-disk mtime before spawn — no new fs.stat call is added here or
// by any caller. Codex's rolloutInfo.mtimeMs is numeric already; Claude's preflight only
// carries an ISO string, hence the Date.parse. Shared by predictResumeInterstitial's
// pre-spawn estimate and the restore-seed-stale seam check so both read the SAME
// already-captured value instead of two independently-drifting expressions.
function resumeTranscriptMtimeMs(agentType, plan) {
  const resume = plan && plan.resume;
  if (agentType === 'codex') {
    return Number(resume?.rolloutInfo?.mtimeMs || 0);
  }
  if (agentType === 'claude') {
    return Date.parse(resume?.preflight?.transcriptModifiedAt || '') || 0;
  }
  return 0;
}

// Is a restore seed stale against the resume transcript it is about to sit in front of?
// `composedAt`/`ts` are the seed's own "as of" timestamp (composedAt preferred — ts is the
// legacy field older seeds carry); `transcriptMtimeMs` is resumeTranscriptMtimeMs's already-
// captured value. Strict `>` on both comparisons: a transcript mtime equal to or older than
// the seed's composedAt means the seed already reflects everything on disk — nothing to warn
// about — and a missing/zero composedAt or transcriptMtimeMs can't support a truth claim
// either way, so it fails closed to "not stale" rather than guessing.
function seedStaleness(input = {}) {
  const o = input || {};
  const composedAt = Number(o.composedAt) || Number(o.ts) || 0;
  const transcriptMtimeMs = Number(o.transcriptMtimeMs) || 0;
  if (!(composedAt > 0) || !(transcriptMtimeMs > 0) || !(transcriptMtimeMs > composedAt)) {
    return { stale: false, ageMs: 0 };
  }
  return { stale: true, ageMs: transcriptMtimeMs - composedAt };
}

module.exports = {
  resumeTranscriptMtimeMs,
  seedStaleness,
};
