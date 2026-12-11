'use strict';

// Worker observations only. Owners and live identities must be checked again by
// the main caller before applying any prepared link.
const history = require('./session-history');
const codexPaths = require('./codex-paths');
const transcriptSource = require('./transcript-source');
const { codexThreadKnownFromLocation } = require('./session-restore');
const { classifyCodexThreadOwner } = require('./codex-thread-ownership');
const { createErrorSink } = require('./error-sink');
const errorSink = createErrorSink({ name: 'codex-link-preparation' });

async function observeCodexRollout(rolloutPath, db, assertLive = () => {}) {
  assertLive();
  const empty = { fileSize: 0, mtimeMs: 0, modifiedAt: '', historyMode: 'unknown', metadataPresent: false };
  if (!rolloutPath) return empty;
  const stat = await transcriptSource.statTranscript(rolloutPath, { db });
  assertLive();
  const mtimeMs = stat.exists ? Number(stat.mtimeMs) || 0 : 0;
  assertLive();
  const metadata = await history.readCodexRolloutMetadataAsync(rolloutPath, { db });
  assertLive();
  return {
    fileSize: stat.exists ? Math.max(0, Number(stat.size) || 0) : 0,
    mtimeMs,
    modifiedAt: mtimeMs ? new Date(Math.round(mtimeMs)).toISOString() : '',
    historyMode: metadata ? (metadata.history_mode === 'paginated' ? 'paginated' : 'legacy') : 'unknown',
    metadataPresent: !!metadata,
  };
}

function observeOwner(db, payload, agentSessionId, providerResumeId) {
  const ownership = classifyCodexThreadOwner(db, {
    agentSessionId, providerResumeId,
    requestingCtmSessionId: payload.ctmSessionId,
    liveCtmSessionIds: payload.liveCtmSessionIds || [],
    onError: (error) => errorSink.report('owner-lookup', error),
  });
  return { ownership, ownerCtmSessionId: ownership.ownerCtmSessionId };
}

async function prepareCodexDirectResumeCandidate(payload, resumeId, db, assertLive = () => {}) {
  assertLive();
  if (payload.liveAgentSessionId !== resumeId) return null;
  for (const root of codexPaths.codexSessionSearchRoots(payload.homeDir)) {
    const candidates = history.findCodexSessionFilesByFilename(resumeId, root, payload.homeDir, { indexOnly: false });
    for (const candidate of candidates) {
      assertLive();
      if (history.codexRolloutIdFromPath(candidate) !== resumeId.toLowerCase()) continue;
      const stat = await transcriptSource.statTranscript(candidate, { db });
      assertLive();
      if (!stat.exists) continue;
      const observation = await observeCodexRollout(candidate, db, assertLive);
      assertLive();
      return { agentSessionId: resumeId, providerResumeId: '', rolloutPath: candidate,
        ...observation, ...observeOwner(db, payload, resumeId, '') };
    }
  }
  return null;
}

function validatePayload(payload) {
  const invalid = (payload.threadId !== undefined && (typeof payload.threadId !== 'string' || !payload.threadId.trim()))
    || ['ctmSessionId', 'liveAgentSessionId'].some(key => payload[key] !== undefined && typeof payload[key] !== 'string')
    || (payload.liveCtmSessionIds !== undefined && (!Array.isArray(payload.liveCtmSessionIds)
      || payload.liveCtmSessionIds.some(id => typeof id !== 'string')))
    || (payload.includeModelTruth !== undefined && typeof payload.includeModelTruth !== 'boolean');
  if (invalid) throw Object.assign(new TypeError('Invalid Codex link preparation options'), { code: 'CTM_CODEX_PREPARATION_INVALID' });
}

async function prepareCodexLink(payload, db, assertLive = () => {}) {
  validatePayload(payload);
  assertLive();
  let thread = null;
  let status;
  let known;
  if (payload.threadId !== undefined) {
    thread = history.getCodexThreadById(payload.threadId, payload.homeDir);
    if (thread) { status = 'found'; known = true; }
    else {
      const located = history.locateCodexRollout(payload.threadId, { homeDir: payload.homeDir });
      status = located.status;
      known = codexThreadKnownFromLocation(located,
        () => history.findCodexSessionFiles(payload.threadId, null, payload.homeDir, { indexOnly: true }).length > 0,
        history.isCodexRolloutIndexFresh(payload.homeDir),
        (key, error) => errorSink.report(key, error));
    }
  } else {
    thread = history.findCodexThreadForSession({
      cwd: payload.cwd, createdAtMs: payload.createdAtMs, homeDir: payload.homeDir,
      lookbackSec: payload.lookbackSec, maxDelaySec: payload.maxDelaySec,
      allowAmbiguous: payload.allowAmbiguous === true,
    });
    known = !!thread;
    status = thread ? 'found' : 'not_found';
  }
  assertLive();
  const resumeId = thread?.id || payload.threadId;
  if (!resumeId) return { status, thread, known, resolved: null, modelTruth: null };
  // The verified native state path already has precedence in findCodexSessionFiles. It does not
  // depend on a global index refresh. Missing/mismatched native state still needs the async index
  // recovery: an index-only miss must not leave a discoverable rollout linked as identity-only.
  let rolloutPath = history.findCodexStateRolloutPath(resumeId, payload.homeDir);
  if (!rolloutPath || !history.codexRolloutFileMatchesThread(rolloutPath, resumeId)) {
    await history.ensureCodexRolloutIndex(payload.homeDir);
    assertLive();
    rolloutPath = history.findCodexSessionFiles(resumeId, null, payload.homeDir, { indexOnly: true })[0] || '';
  }
  assertLive();
  const observation = await observeCodexRollout(rolloutPath, db, assertLive);
  assertLive();
  const agentSessionId = history.codexRolloutIdFromPath(rolloutPath) || resumeId;
  const providerResumeId = agentSessionId !== resumeId ? resumeId : '';
  const directResumeCandidate = await prepareCodexDirectResumeCandidate(payload, resumeId, db, assertLive);
  assertLive();
  const resolved = { agentSessionId, providerResumeId, rolloutPath, ...observation,
    ...observeOwner(db, payload, agentSessionId, providerResumeId), directResumeCandidate };
  const modelTruth = payload.includeModelTruth === true && !thread
    ? require('./coding-agent-models').getCodexThreadModelTruth(resumeId, payload.homeDir) : null;
  assertLive();
  return { status, thread, known, resolved, modelTruth };
}

module.exports = { prepareCodexLink, observeCodexRollout, prepareCodexDirectResumeCandidate };
