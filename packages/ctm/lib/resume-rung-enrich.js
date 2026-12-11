'use strict';

// Launch-path half of the resume ladder. The launch-plan
// worker reports a missing transcript; this asks the ladder where a resume can come from, tries to
// restore an archived or trashed copy, and folds the answer into the failure the card renders.

const { withResumeRung } = require('./resume-preflight');
const { claudeResumeTargetPath } = require('./resume-target-path');

const RESTORABLE_RUNGS = new Set(['restore']);

function _sourcePath(preflight) {
  return String(preflight.storedPath || preflight.rolloutPath || '');
}

// What restoreUnit (lib/transcript-archiver.js) returned says the transcript is back: `sourcePath` was
// restored now or was already in place. Without a sourcePath, anything restored or in place and nothing failed.
function restoreSucceeded(result, sourcePath) {
  if (!result || result.skipped) return false;
  const restored = (result.restored || []).map((r) => r.path).concat(result.plain || []);
  if (sourcePath) return restored.includes(sourcePath);
  return restored.length > 0 && !(result.failed || []).length;
}

// The short reason a failed restore leaves on the missing-file card.
function restoreFailureCode(result, sourcePath) {
  if (!result) return 'restore_failed';
  if (result.skipped) return result.skipped;
  const failed = (result.failed || []).find((f) => f.path === sourcePath) || (result.failed || [])[0];
  return failed ? failed.code : 'restore_failed';
}

// deps: { ctmSessionId, agentType, jsonlPath?, agentSessionId? (the identity's, used when the preflight names no path), resolveRung(input), restore(input), report(where, error) }
// Resolves { preflight, restored }. restored === true means the plain file is back: the caller
// prepares the launch again and continues natively. Never throws: an unavailable ladder leaves the
// failure exactly as the worker built it.
async function enrichMissingTranscriptFailure(preflight, deps) {
  if (!preflight || preflight.ok !== false) {
    return { preflight, restored: false };
  }
  // The stored path may be the `.bak` twin: the ladder evaluates and restores the LIVE `<id>.jsonl`.
  const sourcePath = claudeResumeTargetPath(_sourcePath(preflight) || String(deps.jsonlPath || ''));
  let info;
  try {
    info = await deps.resolveRung({
      ctmSessionId: deps.ctmSessionId, agentSessionId: preflight.resumeId || deps.agentSessionId, provider: deps.agentType, jsonlPath: sourcePath,
      ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
    });
  } catch (error) {
    console.warn('[resume-rung] resolve failed for', deps.ctmSessionId, error && (error.code || error.message));
    deps.report('resume-rung:resolve', error); // REPORT: the card simply has no rung or coverage
    return { preflight, restored: false };
  }
  if (!info || !info.rung) return { preflight, restored: false };
  if (RESTORABLE_RUNGS.has(info.rung)) {
    try {
      const result = await deps.restore({ ctmSessionId: deps.ctmSessionId, provider: deps.agentType, sourcePath });
      if (restoreSucceeded(result, sourcePath)) return { preflight, restored: true };
      // HANDLE: a restore that put nothing back falls through to the missing-file card, which names why.
      info = { ...info, restoreError: restoreFailureCode(result, sourcePath) };
    } catch (error) {
      // HANDLE: a restore that could not run falls through to the missing-file card, which names the error.
      info = { ...info, restoreError: String((error && error.message) || error) };
      deps.report('resume-rung:restore', error);
    }
  }
  return { preflight: withResumeRung(preflight, info), restored: false };
}

// The `.bak` copy was refused (the manifest owns the live path, or the manifest lookup was
// unavailable), so the archive ladder is the only owner of the LIVE `<id>.jsonl`. This resolves the
// rung for that live path and, when it says `restore`, runs restoreUnit through the same `deps` the
// missing-transcript enrichment uses. Resolves { restored, rung, reason } -- never throws, so the
// caller keeps its own failure outcome when the ladder cannot put a file back.
async function restoreTranscriptFromArchive(livePath, deps) {
  const target = claudeResumeTargetPath(livePath);
  let info;
  try {
    info = await deps.resolveRung({
      ctmSessionId: deps.ctmSessionId, agentSessionId: deps.agentSessionId, provider: deps.agentType, jsonlPath: target,
      ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
    });
  } catch (error) {
    console.warn('[resume-rung] resolve failed for', deps.ctmSessionId, error && (error.code || error.message));
    deps.report('resume-rung:resolve', error); // REPORT: the caller keeps its TranscriptRestoreFailed outcome
    return { restored: false, rung: '', reason: String((error && error.message) || error) };
  }
  const rung = String((info && info.rung) || '');
  if (!RESTORABLE_RUNGS.has(rung)) return { restored: false, rung, reason: rung || 'no_rung' };
  try {
    const result = await deps.restore({ ctmSessionId: deps.ctmSessionId, provider: deps.agentType, sourcePath: target });
    if (restoreSucceeded(result, target)) return { restored: true, rung, reason: '' };
    return { restored: false, rung, reason: restoreFailureCode(result, target) };
  } catch (error) {
    deps.report('resume-rung:restore', error);
    return { restored: false, rung, reason: String((error && error.message) || error) };
  }
}

// The deferred launch path's transcript step (server/parts/55-set-deferred.js). `bakPath`
// is the `.bak` twin the launch preflight named; the resume TARGET is the LIVE `<id>.jsonl`.
//
// deps: { bakPath, ctmSessionId, agentSessionId, agentType, timeoutMs, report,
//         prepareRestoreBackups(candidates) -> [decision], applyRestoreBak(decision) -> { restored, reason },
//         resolveRung(input), restore(input) }
// Resolves { status, reason, rung }:
//   'copied'   -- the guarded `.bak` copy put the live file back
//   'restored' -- the `.bak` copy was refused; the archive ladder put the live file back
//   'failed'   -- neither route did; `reason` names both refusals for the caller's diagnostic
async function restoreDeferredTranscript(deps) {
  const livePath = claudeResumeTargetPath(deps.livePath || deps.bakPath || '');
  const bakPath = String(deps.bakPath || '');
  let refusal = '';
  try {
    const [decision] = await deps.prepareRestoreBackups([{ livePath, bakPath }]) || [];
    if (decision?.eligible) {
      const applied = await deps.applyRestoreBak(decision);
      if (!applied || !applied.restored) refusal = String((applied && applied.reason) || 'unavailable');
    } else if (!decision || decision.reason === 'unavailable' || decision.reason === 'changed'
        || decision.reason === 'manifest_owned') {
      refusal = String((decision && decision.reason) || 'unavailable');
    }
  } catch (error) {
    // HANDLE: the preparation itself failed; the archive ladder below is still the owner of the live path.
    refusal = String((error && error.message) || error || 'unavailable');
  }
  if (!refusal) return { status: 'copied', reason: '', rung: '' };
  const archived = await restoreTranscriptFromArchive(livePath, deps);
  if (archived.restored) return { status: 'restored', reason: '', rung: archived.rung };
  return { status: 'failed', reason: `backup restore refused: ${refusal}; archive restore: ${archived.reason || 'failed'}`, rung: archived.rung };
}

module.exports = {
  enrichMissingTranscriptFailure, restoreSucceeded, restoreFailureCode,
  restoreTranscriptFromArchive, restoreDeferredTranscript, claudeResumeTargetPath,
};
