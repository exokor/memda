'use strict';

// The
// boot/deferred Codex restore linker. Mechanically moved out of server.js module scope with
// explicit callbacks -- the body is the same orchestration, but its ambient dependencies are now
// declared inputs, so the focused tests can require the REAL orchestration instead of slicing it
// out of a 63k-line server, and so its dependencies are declared instead of ambient.
//
// Two invariants this boundary exists to make explicit:
//  - nothing is captured at construction time. Sessions, startup tasks, the read pool, the DB
//    handle and the session stream are all callbacks resolved at USE time, because the caller may
//    legitimately replace any of them between admission and completion, and a captured value
//    would freeze a lifetime the fences below are supposed to observe changing.
//  - no IO happens at initialization. Requiring this module must stay free of DB/pool/stream
//    work, so importing it can never touch real state.

const os = require('node:os');
const path = require('node:path');

// The restore loop copies the SELECTED canonical/alias pair off the
// resolved agent row and hands it to the linker. ONLY an absent value means "no selection, use the
// existing discovery path": a PRESENT but malformed/half target must never silently become generic
// discovery, which is exactly the wrong-conversation failure this work removes. The ids are copied
// verbatim as raw strings -- no String()/trim() normalization may turn an invalid id into a valid
// one, and the exact primitive stays the sole authority on whether a well-shaped pair is real.
// Classification stays private to this module: the exported pure helpers answer narrower questions
// (does a live binding conflict; does a resolution still name the target) and must not be reused
// as a permissive entry validator.
function classifySelectedCodexRestoreIdentity(selectedIdentity) {
  if (selectedIdentity === undefined || selectedIdentity === null) return { kind: 'absent' };
  if (typeof selectedIdentity !== 'object' || Array.isArray(selectedIdentity)) {
    return { kind: 'invalid', reason: 'selected_identity_not_an_object' };
  }
  const target = {};
  for (const key of ['agentSessionId', 'resumeSessionId']) {
    const value = selectedIdentity[key];
    // Strict type check: a number/false/whitespace-only value is malformed worker output, not a
    // canonical self-resume. Whitespace is left for the exact primitive's own trim-based refusal.
    if (typeof value !== 'string' || value.length === 0) {
      return { kind: 'invalid', reason: `selected_identity_missing_${key}` };
    }
    target[key] = value;
  }
  // Copied, not aliased: the caller keeps the object it passed (a task or DTO it may still mutate)
  // and a later mutation must not be able to change which conversation this restore is proving.
  return { kind: 'selected', target };
}

// A live session that already asserts a DIFFERENT canonical thread id, or a
// different nonempty explicit resume alias, is never silently re-pointed at the selection. A
// blank alias proves nothing -- the canonical binding is the identity and the alias is only a CLI
// target, so a live canonical that already equals the selection is admitted and the exact
// preparation proves the alias.
function liveSessionConflictsWithSelectedCodexIdentity(liveSession, target) {
  // Strict `typeof`/`===` over the live object's own fields: no coercion may turn a different
  // binding into a matching one. An absent (non-string/empty) field is "not bound yet", which is
  // the only case where the exact preparation is allowed to prove the selected pair.
  const canonical = liveSession?._claudeSessionId;
  const alias = liveSession?._providerResumeId;
  if (typeof canonical === 'string' && canonical && canonical !== target.agentSessionId) return 'live_canonical_conflict';
  if (typeof alias === 'string' && alias && alias !== target.resumeSessionId) return 'live_resume_alias_conflict';
  return null;
}

// Launch arguments are rebuilt only from a resolution that still IS the selected
// target. This is a strict equality gate, NOT a second permissive validator: no String()/trim()
// normalization and no `|| canonical` fallback may coerce malformed output into validity (a falsy
// non-string alias is malformed worker output, never a canonical self-resume -- the same rule
// lib/main-transcript-reads.js#prepareCodexRestoreLink applies). No target = the unselected
// discovery path, whose policy is unchanged.
function codexLinkMatchesSelectedIdentity(codexLink, target) {
  if (!target) return true;
  const canonical = codexLink?.agentSessionId;
  const alias = codexLink?.providerResumeId;
  if (typeof canonical !== 'string' || canonical !== target.agentSessionId) return false;
  if (typeof alias !== 'string') return false;
  return (alias || canonical) === target.resumeSessionId;
}

function createCodexRestoreLinker({
  getReadPoolClient, getSession, getStartupTask, getLiveSessionIds,
  runReadPoolOp, getMainTranscriptReads, getDbPath, upsertSession,
  getHomeDir, memdaSessionsDir, memdaProjectEntry, getResolveTimeoutMs,
  existingAgentOwner, shouldReclaimStandaloneAgentOwner,
  recordIdentityMismatch, runOwnerMutation, persistStartupTaskResume,
  getSessionStream, threadTitle, logger = console, hostname = () => os.hostname(),
}) {
  async function ensure(ctmSessionId, source, { selectedIdentity = null } = {}) {
    if (!ctmSessionId) return { status: 'unavailable', reason: 'read_pool_unavailable' };
    // Validated BEFORE the read-pool check and before any resolver/owner/pointer/stream work, so a
    // malformed selection can never reach the generic discovery RPC.
    const selection = classifySelectedCodexRestoreIdentity(selectedIdentity);
    if (selection.kind === 'invalid') {
      logger.warn(`[codex-link] refusing malformed selected Codex identity for ${ctmSessionId.slice(0, 8)}: ${selection.reason}`);
      return { status: 'unavailable', reason: selection.reason };
    }
    if (!getReadPoolClient()) {
      return { status: 'unavailable', reason: 'read_pool_unavailable' };
    }
    const selectedTarget = selection.kind === 'selected' ? selection.target : null;
    const liveSession = getSession(ctmSessionId) || null;
    const task = liveSession ? null : getStartupTask(ctmSessionId);
    const taskFields = ['session_id', 'ctm_session_id', 'cmd', 'args', 'cwd', 'agent_session_id', 'claude_session_id', 'agent_project_dir', 'claude_project_dir'];
    const taskIdentity = task ? JSON.stringify(taskFields.map((key) => task[key])) : null;
    const ownsTask = () => {
      const current = getStartupTask(ctmSessionId);
      return !getSession(ctmSessionId) && !!task && !!current
        && JSON.stringify(taskFields.map((key) => current[key])) === taskIdentity;
    };
    const payload = {
        dbPath: getDbPath(),
        sessionId: ctmSessionId,
        // Trace-only origin for the read pool's coalesced-join line.
        origin: `codex-link:${String(source || 'unknown').slice(0, 32)}`,
        homeDir: getHomeDir(),
        memdaSessionsDir,
        memdaProjectEntry,
        knownPaths: [
          liveSession?.jsonlPath,
          liveSession?._jsonlPath,
          liveSession?.rolloutPath,
          liveSession?._codexRolloutPathCache?.path,
        ].map(value => String(value || '').trim()).filter(Boolean),
        sessionHint: {
          provider: liveSession?._providerId || liveSession?.agentType || 'codex',
          agentSessionId: liveSession?._claudeSessionId || '',
          providerResumeId: liveSession?._providerResumeId || '',
          cmd: liveSession?.cmd || 'codex',
          cwd: liveSession?.cwd || '',
          createdAt: liveSession?._ctmOriginalCreatedAt || liveSession?.createdAt || '',
        },
        resolveCodexLink: true,
        liveCtmSessionIds: getLiveSessionIds(),
      };
    const prepareResolver = async () => {
      // A selected canonical/alias pair is re-prepared through the EXISTING
      // exact operation (an explicit thread id), which never rediscovers a nearer rollout by
      // cwd/creation time. A rejection here (malformed or mismatched preparation) was already
      // reported by the primitive and follows the existing unavailable path -- it never becomes
      // another conversation.
      if (selectedTarget) {
        try {
          return await getMainTranscriptReads().prepareCodexRestoreLink({
            ctmSessionId,
            agentSessionId: selectedTarget.agentSessionId,
            resumeSessionId: selectedTarget.resumeSessionId,
          });
        } catch (error) {
          logger.warn(`[codex-link] selected identity rejected for ${ctmSessionId.slice(0, 8)}: ${error.message}`);
          return null;
        }
      }
      try {
        return await runReadPoolOp('resolveSessionFiles', payload, {
        heavy: true,
        timeoutMs: getResolveTimeoutMs(),
        // This payload carries resolveCodexLink and no projectEntry, so its key can never
        // be reached by the plain resolver's key in server.js.
        coalesceKey: `resolveSessionFiles:${ctmSessionId}:codex-link`,
      });
      } catch (error) {
        logger.warn(`[codex-link] off-thread resolution deferred for ${ctmSessionId.slice(0, 8)}: ${error.message}`);
        return null;
      }
    };
    if (liveSession) {
      // An existing conflicting live binding is refused before preparation,
      // so nothing downstream can mutate or re-point it. The raw-task fences below do not apply on
      // this branch (there is no task), and `beginPreparedCodexLink` still fences the lifetime.
      if (selectedTarget) {
        const conflict = liveSessionConflictsWithSelectedCodexIdentity(liveSession, selectedTarget);
        if (conflict) {
          logger.warn(`[codex-link] refusing selected Codex identity for ${ctmSessionId.slice(0, 8)}: ${conflict}`);
          return { status: 'stale', reason: conflict };
        }
      }
      const linked = await getMainTranscriptReads().queueCodexResolvedLink(ctmSessionId, liveSession, prepareResolver, source || 'codex-link-offthread');
      if (linked.status === 'linked' || linked.status === 'blocked') return { ...linked.resolved, thread: linked.thread, status: linked.status };
      return { status: linked.status, reason: linked.status };
    }
    const result = await prepareResolver();
    if (!ownsTask()) return { status: 'stale' };

    if (!result || typeof result !== 'object') {
      return { status: 'unavailable', reason: 'invalid_resolver_result' };
    }
    const resolved = result?.recoveredCodex;
    if (!resolved?.agentSessionId) return { status: 'not_found' };
    if (resolved.blocked) return { ...resolved, status: 'blocked' };
    const thread = resolved.thread?.id
      ? resolved.thread
      : { id: resolved.providerResumeId || resolved.agentSessionId };
    const resumeId = resolved.providerResumeId || thread.id || resolved.agentSessionId;

    const owner = existingAgentOwner(resolved.agentSessionId);
    const reclaim = shouldReclaimStandaloneAgentOwner(resolved.agentSessionId, ctmSessionId);
    if (owner?.ctm_session_id && owner.ctm_session_id !== ctmSessionId && !reclaim) {
      return { ...resolved, blocked: true, reason: 'agent-owned-by-other-ctm',
        ownerCtmSessionId: owner.ctm_session_id, status: 'blocked' };
    }
    recordIdentityMismatch(ctmSessionId, {
      resumeId,
      canonicalAgentId: resolved.agentSessionId,
      rolloutPath: resolved.rolloutPath,
      source: source || 'codex-link-offthread',
    });
    await runOwnerMutation('codex-link-offthread-session', () => upsertSession(ctmSessionId, {
        agentSessionId: resolved.agentSessionId,
        providerResumeId: resumeId !== resolved.agentSessionId ? resumeId : '',
        provider: 'codex',
        cwd: thread.cwd || task?.cwd || '',
        projectPath: thread.cwd || task?.cwd || '',
        title: task?.label || threadTitle(thread),
        jsonlPath: resolved.rolloutPath || '',
        fileSize: Math.max(0, Number(resolved.fileSize) || 0),
        modifiedAt: resolved.modifiedAt || '',
        model: thread.model || '',
        gitBranch: thread.git_branch || '',
        hostname: hostname(),
    }, reclaim ? { allowReclaim: true } : undefined));
    // The admitted owner write may settle after the task was removed or a new live session
    // appeared. Publish neither startup identity nor stream linkage for that stale lifetime.
    if (!ownsTask()) return { status: 'stale' };
    persistStartupTaskResume(ctmSessionId, {
      agentType: 'codex',
      agentSessionId: resolved.agentSessionId,
      resumeSessionId: resumeId,
      agentProjectDir: resolved.rolloutPath ? path.dirname(resolved.rolloutPath) : '',
    });
    const sessionStream = getSessionStream();
    if (sessionStream && resolved.rolloutPath) {
      try { sessionStream.linkSession(ctmSessionId, resolved.agentSessionId, resolved.rolloutPath); }
      catch (error) { logger.error('[codex-link] off-thread stream link error:', error.message); }
    }
    return {
      ...resolved,
      providerResumeId: resumeId !== resolved.agentSessionId ? resumeId : '',
      thread,
      status: 'linked',
    };
  }

  return { ensure };
}

module.exports = {
  createCodexRestoreLinker,
  liveSessionConflictsWithSelectedCodexIdentity,
  codexLinkMatchesSelectedIdentity,
};
