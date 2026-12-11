// Shared state between server.js and api-prompts.js
// Avoids circular requires
const EventEmitter = require('events');

const sessions = new Map(); // id -> { ptyProcess, clients, meta }

// Session event bus — decouples PTY lifecycle from listeners (queue engine,
// auto-approval, idle detection, hooks). Inspired by tmux's hook system.
const sessionEvents = new EventEmitter();
sessionEvents.setMaxListeners(50);

/**
 * @typedef {Object} CtmSession
 * In-memory runtime record for one CTM-managed terminal/agent session, keyed
 * by session id in `sessions`. STATUS: OPEN — this documents the ~60
 * most-load-bearing properties only (of ~481 distinct `session.*` reads
 * observed across the codebase), not the full surface. New properties must
 * be added here (reviewed), not invented ad hoc at a call site.
 *
 * @property {string} id - Session id (also the Map key). Set: createSession.
 * @property {Set<WebSocket>} clients - Subscribed WS clients. Set: createSession/subscribe handlers.
 * @property {string} cmd - Shell command line the PTY was spawned with. Set: createSession.
 * @property {import('node-pty').IPty} [ptyProcess] - Live PTY handle; absent when parked/exited. Set: spawn path.
 * @property {number} [_ptyCols] - Last-known PTY column count. Set: resize handlers.
 * @property {number} [_ptyRows] - Last-known PTY row count. Set: resize handlers.
 * @property {string} cwd - Working directory the session was launched in. Set: createSession.
 * @property {number} [_launchPlanGeneration] - Monotonic counter guarding stale launch-plan async work. Set: launch-plan path.
 * @property {string} type - Agent surface type, e.g. 'memda'/'claude'/'codex'/'shell'. Set: createSession.
 * @property {boolean} [_restoreDeferred] - True while restore of this session's terminal is deferred. Set: restore runtime.
 * @property {string} [_claudeSessionId] - Provider-native (Claude CLI) session id for resume. Set: provider hook handlers.
 * @property {string} [model_id] - Selected model id. Set: model-sync job / session create.
 * @property {string} [_waitingForInputReason] - Reason code for the current Needs-You state ('input'|'approval'|'choice'|'plan'|''). Set: checkIdleNotify / reconcileSessionWaitState.
 * @property {string} [title] - Display title. Set: createSession / rename / auto-title job.
 * @property {string} [chatSessionId] - Memda chat session id this terminal is paired with. Set: createSession.
 * @property {string} [label] - Short display label (tab text). Set: createSession / rename.
 * @property {Object} [_cachedSnapshot] - Memoized terminal snapshot payload. Set: snapshot builder.
 * @property {boolean} [_waitingForInput] - True when session is blocked on user input (drives Needs-You). Set: checkIdleNotify / reconcile.
 * @property {boolean} [_exited] - True once the PTY process has exited. Set: PTY exit handler.
 * @property {AbortController} [abortController] - Aborts in-flight async work tied to this session's lifecycle. Set: createSession.
 * @property {Object} [_wakePhases] - Wake/resume phase-tracking bag. Set: wake/resume runtime.
 * @property {boolean} [_resumeLoading] - True while a resume load is in flight. Set: resume runtime.
 * @property {Object} [_resumeAttemptState] - Bookkeeping for the current resume attempt. Set: resume runtime.
 * @property {string} [_providerId] - Normalized provider id (claude/codex/gemini/...). Set: provider detection.
 * @property {string} [model_provider] - Provider name for the selected model. Set: model-sync job.
 * @property {string} [jsonlPath] - Path to the provider transcript JSONL on disk. Set: session file discovery.
 * @property {Object} [_cachedSnapshotInterim] - Interim (mid-generation) memoized snapshot. Set: snapshot builder.
 * @property {string} [_resumeAgentType] - Agent type detected for the in-flight resume. Set: resume runtime.
 * @property {Function} [_flushHeadlessFeed] - Flushes buffered headless-viewport feed data. Set: headless viewport wiring.
 * @property {string} [status] - Coarse lifecycle status string. Set: various lifecycle transitions.
 * @property {Object} [_pendingPtyResize] - Queued resize awaiting apply. Set: resize handlers.
 * @property {string} [_lifecycleState] - Lifecycle state machine value (active/park-eligible/parked/...). Set: lifecycle manager.
 * @property {boolean} [userRenamed] - True once the user has manually renamed this session. Set: rename handler.
 * @property {number} [lastPtyActivity] - Timestamp of last raw PTY output. Set: PTY data handler.
 * @property {number} [_waitingForInputAt] - Timestamp the current Needs-You state was set. Set: checkIdleNotify / reconcile.
 * @property {WebSocket} [_primaryWs] - The WS currently treated as this session's primary viewer. Set: subscribe/activation handlers.
 * @property {string} [worktree_path] - Git worktree path associated with this session. Set: createSession.
 * @property {Object} [_tuiModes] - Detected TUI mode flags (alt-screen, bracketed paste, ...). Set: PTY output parser.
 * @property {string} [agentKind] - High-level agent kind classification. Set: createSession.
 * @property {string} [agentMode] - Agent operating mode. Set: createSession.
 * @property {string} [agentType] - Detected/normalized agent type. Set: detectAgentType path.
 * @property {string} [branch] - Git branch associated with the session's worktree. Set: createSession.
 * @property {number} [cpuPct] - Last-sampled CPU percent for the session's process group. Set: resource sampler.
 * @property {number} [createdAt] - Creation timestamp. Set: createSession.
 * @property {number} [lastActivity] - Timestamp of last observed activity of any kind. Set: activity trackers.
 * @property {number} [lastMeaningfulActivityAt] - Timestamp of last activity judged "meaningful" (not spinner noise). Set: checkIdleNotify.
 * @property {string} [model_pinned] - Whether the model was explicitly pinned by the user. Set: model-sync job.
 * @property {string} [model_provider_id] - Provider id backing the selected model. Set: model-sync job.
 * @property {string} [model_registry_id] - Registry id for the selected model. Set: model-sync job.
 * @property {number} [pid] - Root PID of the spawned PTY process. Set: spawn path.
 * @property {number} [procCount] - Process-group descendant count at last sample. Set: resource sampler.
 * @property {number} [resourceSampledAt] - Timestamp of last resource sample. Set: resource sampler.
 * @property {number} [rssMB] - Last-sampled RSS in MB for the session's process group. Set: resource sampler.
 * @property {string} [taskType] - Task classification for this session. Set: createSession.
 * @property {Object} [_surfacePreference] - Persisted per-agent surface preference. Set: handleSessionSurfacePreference.
 * @property {boolean} [_surfacePreferenceLoaded] - True once surface preference has been loaded/saved. Set: handleSessionSurfacePreference.
 * @property {number} [_activeTurnStartedAt] - Timestamp the current provider turn started. Set: turn-evidence tracking.
 * @property {string} [_activeTurnSource] - Source of the most recent turn-open evidence. Set: turn-evidence tracking.
 * @property {number} [_activeTurnLastEvidenceAt] - Timestamp of the last turn-activity evidence. Set: turn-evidence tracking.
 * @property {boolean} [_activeTurnOpen] - True while a provider turn is considered open. Set: turn-evidence tracking / checkIdleNotify.
 * @property {number} [_backgroundTerminalCount] - Count of background (non-primary) terminal viewers. Set: subscription tracking.
 * @property {string} [_claudeProjectDir] - Claude CLI project directory for this session. Set: provider hook handlers.
 * @property {string} [_lifecyclePinned] - Reason this session is pinned against lifecycle park/sleep. Set: lifecycle manager.
 * @property {Object|null} [_resumeRung] - Resume ladder answer ({ rung, coverage, offerStoreFirst, restoreError, code, message, resumeId}) while the local transcript is missing; null otherwise. Set: resume preflight failure.
 * @property {string} [_parkReason] - Reason code recorded when the session was parked. Set: lifecycle park path.
 * @property {string} [_restoreInterruptionClearedBy] - Source that cleared the restore interruption (with _restoreInterruptionClearedAt); only user-action sources retire the replayed chip. Set: _clearRestoreInterruption.
 * @property {Object} [_restoreInterruption] - Details of an interruption observed mid-restore. Set: restore runtime.
 * @property {string} [_restoreWakeSource] - Source of the last restore wake verdict ('revived' is replayed to sockets that attach late). Set: announceRestoredSessionLive.
 * @property {Object} [_wakeQueued] - True/record when this session is queued for wake. Set: wake scheduler.
 * @property {Function} [_clearPlanDecisionPending] - Clears a pending plan-card decision, given a reason. Set: plan-card wiring.
 * @property {boolean} [_forceCleanFinalRenderOnIdle] - Forces a clean final render pass once idle. Set: idle-settle path.
 * @property {number} [_lastBusyStatusAt] - Timestamp of the last observed busy-status line. Set: busy-status parser.
 * @property {string} [_lastBusyStatusSource] - Source of the last busy-status observation. Set: busy-status parser.
 * @property {number} [_lastNonResolvingWaitingInputAt] - Timestamp of the last waiting-input event that was NOT resolved by a subsequent submit. Set: checkIdleNotify.
 * @property {number} [_lastWaitingResolveInputAt] - Timestamp the last waiting-input state was resolved by a submit. Set: input-submit handler.
 * @property {Function} [_planCardOnDetect] - Callback invoked when a plan card is detected in viewport text. Set: plan-card wiring.
 * @property {boolean} [_planCardPending] - True while a plan card's decision is pending. Set: plan-card wiring.
 * @property {boolean|null} [_waitingForInputLiveConfirmed] - Whether the current waiting-for-input state has been confirmed against the live viewport. Set: checkIdleNotify / reconcile.
 * @property {string} [_waitingForInputMessage] - Human-readable message describing the current Needs-You state. Set: checkIdleNotify / reconcile.
 * @property {number} [_lastActivation] - Timestamp this session was last activated (brought to foreground). Set: activation handler.
 * @property {number} [_resumeLoadingFileSize] - Size in bytes of the transcript being loaded during resume. Set: resume runtime.
 * @property {number} [_resumeLoadingStartedAt] - Timestamp the current resume load began. Set: resume runtime.
 * @property {string} [_tokenJsonlPath] - JSONL path used for token/cost accounting. Set: token accounting.
 * @property {boolean} [_tokenSeedTried] - True once an initial token-accounting seed read has been attempted. Set: token accounting.
 * @property {number} [_wakeQueuePosition] - Position of this session in the wake queue. Set: wake scheduler.
 */

class SessionNotFoundError extends Error {
  constructor(sessionId) {
    super(`Session not found: ${sessionId}`);
    this.name = 'SessionNotFoundError';
    this.code = 'SESSION_NOT_FOUND';
    this.sessionId = sessionId;
  }
}

// Observed-dominant normalization: the overwhelming majority of existing
// `sessions.get(...)` call sites pass the id straight through with no
// coercion (String()/trim() happen, when they happen at all, upstream of
// the .get() call, at the caller's own risk/responsibility). getSession/
// requireSession therefore do NOT add normalization; adding any here would
// silently change lookup behavior for ids that differ only by the
// normalization we didn't previously apply. Do not add trim/String()
// coercion here without surveying the call sites first.
function getSession(id) {
  return sessions.get(id);
}

function listSessions() {
  return [...sessions.values()];
}

function requireSession(id) {
  const session = getSession(id);
  if (!session) throw new SessionNotFoundError(id);
  return session;
}

module.exports = { sessions, sessionEvents, getSession, listSessions, requireSession, SessionNotFoundError };
