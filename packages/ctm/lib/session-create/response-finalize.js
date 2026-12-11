'use strict';
// Batch B2 hand-split (file-size cap): `finalizeProviderSession` — the post-create provider
// session finalizer (Claude/Codex resume identity, the Codex thread-detect retry ladder and the
// session-index/rename persistence) — moved verbatim out of lib/session-create/response.js. It
// takes `runtime` and `state` exactly as before; response.js requires it back and re-exports it,
// so `require('./response').finalizeProviderSession` and the service facade are unchanged.

// The `created` frame builder this finalizer emits through — response.js's own module-level require,
// carried over verbatim.
const { buildCreatedSessionPayload } = require('../coding-session-model-public');

function finalizeProviderSession(runtime, state) {
  const { LAUNCH_PLAN_CACHE_ENABLED, _detachOwnerMutation, _queueCodexSessionLink, _materializeRestoredSessionIndex, _persistSessionRenameOnDbOwner, _sessionPayload, _sessionStream, _wsSend, broadcastSessionList, dbModule, detectAgentType, extractResumeTarget, getAgentCapabilities, path, recordSessionDiagnostic, setupQueueForSession } = runtime;
  const { args, branch, cmd, createAgentType, cwd, existingTitle, hasExplicitClientTitle, id, msg, preparedLaunchPlan, ptyProcess, session, startupPersistence, title, ws } = state;
  setupQueueForSession(id);

    // For --resume sessions, the Claude session ID is already in the args
    if (detectAgentType(cmd) === 'claude') {
      const resumeState = extractResumeTarget('claude', args);
      const claudeSessionId = resumeState?.sessionId;
      if (claudeSessionId) {
        session._claudeSessionId = claudeSessionId;
        const transcriptPath = String(preparedLaunchPlan.resume?.preflight?.transcriptPath || '');
        if (transcriptPath) session._claudeProjectDir = path.dirname(transcriptPath);
        void _detachOwnerMutation('resume-claude-agent', () =>
          dbModule.updateStartupTaskClaudeSession(id, claudeSessionId, session._claudeProjectDir || ''));
        // Link to session stream
        if (_sessionStream && session._claudeProjectDir) {
          _sessionStream.linkSession(id, claudeSessionId, path.join(session._claudeProjectDir, `${claudeSessionId}.jsonl`));
        }
      }
    }

    // For Codex sessions: detect the Codex thread ID from rollout JSONL when
    // OTLP/notify hooks are not available, with Codex state only as a fallback
    // alias source. Restore preflight uses the
    // original startup_tasks.created_at before handleCreate starts a process; once
    // this live fallback is running, match the Codex rollout created by this
    // process so a fresh fallback spawn does not get linked to older history.
    if (detectAgentType(cmd) === 'codex' && !session._claudeSessionId) {
      async function detectCodexThread() {
        if (session._claudeSessionId) return true;
        try {
          const result = await _queueCodexSessionLink(id, session, { kind: 'detect', source: 'codex-detect' });
          const thread = result?.thread || null;
          if (!thread) {
            recordSessionDiagnostic(id, 'codex-detect-miss', {
              cwd: session.cwd || '',
              createdAt: session.createdAt || 0,
            });
            return false;
          }
          const linked = result.linked;
          if (!linked) {
            recordSessionDiagnostic(id, 'codex-detect-link-failed', {
              thread_id: String(thread.id || '').slice(0, 8),
              source: thread._source || '',
            });
          }
          return linked;
        } catch (e) {
          console.error('[codex-detect] Error:', e.message);
          recordSessionDiagnostic(id, 'codex-detect-error', { error: e.message || String(e) });
          return false;
        }
      }
      session._detectCodexSession = detectCodexThread;
      const delays = [1200, 5000, 15000, 45000, 90000, 180000, 300000];
      let delayIndex = 0;
      function scheduleCodexDetect() {
        const delay = delays[delayIndex++];
        if (!delay) return;
        session._resumeCheckTimer = setTimeout(() => {
          session._resumeCheckTimer = null;
          detectCodexThread().then((found) => { if (!found) scheduleCodexDetect(); }).catch(scheduleCodexDetect);
        }, delay);
        if (session._resumeCheckTimer && typeof session._resumeCheckTimer.unref === 'function') {
          session._resumeCheckTimer.unref();
        }
      }
      scheduleCodexDetect();
    }

    // Restored/resumed Codex sessions may already know the thread id before the
    // fallback detector runs. Re-materialize the CTM link on create so a startup
    // task with a valid thread id can heal a missing agent_sessions row.
    if (detectAgentType(cmd) === 'codex' && session._claudeSessionId) {
      try {
        _queueCodexSessionLink(id, session, {
          kind: 'resume', threadId: session._claudeSessionId, source: 'codex-resume',
        }).catch((e) => console.error('[codex-resume] link error:', e.message));
      } catch (e) {
        console.error('[codex-resume] link error:', e.message);
      }
    }

    if (msg._isRestore) {
      _materializeRestoredSessionIndex(session);
    }

    // Persist label to sessions table if the client provided one explicitly.
    // Skip if restoring (preserve existing titles) or if DB already has a user-renamed title
    if (hasExplicitClientTitle && !(existingTitle && existingTitle.userRenamed)) {
      _persistSessionRenameOnDbOwner(id, id, title);
    }

    if (ws) {
      const sendCreated = () => {
        if (!ws || ws.readyState !== 1) return;
        const sessionPayload = _sessionPayload(session, { lightweight: true, stormSafe: true });
        _wsSend(ws, JSON.stringify(buildCreatedSessionPayload({
          sessionPayload, session, id, pid: ptyProcess.pid, cwd, cmd, args, branch, createAgentType,
          projectDirName: session._claudeProjectDir ? path.basename(session._claudeProjectDir) : null,
          getAgentCapabilities,
        })));
      };
      if (LAUNCH_PLAN_CACHE_ENABLED) {
        // Send `created` optimistically instead of gating it on the startup_tasks
        // DB write settling — that write is not on the critical path for the client to start
        // seeing PTY output, so waiting for it only adds latency to every session create/resume.
        // A write failure is still reported, as a follow-up frame instead.
        sendCreated();
        Promise.resolve(startupPersistence).then((ok) => {
          if (ok === false && ws?.readyState === 1) {
            try {
              _wsSend(ws, JSON.stringify({
                type: 'error',
                code: 'startup_task_persist_failed',
                message: 'Session started, but its startup record failed to save — it may not restore correctly after a CTM restart.',
              }));
            } catch (error) { void error; }
          }
        }, () => {});
      } else {
        Promise.resolve(startupPersistence).then(sendCreated, sendCreated);
      }
    }
    broadcastSessionList(true, { reason: 'session-create' });
}

module.exports = { finalizeProviderSession };
