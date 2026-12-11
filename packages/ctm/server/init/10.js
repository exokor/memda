const S = require('../state');
const wsOutbound = require('../parts/01-ws-outbound');
const getMemda = require('../parts/02-get-memda');
const completeRestore = require('../parts/03-complete-restore');
const handleMemda = require('../parts/04-handle-memda');
const pdbOwner = require('../parts/05-db-owner');
const runCtm = require('../parts/06-run-ctm');
const dispatchMobile = require('../parts/07-dispatch-mobile');
const getHeadless = require('../parts/08-get-headless');
const notifyConversation = require('../parts/09-notify-conversation');
const remoteTerminal = require('../parts/13-remote-terminal');
const recentSession = require('../parts/16-recent-session');
const scheduleRecent = require('../parts/17-schedule-recent');
const markServer = require('../parts/19-mark-server');
const apiSession2 = require('../parts/21-api-session-2');
const loadMessages = require('../parts/23-load-messages');
const recordLifecycle = require('../parts/26-record-lifecycle');
const stateSync = require('../parts/27-state-sync');
const terminalTail = require('../parts/28-terminal-tail');
const waitState = require('../parts/30-wait-state');
const resolveMemda = require('../parts/31-resolve-memda');
const resumeLifecycle = require('../parts/32-resume-lifecycle');
const fireResume = require('../parts/33-fire-resume');
const apiResume = require('../parts/34-api-resume');
const cachedSnapshot = require('../parts/35-cached-snapshot');
const imageDelivery = require('../parts/36-image-delivery');
const executeGeometry = require('../parts/37-execute-geometry');
const handleClient = require('../parts/38-handle-client');
const readStored = require('../parts/41-read-stored');
const sessionPayload = require('../parts/44-session-payload');
const restoreIdentity = require('../parts/45-restore-identity');
const heartbeatToken = require('../parts/46-heartbeat-token');
const apiInstance = require('../parts/48-api-instance');
const papiCapabilities = require('../parts/50-api-capabilities');
const startDeferred = require('../parts/54-start-deferred');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const PTY_OUTPUT_DRAIN_BUDGET_MS = 8;
const PLAN_CARD_CONVERGE_INTERVAL_MS = 400;
const PLAN_CARD_CONVERGE_MAX_ATTEMPTS = 8;
const SCROLLBACK_TAIL_CACHE_BYTES = 196608;

// ONE boot line when CTM_MAX_LIVE_SESSIONS is still set. The live-session COUNT limit is gone
// (an earlier change): lib/session-lifecycle.js reads no such key any more, nothing refuses a wake
// for count, and memory-pressure parking is the machine's protection. A knob someone deliberately
// set in a launchd plist or profile must not be ignored in silence, so say so once -- at the one
// place the server boots, not on every config read.
{
  const capNotice = require('../../lib/live-session-cap-notice').ignoredLiveSessionCapNotice(process.env);
  if (capNotice) console.warn(capNotice);
}

// Sibling of the durable-answer handler just above — a user-created
// deny perm rule for a codex Network(host) prompt that keeps re-firing gets
// exactly one aggregate Pending card per window (via the SAME
// _escalateUnresolvedApprovalToPending cooldown/dedupe the allow lane and the
// unresolved-rescue path already share), never a per-attempt card. Kept as a
// separate handler/lane (never merged with setApprovalRepeatEscalationHandler
// above), deliberately kept separate.
S.approvalAgent.setApprovalDenyEscalationHandler(({ sessionId, session, interaction, count, windowMs, rule }) => {
  const minutes = Math.max(1, Math.round(windowMs / 60000));
  return S._escalateUnresolvedApprovalToPending(
    sessionId,
    session,
    interaction,
    `CTM auto-denied this ${count}× in the last ${minutes} min (deny rule: ${rule}).`,
  );
});
// A durable rule's
// lifetime match count crossing 50 (then every 10x: 500, 5000, ...) gets ONE Pending card
// naming the rule, its origin, and the count — reusing the SAME escalate-to-Pending channel
// Wired above rather than a new notification path. This is a notice, not a withhold:
// the auto-answer for THIS occurrence has already happened by the time the handler fires.
S.approvalAgent.setApprovalVolumeNoticeHandler(({ sessionId, session, interaction, label, autoLearnedSource, count, threshold }) => {
  const originText = autoLearnedSource ? ` (auto-learned from ${autoLearnedSource})` : '';
  return S._escalateUnresolvedApprovalToPending(
    sessionId,
    session,
    interaction,
    `Approval rule "${label}"${originText} has auto-answered ${count}× (crossed ${threshold}) — review: keep it, or retire it.`,
  );
});
try {
  S.setApprovalDecisionExecutor(async ({
    sessionId, expectedPromptId, decision, optionScope,
  }) => {
    const session = S.sessions.get(sessionId);
    if (!remoteTerminal._isLiveTerminalSession(session)) {
      return { verified: false, status: 'session-unavailable', reasonCode: 'session_unavailable' };
    }
    const providerResolution = S._approvalProviderForSession(sessionId, '');
    if (!providerResolution.ok) {
      return {
        verified: false,
        status: 'provider-unavailable',
        reasonCode: providerResolution.reasonCode,
      };
    }
    const screen = await getHeadless._getHeadlessText(sessionId, 700);
    if (!screen) {
      return { verified: false, status: 'snapshot-unavailable', reasonCode: 'snapshot_unavailable' };
    }
    S.approvalAgent.clearSessionDedup(sessionId);
    return S.approvalAgent.executeApprovedProviderInteraction({
      sessionId,
      session,
      cleanText: screen,
      providerId: providerResolution.providerId,
      headlessWorker: S.headlessWorker,
      broadcastFn: terminalTail.broadcastToSession,
      optionScope,
      expectedPromptId,
      source: 'human_pending',
      decisionPayload: {
        type: 'approval-decision',
        sessionId,
        decision,
        decidedBy: 'human-pending',
        label: decision === 'approved' ? 'Approved from Pending' : 'Denied from Pending',
        reasoning: 'The user resolved the exact current provider prompt.',
        riskLevel: 'high',
      },
      snapshotProvider: sid => getHeadless._getHeadlessText(sid, 700),
      verifySnapshotProvider: sid => getHeadless._getHeadlessText(sid, 700),
    });
  });
} catch {}
// Pending-tab resolution of the LIVE hook park's own row: route it through the
// still-open PreToolUse hook (via the runtime approval executor, hook:<requestId>)
// instead of the terminal-prompt executor above — a park has no on-screen prompt
// to revalidate. approvalHook.resolveLiveHookParkAction is the pure decision (id
// match + decision mapping); this closure only supplies the live pointers.
try {
  S.setLiveHookParkResolver(async ({ id, sessionId, decision }) => {
    const action = S.approvalHook.resolveLiveHookParkAction({
      rowId: id,
      decision,
      parkRowId: S._hookParkDecisionRow.get(sessionId),
      parkRequestId: S._hookApprovalPark.pendingRequestId(sessionId),
    });
    if (!action) return null;
    const result = await S._runtimeApprovalExecutor.execute({
      sessionId, approvalId: action.approvalId, decision: action.decision, source: 'human_pending',
    });
    return { verified: result?.ok === true, reasonCode: String(result?.error || '') };
  });
} catch (e) { console.error('[approval-hook] live-park resolver wiring failed:', e.message); /* expected: best-effort — a live park then falls to its normal expire/timeout path */ }
try {
  S.setManualConversationImportRunner(() => {
    const requested = notifyConversation.requestConversationImport('manual-api');
    return { requested, deferred: !requested };
  });
} catch {}
try { S.setPromptsListOffThread(scheduleRecent._listPromptsOffThread); } catch {}
try { S.setConversationsListOffThread(scheduleRecent._listConversationsOffThread); } catch {}
try { S.setConversationReader(apiSession2._fetchCanonicalConversationResponseOffThread); } catch {}
try { S.setMemdaImportAuthorityResolver(resolveMemda.resolveMemdaImportAuthority); } catch { /* expected: best-effort wiring — the DB-only default resolver still applies if this throws */ }
try { S.setSessionDiagnosticRecorder(wsOutbound.recordSessionDiagnostic); } catch { /* expected: best-effort wiring — the default diagnostic path still applies if this throws */ }
// Override db.js's main-thread shadow-repair provider (_sessionMessageRowsForShadowRepair, wired
// at db.js module load) with a read-pool-backed one now that _runReadPoolOp exists. PG shadow
// session repair (packages/shared/storage/direct-shadow.js _repairSessionMessageRows, fired
// repeatedly for giant sessions whose PG copy drifted) was reading the FULL session
// (`SELECT role,text,timestamp,meta ... ORDER BY message_index`) ON
// THE MAIN THREAD every repair. The consumer already awaits the provider
// (`Promise.resolve().then(() => readRows(id, {cause}))`), so returning a Promise here is a
// drop-in. getSessionMessagesArray (lib/session-messages-page.getMessagesArray) runs the
// byte-identical SQL + row mapper as the old sync db.js provider, just off-thread — parity by
// construction. A pool failure defers repair; it must never materialize a giant transcript on
// the main thread or replace the shadow with an empty result.
try {
  const readSessionRowsForShadowRepair = async (sessionId) => {
    try {
      return await runCtm._runReadPoolOp('getSessionMessagesArray', {
        dbPath: S.dbModule.getDbPath(),
        sessionId,
        telemetryReason: 'shadow-repair',
      }, { heavy: true });
    } catch (error) {
      throw new Error(`session row shadow repair deferred: ${error && error.message ? error.message : String(error)}`);
    }
  };
  S.dbModule.setSessionRowsShadowRepairReader?.(readSessionRowsForShadowRepair);
  require('../../lib/transcript-store').setTranscriptShadowRepairProvider({
    getSessionMessageRows: readSessionRowsForShadowRepair,
  });
} catch {}

// --- Agent resume lifecycle -------------------------------------------------------------------
// Resume readiness is provider capability, not a Codex special case. A provider with a rendered-
// frame detector is not interactive merely because it printed startup diagnostics: only its first
// cursor-addressed frame can release the client cover. Legacy Codex helper/env names remain aliases.
S.RESUME_LOADING_ENABLED = process.env.CTM_RESUME_LOADING !== '0';
S.RESUME_EXIT_LOOP_MAX = Math.max(1, Number(process.env.CTM_RESUME_EXIT_LOOP_MAX) || 3);
// Output-SILENCE window for the first-frame watchdog (see lib/resume-firstframe-watchdog.js):
// a resume fails only after no rendered frame AND `RESUME_FIRSTFRAME_MS` of PTY quiet — NOT a
// fixed deadline from the first byte. A large transcript replay that streams continuously slides
// the deadline forward and is never killed; the _resumeLoadingMaxMs cap is the absolute ceiling.
S.RESUME_FIRSTFRAME_MS = Math.max(10000, Number(process.env.CTM_RESUME_FIRSTFRAME_MS) || 120000);
S._resumeAttemptTracker = S.createResumeAttemptTracker({ maxFailures: S.RESUME_EXIT_LOOP_MAX });
S.RESUME_LIFECYCLE_V2_ENABLED = S.serverConfig.CTM_RESUME_LIFECYCLE_V2 !== '0';
S.RESUME_VIEWPORT_READINESS_ENABLED = process.env.CTM_RESUME_VIEWPORT_READINESS !== '0';
S.INPUT_READINESS_ENABLED = (process.env.CTM_INPUT_READINESS || '') !== '0';
S.INPUT_READY_GATE_ENABLED = (process.env.CTM_INPUT_READY_GATE || '') !== '0';
// Refuse to convert an unreadable terminal mirror into a "the agent never became interactive"
// verdict. Set to '0' to restore the behavior where an unreadable mirror killed
// the resume.
S.RESUME_VIEWPORT_READ_GUARD_ENABLED = process.env.CTM_RESUME_VIEWPORT_READ_GUARD !== '0';
S.RESUME_INTERACTIVE_HANDOFF_ENABLED = process.env.CTM_RESUME_INTERACTIVE_HANDOFF !== '0';
S.RESUME_PHASE_WATCHDOGS_ENABLED = process.env.CTM_RESUME_PHASE_WATCHDOGS !== '0';
// Fast-ready. Default ON — a rendered-frame chunk (or first byte, for providers with no
// frame detector) clears _resumeLoading directly from the raw PTY stream instead of waiting on the
// viewport classifier's headless round-trip. =0 reverts to pure classifier gating.
S.RESUME_FASTREADY_ENABLED = process.env.CTM_RESUME_FASTREADY !== '0';
S.CLAUDE_READY_DETECTOR_V2_ENABLED = process.env.CTM_CLAUDE_READY_DETECTOR_V2 !== '0';
S.RESUME_FRAME_UNLOCK_ENABLED = process.env.CTM_RESUME_FRAME_UNLOCK !== '0';
S.CODEX_RESUME_CWD_GUARD_ENABLED = process.env.CTM_CODEX_RESUME_CWD_GUARD !== '0';
// Was the "watchdogs mark, never kill" policy — mark-only default OFF-by-
// default-meaning-ON (=1 restored kill). A deadline that
// downgrades to a `slow` chip and re-arms whenever the session has produced output is not a
// deadline: it never reaches a terminal outcome. Default flipped ON in
// source (repo convention: only an explicit '0' opts back into the old mark-only-forever
// behavior). The no-byte watchdog is never affected either way — it already always kills.
S.RESUME_WATCHDOG_KILL_ENABLED = process.env.CTM_RESUME_WATCHDOG_KILL !== '0';
// The quiet/safety deadlines above are
// mark-only by design once the PTY has produced any output — every deadline firing
// downgrades to a `stalled` mark and re-arms instead of terminating (lib/resume-attempt-state.js
// shouldKillOnWatchdog), so a large session can run far past the nominal budget. This is a
// SECOND, independent ceiling armed from the activation anchor
// (session._wakePhases.activationRequestedAt) on a parent-side timer that reads no PTY-
// output/byte/mark state at all, so nothing on that path can starve or re-arm it. See
// lib/resume-hard-ceiling.js for the pure decision.
S.RESUME_HARD_CEILING_ENABLED = S.resumeHardCeilingEnabled();
S.RESUME_HARD_CEILING_MS = S.resumeHardCeilingMs();
// Exit AWAITING_USER on positive evidence (readable viewport + provider actively
// generating + no menu still parses out of it) instead of leaving the prompt latched forever with
// no evidence-based exit. Default ON — see lib/resume-attempt-state.js shouldVacatePrompt for why
// byte volume alone is deliberately never the trigger. =0 restores the previous behaviour byte-for-byte.
S.RESUME_PROMPT_VACATE_ENABLED = process.env.CTM_RESUME_PROMPT_VACATE !== '0';
// Click repair. A tap that arrives while the attempt is latched AWAITING_USER but a
// click-time read PROVES the menu is genuinely gone (ok:true, no menu) is proof of divergence —
// the server insists a prompt is open while the live screen has none. Reuses the SAME evidence
// check (shouldVacatePrompt) rather than a second policy: actively-generating vacates
// the stale card, otherwise the published prompt is marked stale so the client can offer an exit.
// Default ON. =0 restores the previous behaviour byte-for-byte for the repair only — the read-honesty
// fix from _getHeadlessTextRead still applies regardless of this flag.
S.RESUME_CLICK_REPAIR_ENABLED = process.env.CTM_RESUME_CLICK_REPAIR !== '0';
S.RESUME_PROMPT_FIRST_ENABLED = process.env.CTM_RESUME_PROMPT_FIRST !== '0';
// Codex's own startup update modal
// defaults its highlight to "Update now" (runs `brew upgrade --cask codex`), and on a machine
// where a root-owned /usr/local/bin/codex shadows the brew-installed binary on PATH that upgrade
// can never change the binary that runs, so the modal returns forever and holds input on the
// session indefinitely (detectCodexStartupDialog, lib/input-readiness.js:262-277). Default ON —
// this is a safety fix, independent of RESUME_PROMPT_FIRST_ENABLED (the general menu-driven
// auto-answer feature above), because the update modal's three options render on ONE line
// ("1. Update now …  2. Skip  3. Skip until next version") which lib/terminal-choice.js's
// per-line NUMBERED_RE cannot split into distinct options — hence resume-viewport-classifier.js
// marks this prompt canSelectStructurally:false and it needs its own answer path, not the
// generic menu navigator. =0 restores the earlier behavior of holding input forever.
S.CTM_CODEX_UPDATE_DIALOG_SKIP_ENABLED = process.env.CTM_CODEX_UPDATE_DIALOG_SKIP !== '0';
// Attempt the pre-rendered-frame prompt classification even when this chunk isn't
// itself a rendered-frame repaint (e.g. a menu that redraws via plain line output).
// Only widens WHEN detection is attempted; _dispatchResumePromptBeforeRenderedFrame's
// own dedupe/fingerprint gate (server.js ~3066-3071) still decides whether it fires.
S.RESUME_PROMPT_FASTPATH_ENABLED = (process.env.CTM_RESUME_PROMPT_FASTPATH !== '0');
S.RESUME_TERMINAL_CLEAR_MS = S.serverConfig.CTM_RESUME_TERMINAL_CLEAR_MS === '0'
  ? 0
  // Rollout gate: set CTM_RESUME_TERMINAL_CLEAR_MS=8000 only after the
  // 48-hour soak proves a sub-1% detector-miss rate.
  : Math.max(1_000, Number(S.serverConfig.CTM_RESUME_TERMINAL_CLEAR_MS) || 30_000);
// Pause the post-restore background drain while any interactive (user-click)
// session activation is in flight (see lib/resume-drain-gate.js). This is the "priority
// lane" behavior — if the other agent's own CTM_RESUME_PRIORITY_LANE flag lands under a
// different name, this reads the SAME env var independently (kept as its own constant so
// the two additions never collide on a duplicate declaration).
S.RESUME_DRAIN_PAUSE_FOR_INTERACTIVE_ENABLED = S.serverConfig.CTM_RESUME_PRIORITY_LANE !== '0';
// Storm shaping. Default ON — bounds concurrent BACKGROUND (auto-resume-drain)
// provider-CLI resumes whose transcript exceeds RESUME_STORM_LARGE_TRANSCRIPT_BYTES to
// min(2, floor(cores/6)) (floor 1); small transcripts are never gated, and a user-click
// resume always bypasses the wait (see lib/resume-storm-budget.js). =0 restores unbounded
// concurrency (earlier behavior) — kill-switch for a bad interaction in the field.
S.RESUME_STORM_BUDGET_ENABLED = process.env.CTM_RESUME_STORM_BUDGET !== '0';
S.RESUME_STORM_PROMOTE_ENABLED = process.env.CTM_RESUME_STORM_PROMOTE !== '0';
S.RESUME_DRAIN_DIET_ENABLED = process.env.CTM_RESUME_DRAIN_DIET !== '0';
S._resumeDrainNumber = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
S.RESUME_DRAIN_MAX_IDLE_MS = Math.max(
  0,
  S._resumeDrainNumber(process.env.CTM_DRAIN_MAX_IDLE_HOURS, 24) * 60 * 60 * 1000,
);
S.RESUME_DRAIN_MAX_BYTES = Math.max(
  0,
  S._resumeDrainNumber(process.env.CTM_DRAIN_MAX_BYTES, 1024 * 1024 * 1024),
);
S.RESUME_DRAIN_MRU_TOP_K = Math.max(
  0,
  Math.floor(S._resumeDrainNumber(process.env.CTM_DRAIN_MRU_TOP_K, 3)),
);
S.RESUME_STORM_LARGE_TRANSCRIPT_BYTES = 100 * 1024 * 1024;
S.RESUME_STORM_CONCURRENCY = Math.max(1, Math.min(2, Math.floor((os.cpus().length || 1) / 6)));
S._resumeStormBudget = S.createResumeStormBudget({
  limit: S.RESUME_STORM_CONCURRENCY,
  thresholdBytes: S.RESUME_STORM_LARGE_TRANSCRIPT_BYTES,
});
S.RESUME_TERMINAL_PHASES = [
  S.RESUME_PHASE.READY, S.RESUME_PHASE.BLOCKED, S.RESUME_PHASE.EXITED, S.RESUME_PHASE.CANCELLED,
];

// Failure codes whose meaning depends on having actually seen the terminal.
S._VIEWPORT_DERIVED_FAILURE_REASONS = new Set([
  'quiet_before_composer',
  'resume_active_budget_exceeded',
]);

S._resumeLifecycleCoordinator = S.createResumeSessionCoordinator({
  noByteMs: fireResume._resumeFirstByteWatchdogMs(
    S.serverConfig.CTM_RESUME_FIRSTBYTE_MS || S.serverConfig.CTM_CODEX_RESUME_FIRSTBYTE_MS,
  ),
  noByteScaler: (session, baseMs) => S.resumeFirstByteBudgetMs({ baseMs, transcriptBytes: Number(session?._resumeLoadingFileSize || session?.fileSize || 0) }),
  quietMs: S.RESUME_FIRSTFRAME_MS,
  safetyMs: Math.max(60_000, Number(S.serverConfig.CTM_RESUME_LOADING_MAX_MS) || 600_000),
  settleMs: Math.max(20, Number(process.env.CTM_RESUME_VIEWPORT_SETTLE_MS) || 80),
  viewportReadiness: S.RESUME_VIEWPORT_READINESS_ENABLED,
  inputReadinessEnabled: S.INPUT_READINESS_ENABLED,
  watchdogsEnabled: S.RESUME_PHASE_WATCHDOGS_ENABLED,
  viewportReadGuard: S.RESUME_VIEWPORT_READ_GUARD_ENABLED,
  watchdogKillEnabled: S.RESUME_WATCHDOG_KILL_ENABLED,
  terminalClearMs: S.RESUME_TERMINAL_CLEAR_MS,
  getCurrentSession: (sessionId) => S.sessions.get(sessionId) || null,
  // Pass the {ok,text} form through: the coordinator must not mistake an unreadable mirror for a
  // provider that never reached its composer.
  getViewportText: (sessionId) => getHeadless._getHeadlessViewportRead(sessionId, 900),
  onRecoveredPromptCandidate: S.RECOVERED_PROMPT_RESCUE_ENABLED
    ? ({ session, generation, providerId, viewportText }) => {
      if (S.sessions.get(session.id) !== session
          || Number(session._launchPlanGeneration || 0) !== Number(generation || 0)) {
        return null;
      }
      wsOutbound.recordSessionDiagnostic(session.id, 'recovered-prompt-candidate', {
        schemaVersion: 1,
        providerId: String(providerId || ''),
        resumeGeneration: Number(generation || 0),
        processGeneration: waitState._terminalProcessGeneration(session),
      });
      return S._recoveredPromptRescueService.revalidateRecoveredCandidate(session, {
        providerId,
        viewportText,
      });
    }
    : null,
  probeForEvidence: handleClient._probeResumeEvidence,
  hasRuntimeProgress: (session, at) => {
    const sampledAt = Math.max(0, Number(session?.resourceSampledAt) || 0);
    const freshnessMs = Math.max(
      30_000,
      2 * Math.max(1000, Number(S._lifecycleConfig.resourceSampleMs) || 5000),
    );
    return sampledAt > 0
      && Math.max(0, Number(at) - sampledAt) <= freshnessMs
      && Number(session?.cpuPct || 0) >= 1;
  },
  publish: resumeLifecycle._publishResumeLifecycle,
  clearResumeLoading: fireResume._clearResumeLoading,
  recordDiagnostic: (session, type, detail) => {
    wsOutbound.recordSessionDiagnostic(session.id, type, detail);
    // Feed the resume-prompt latency gate ring on every transition into
    // awaiting_user — same event this hook already forwards to telemetry below.
    if (type === 'resume-transition' && detail?.to === 'awaiting_user') {
      try { wsOutbound._recordResumePromptLatency(detail.elapsedMs); } catch { /* expected: latency-ring feed is best-effort telemetry; never block the resume-transition hook */ }
    }
    try {
      for (const event of S.resumeTelemetryEvents(type, detail)) {
        S.telemetry.track(event.name, event.properties);
      }
    } catch {}
  },
  terminate: resumeLifecycle._terminateResumeLifecycle,
  promptVacateEnabled: S.RESUME_PROMPT_VACATE_ENABLED,
  // Deliberately ASYMMETRIC catch defaults. An error in EITHER probe must never produce a
  // vacate — activelyGenerating fails closed to false (not generating), menuPresent fails closed to
  // true (assume the menu is still there). Both defaults point the same direction: "we couldn't
  // tell, so don't dismiss a real prompt."
  activelyGenerating: (session, viewportText) => {
    try { return waitState._providerActivelyGenerating(session, terminalTail.stripAnsi(String(viewportText || ''))); }
    catch { return false; }        // an error is NOT evidence the prompt is gone
  },
  menuPresent: (viewportText) => {
    try { return !!S.terminalChoice.extractTerminalChoice(String(viewportText || '')); }
    catch { return true; }         // FAIL SAFE: if we cannot tell, assume the menu is still there
  },
  clearWaitCard: (session) => { try { waitState._clearWaitCard(session.id, session, 'resume-prompt-vacated', ''); } catch {} },
});

// Default-ON in source per hard project
// rule — never gated via plist/.env. Governs only the [resume] span line + its rtCount/readyMs/
// gapMs/path fields below; does not touch the pre-existing agent/id/attempt/.../code fields or
// the recordSessionDiagnostic ring, which stay unconditional (nothing new to gate there).
S.RESUME_SPAN_TELEMETRY = S.serverConfig.CTM_RESUME_SPAN_TELEMETRY !== '0';

// --- resume-blocked quarantine -----------------------------------------------------------
// Resumability is a physical-prerequisite question (transcript/rollout file exists, agent CLI
// resolvable). A DETERMINISTIC failure of that check (the file is missing, the CLI can't be
// found) will not heal on retry — so instead of letting the existing restore triggers (deferred-
// restore re-entry, background auto-resume drain, attach) hammer it on the same backoff ladder as
// a transient hiccup (spawn EAGAIN, a timeout with no reason code), we quarantine the session:
// mark it `resume_blocked` with a reason, and every auto-retry trigger short-circuits on that
// mark. Deliberately an in-memory Map (not a DB column) keyed by CTM session id — it only needs
// to survive within this process's lifetime (a restart re-runs preflight for every session fresh,
// and "Start fresh here" always moves the user to a brand-new session id anyway).
S._resumeBlockedSessions = new Map(); // ctmSessionId -> { code, message, reason, agentType, blockedAt }

S._DETERMINISTIC_PREFLIGHT_CODES = new Set([
  'missing_claude_transcript',
  'missing_codex_rollout',
  'agent_cli_not_found',
  // A Codex
  // thread created on a gateway provider no native config load can resolve. Retrying cannot heal it
  // — the picker (or the journal-backed repair) is the only way out — so it quarantines.
  'codex_provider_missing',
]);

// The pure relative-origin rule now lives in lib/resume-origin-facts.js, so this
// launch-plan projection, the resume-blocked record and the transcripts route share exactly one rule.
// Re-exported here under the name every existing call site in this file already uses.
{ const __split_t = require('../../lib/resume-origin-facts'); S._resumeOriginFor = __split_t.resumeOriginFor; S.resumeOriginRecordFields = __split_t.resumeOriginRecordFields; }

// Transcript guard for user-visible restore requests (lib/transcript-guard-job.js): one lazily created
// handle whose store calls run as db-owner ops.
S._transcriptGuardHandle = null;
S.memdaTranscript.setRestoreHook(fireResume._restoreTranscriptFromArchive);
S.RESUME_FIRSTBYTE_MS = fireResume._resumeFirstByteWatchdogMs(
  S.serverConfig.CTM_RESUME_FIRSTBYTE_MS || S.serverConfig.CTM_CODEX_RESUME_FIRSTBYTE_MS,
);

// The complete prepared-create
// orchestration moved to lib/session-create/prepared.js and is wired here by explicit dependency
// injection -- one host object whose keys are the SAME names the in-place body already read.
// Creating the factory executes nothing (no admission, env/config read or SQL), and `_ownerRecovery`
// is handed over as a live getter because this module assigns it further up.
S.preparedSessionCreate = require('../../lib/session-create/prepared').createPreparedSessionCreate({
  // Admission / identity
  crypto,
  _sessionMcpProfileSetting: wsOutbound._sessionMcpProfileSetting,
  _wsSend: wsOutbound._wsSend,
  _codingSessionGenerationRuntime: S._codingSessionGenerationRuntime,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
  isSessionResumeBlocked: fireResume.isSessionResumeBlocked,
  clearSessionResumeBlocked: fireResume.clearSessionResumeBlocked,
  // The module's two session reads go through server-state.js's own `getSession`
  // accessor (exactly `sessions.get(id)`) instead of the raw registry Map.
  getSession: S.getSession,
  // Input / local path
  serverConfig: S.serverConfig,
  path,
  fs,
  detectAgentType: S.detectAgentType,
  extractResumeTarget: S.extractResumeTarget,
  // Metadata / planning
  _runReadPoolOp: runCtm._runReadPoolOp,
  dbModule: S.dbModule,
  _cacheSessionOwnershipProjection: apiInstance._cacheSessionOwnershipProjection,
  _launchPlanWarmInputs: pdbOwner._launchPlanWarmInputs,
  _launchPlanCoordinator: S._launchPlanCoordinator,
  AGENT_CLI_CACHE_FILE: S.AGENT_CLI_CACHE_FILE,
  codexPaths: S.codexPaths,
  process,
  MEMDA_PORT: S.MEMDA_PORT,
  _lifecycleWakeExperimentArm: S._lifecycleWakeExperimentArm,
  SESSION_TRANSCRIPT_TRASH_ROOT: S.SESSION_TRANSCRIPT_TRASH_ROOT,
  _noteLaunchPlanReadinessGeneration: pdbOwner._noteLaunchPlanReadinessGeneration,
  // Seed / transcript / preflight
  _readScrollbackSnapshotForRestoreAsync: restoreIdentity._readScrollbackSnapshotForRestoreAsync,
  _resolveMissingTranscriptRung: fireResume._resolveMissingTranscriptRung,
  _notifyPreparedResumePreflightFailure: fireResume._notifyPreparedResumePreflightFailure,
  _isDeterministicPreflightFailure: fireResume._isDeterministicPreflightFailure,
  _shouldRefreshLaunchReadinessForBlock: fireResume._shouldRefreshLaunchReadinessForBlock,
  _refreshLaunchReadiness: pdbOwner._refreshLaunchReadiness,
  errorSink: S.errorSink,
  transcriptSource: S.transcriptSource,
  _awaitCodexMcpReadinessForPlan: S._awaitCodexMcpReadinessForPlan,
  _resumeReadyEstimator: S._resumeReadyEstimator,
  // Trusted create / rollback
  _trustedLaunchPlans: S._trustedLaunchPlans,
  _newPtyStartupAttempt: apiResume._newPtyStartupAttempt,
  handleCreate: apiResume.handleCreate,
  ptyStartupCommitComplete: S.ptyStartupCommitComplete,
  _rollbackPtyStartupAttempt: apiResume._rollbackPtyStartupAttempt,
  console,
  // The duplicate-create re-answer frame, next to the memda one identity.js already
  // owns; the module sends it, server.js only builds it.
  sendNativeSessionCreated: resolveMemda._sendNativeSessionCreated,
  // The optional
  // GitHub session-selector service. It is created in server/init/14.js (after the DB is ready) as
  // `S.githubSessionService`, so this is a LAZY getter ON PURPOSE: init/10 runs first, and touching
  // the binding here would be a TDZ read. A test host that omits the dep is unchanged.
  getGithubSessionService: () => S.githubSessionService,
  get _ownerRecovery() { return S._ownerRecovery; },
});

S.sessionCreateIdentity.configure(() => ({
  consumeTrustedLaunchPlan: (plan) => S._trustedLaunchPlans.delete(plan),
  getSession: S.getSession,
  handleAttach: S.attachGeometry.handleAttach,
  home: S.serverConfig.HOME,
  isAbsolute: path.isAbsolute,
  isTrustedLaunchPlan: (plan) => S._trustedLaunchPlans.has(plan),
  joinPath: path.join,
  now: Date.now,
  randomUUID: crypto.randomUUID,
  // Read-through the SAME off-thread _restoreIdentityCache the
  // auto-resume pass already builds (see the comment above
  // _restoreIdentityCacheGet) for the `-n`/`--name` launch-seed's title read, instead of
  // resolve-launch-params.js doing its own synchronous getSessionTitleNew(id) call on every
  // launch. `undefined` (cache miss / non-restore launch) tells the callee to fall back to
  // the live read exactly as before — this is read-through, never authoritative.
  resolveLaunchParams: ({ msg, ws, id, preparedLaunchPlan, cwd }) => S.resolveCreateLaunchParams({
    msg, ws, id, preparedLaunchPlan, serverConfig: S.serverConfig, PORT: S.PORT, cwd,
    // The TRUSTED data dir (S.CONFIG_DIR is lib/data-dir.js's canonical resolver) the
    // launch path exports as CTM_DATA_DIR for a selected owner launch -- never the raw CTM_DATA_DIR
    // env seed (unset on a normal launchd boot) and never a caller-supplied value.
    dataDir: S.CONFIG_DIR,
    seedTitle: restoreIdentity._restoreIdentityCacheGet(id, msg?._isRestore === true)?.title,
    codexResumeCwdGuardEnabled: S.CODEX_RESUME_CWD_GUARD_ENABLED,
    nativeAgentModelArgsEnabled: process.env.CTM_NATIVE_AGENT_MODEL_ARGS !== '0',
    nativeModelArgsTraceEnabled: process.env.CTM_NATIVE_MODEL_ARGS_TRACE === '1',
    codexSandboxFlagEnabled: process.env.CTM_CODEX_SANDBOX === '1',
    approvalHookSandboxFlagEnabled: process.env.CTM_APPROVAL_HOOK_SANDBOX === '1',
    wsSend: wsOutbound._wsSend,
    detachOwnerMutation: pdbOwner._detachOwnerMutation,
    recordCodexResumeCwdMismatch: resumeLifecycle._recordCodexResumeCwdMismatch,
    withCodexResumeCd: resumeLifecycle._withCodexResumeCd,
    isResumeLaunchFn: fireResume._isResumeLaunch,
    prependMemdaBinToSessionPath: getHeadless._prependMemdaBinToSessionPath,
    executionLocalityEnv: getHeadless._executionLocalityEnv,
    recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
    // The launch path sandboxes a
    // non-primary instance's PTY env. Passed by reference, never re-derived from the port.
    isPrimaryInstance: S._isPrimaryInstance, instanceRole: S._instanceRole, // The sandbox decision is the role's
  }),
  sendMemdaHistoryErrorFrame: S.memdaHistoryServe._sendMemdaHistoryErrorFrame,
  sendMemdaSessionCreated: resolveMemda._sendMemdaSessionCreated,
  sendMemdaSessionHistory: S.memdaHistoryServe._sendMemdaSessionHistory,
  subscribeOnCreate: pdbOwner.subscribeOnCreate,
  wsSend: wsOutbound._wsSend,
}));
S.sessionCreateService.configure(() => ({
  APPROVAL_TRANSITION_ECHO_RELEASE_MS: S.APPROVAL_TRANSITION_ECHO_RELEASE_MS,
  CTM_CLASSIFY_TAIL_BOUND: S.CTM_CLASSIFY_TAIL_BOUND,
  CTM_CODEX_SEMANTIC_MAX_BYTES: S.CTM_CODEX_SEMANTIC_MAX_BYTES,
  CTM_FLOW_CONTROL_ENABLED: S.CTM_FLOW_CONTROL_ENABLED,
  CTM_FLUSH_BYTE_CAP: S.CTM_FLUSH_BYTE_CAP,
  CTM_FLUSH_VERDICT_MEMO: S.CTM_FLUSH_VERDICT_MEMO,
  _typingInteractionTelemetryEnabled: S._typingInteractionTelemetryEnabled,
  INTERACTIVE_SYNC_TORN_FRAME_MS: S.INTERACTIVE_SYNC_TORN_FRAME_MS,
  OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES: S.OUTPUT_FLUSH_BULK_INPUT_MAX_BYTES,
  OUTPUT_FLUSH_MAX_BYTES: S.OUTPUT_FLUSH_MAX_BYTES,
  PLAN_CARD_CONVERGE_INTERVAL_MS,
  PLAN_CARD_CONVERGE_MAX_ATTEMPTS,
  PTY_DATA_QUEUE_MAX_CHARS: S.PTY_DATA_QUEUE_MAX_CHARS,
  PTY_OUTPUT_DRAIN_BUDGET_MS,
  PTY_OUTPUT_DRAIN_SLICE_CHARS: S.PTY_OUTPUT_DRAIN_SLICE_CHARS,
  RESUME_EVENT: S.RESUME_EVENT,
  RESUME_FASTREADY_ENABLED: S.RESUME_FASTREADY_ENABLED,
  RESUME_FIRSTFRAME_MS: S.RESUME_FIRSTFRAME_MS,
  RESUME_FRAME_UNLOCK_ENABLED: S.RESUME_FRAME_UNLOCK_ENABLED,
  RESUME_LIFECYCLE_V2_ENABLED: S.RESUME_LIFECYCLE_V2_ENABLED,
  RESUME_PHASE: S.RESUME_PHASE,
  RESUME_PROMPT_FASTPATH_ENABLED: S.RESUME_PROMPT_FASTPATH_ENABLED,
  RESUME_VIEWPORT_READINESS_ENABLED: S.RESUME_VIEWPORT_READINESS_ENABLED,
  _announceLiveDefer: cachedSnapshot._announceLiveDefer,
  _answerPtyDeviceQueries: recordLifecycle._answerPtyDeviceQueries,
  _appendScrollbackOnDbOwner: getHeadless._appendScrollbackOnDbOwner,
  _applyPrimaryPtyResize: handleClient._applyPrimaryPtyResize,
  _blockResumeAttempt: fireResume._blockResumeAttempt,
  _cacheSerializedSnapshot: cachedSnapshot._cacheSerializedSnapshot,
  _clearResumeLoading: fireResume._clearResumeLoading,
  _clearScrollbackOnDbOwner: getHeadless._clearScrollbackOnDbOwner,
  _coalesceSnapshotSynchronizedFrames: cachedSnapshot._coalesceSnapshotSynchronizedFrames,
  _codexRolloutHistoryActive: S.codexRolloutHistory._codexRolloutHistoryActive,
  _completeRestoreFromProviderFrame: completeRestore._completeRestoreFromProviderFrame,
  _completeRestoreFromRuntimeActivity: completeRestore._completeRestoreFromRuntimeActivity,
  _composeCodexRolloutResp: S.codexRolloutHistory._composeCodexRolloutResp,
  _destroySession: getHeadless._destroySession,
  _detachOwnerMutation: pdbOwner._detachOwnerMutation,
  _dispatchResumePromptBeforeRenderedFrame: completeRestore._dispatchResumePromptBeforeRenderedFrame,
  _ensureSessionOutputGapWatchdog: wsOutbound._ensureSessionOutputGapWatchdog,
  _executeGeometryRevokeGraceForSession: executeGeometry._executeGeometryRevokeGraceForSession,
  _fireResumeFirstFrameWatchdog: fireResume._fireResumeFirstFrameWatchdog,
  _flushRedrawMarkers: S._flushRedrawMarkers,
  _forceFlowResume: imageDelivery._forceFlowResume,
  _getHeadlessViewportText: getHeadless._getHeadlessViewportText,
  _hasBufferedBusyStatusPtyEvidence: completeRestore._hasBufferedBusyStatusPtyEvidence,
  _hasRawEligiblePrimary: imageDelivery._hasRawEligiblePrimary,
  _isActivePtyChunk: completeRestore._isActivePtyChunk,
  _isBusyStatusPtyChunk: completeRestore._isBusyStatusPtyChunk,
  _isPtyUserInputEchoActivitySuppressed: completeRestore._isPtyUserInputEchoActivitySuppressed,
  _isRenderedFramePtyChunk: completeRestore._isRenderedFramePtyChunk,
  _isServerWaitingForInput: completeRestore._isServerWaitingForInput,
  _isShuttingDown: S._isShuttingDown,
  _isStatusOnlyPtyChunk: completeRestore._isStatusOnlyPtyChunk,
  _logResumeOutcome: fireResume._logResumeOutcome,
  _markCodexBackgroundTerminalEvidence: completeRestore._markCodexBackgroundTerminalEvidence,
  _markCodexSpinnerEvidence: completeRestore._markCodexSpinnerEvidence,
  _markCtmUiRefreshActivitySuppression: completeRestore._markCtmUiRefreshActivitySuppression,
  _markHeartbeatDirty: heartbeatToken._markHeartbeatDirty,
  _markProviderBusyStatusEvidence: completeRestore._markProviderBusyStatusEvidence,
  _markServerSessionResumedFromPty: waitState._markServerSessionResumedFromPty,
  _markServerSessionTurnClosed: markServer._markServerSessionTurnClosed,
  _markServerSessionTurnEvidence: markServer._markServerSessionTurnEvidence,
  _recordPtyChunkStatus: S._recordPtyChunkStatus,
  _markTerminalLifecycleChanged: cachedSnapshot._markTerminalLifecycleChanged,
  _maybePromoteResumeInputReadyFromRawSurface: resumeLifecycle._maybePromoteResumeInputReadyFromRawSurface,
  _noteFirstPtyOutputForTyping: resumeLifecycle._noteFirstPtyOutputForTyping,
  _noteTerminalBell: waitState._noteTerminalBell,
  _noteTurnCompleteSnapshot: getHeadless._noteTurnCompleteSnapshot,
  _perfTracker: S._perfTracker,
  _perfWrap: S._perfWrap,
  _providerIdFromCmd: completeRestore._providerIdFromCmd,
  _providerRestoreRequiresRenderedFrame: completeRestore._providerRestoreRequiresRenderedFrame,
  _providerResumeRequiresRenderedFrame: fireResume._providerResumeRequiresRenderedFrame,
  _ptyOutputInFlight: handleClient._ptyOutputInFlight,
  _recordLifecycleWakeFirstOutput: recordLifecycle._recordLifecycleWakeFirstOutput,
  _recordLifecycleWakeTuiPainted: recordLifecycle._recordLifecycleWakeTuiPainted,
  _recordResumeRawSurfaceDecision: fireResume._recordResumeRawSurfaceDecision,
  _releaseResumeStormBudgetIfHeld: resumeLifecycle._releaseResumeStormBudgetIfHeld,
  _reportWorkerIpc: wsOutbound._reportWorkerIpc,
  _resumeAttemptTracker: S._resumeAttemptTracker,
  _resumeLifecycleActive: resumeLifecycle._resumeLifecycleActive,
  _resumeLifecycleCoordinator: S._resumeLifecycleCoordinator,
  _resumeRestartArgs: fireResume._resumeRestartArgs,
  _retireStartupTaskBeforeExitAck: getHeadless._retireStartupTaskBeforeExitAck,
  _retireStartupTaskOnDbOwner: getHeadless._retireStartupTaskOnDbOwner,
  _runReadPoolOp: runCtm._runReadPoolOp,
  _samplePtyDetectionData: completeRestore._samplePtyDetectionData,
  _scheduleCodexProviderOverlayClassify: terminalTail._scheduleCodexProviderOverlayClassify,
  _scheduleFingerprintRefreshAfterOutputQuiet: completeRestore._scheduleFingerprintRefreshAfterOutputQuiet,
  _scheduleSecondaryPush: executeGeometry._scheduleSecondaryPush,
  _scheduleStateSyncRestoreHoldRelease: stateSync._scheduleStateSyncRestoreHoldRelease,
  _scheduleTurnSettleCleanSnapshotAfterOutputQuiet: completeRestore._scheduleTurnSettleCleanSnapshotAfterOutputQuiet,
  _selectionCardFpForSession: markServer._selectionCardFpForSession,
  _sessionHasOpenTurn: markServer._sessionHasOpenTurn,
  _recordWaitCleared: S._recordWaitCleared,
  _sessionHostOwnsLiveHeadless: getHeadless._sessionHostOwnsLiveHeadless,
  _sessionStream: S._sessionStream,
  _shouldAutoRestartExitedSession: fireResume._shouldAutoRestartExitedSession,
  _snapshotOutputMarker: cachedSnapshot._snapshotOutputMarker,
  _storeExitedTerminalSnapshot: cachedSnapshot._storeExitedTerminalSnapshot,
  _stripPtyOutputReplies: recordLifecycle._stripPtyOutputReplies,
  _suppressCtmUiRefreshActivity: completeRestore._suppressCtmUiRefreshActivity,
  _useSessionHostProcessForPty: getHeadless._useSessionHostProcessForPty,
  _syncHeadlessEmitClamp: handleClient._syncHeadlessEmitClamp,
  _wsSend: wsOutbound._wsSend,
  agentSessionKernel: S.agentSessionKernel,
  broadcastSessionList: heartbeatToken.broadcastSessionList,
  broadcastToSession: terminalTail.broadcastToSession,
  bulkOutputFastPathDecision: S.bulkOutputFastPathDecision,
  canResumeAgent: S.canResumeAgent,
  checkAutoApproval: S.checkAutoApproval,
  checkIdleNotify: S.idleNotify.checkIdleNotify,
  classifyResumeNoise: S.classifyResumeNoise,
  cleanAutoApprovalBuffer: S.cleanAutoApprovalBuffer,
  cleanIdleNotify: waitState.cleanIdleNotify,
  clearImmediate,
  coalesceSyncFrames: S.coalesceSyncFrames,
  codexLaunchHealth: S.codexLaunchHealth,
  computeFlushRedrawVerdict: S.computeFlushRedrawVerdict,
  createBoundedFlushScheduler: S.createBoundedFlushScheduler,
  createBoundedOutputHold: S.createBoundedOutputHold,
  createCompletedSyncFrameCoalescer: S.createCompletedSyncFrameCoalescer,
  createFlushCoalesceMemo: S.createFlushCoalesceMemo,
  createInteractionConvergenceBudget: S.createInteractionConvergenceBudget,
  createPtyDrainQueue: S.createPtyDrainQueue,
  createTerminalClassifierCarry: S.createTerminalClassifierCarry,
  dbModule: S.dbModule,
  detectAgentType: S.detectAgentType,
  dispatchMobileNotification: dispatchMobile.dispatchMobileNotification,
  getAgentCapabilities: S.getAgentCapabilities,
  handleCreatePrepared: apiResume.handleCreatePrepared,
  headlessFeedFlushDelay: S.headlessFeedFlushDelay,
  headlessFeedShouldDeliver: S.headlessFeedShouldDeliver,
  headlessWorker: S.headlessWorker,
  isEarlyExit: S.isEarlyExit,
  isSessionResumeBlocked: fireResume.isSessionResumeBlocked,
  isSubscribed: pdbOwner.isSubscribed,
  markResumeFailureExit: S.markResumeFailureExit,
  markSessionResumeBlocked: fireResume.markSessionResumeBlocked,
  mirrorSessionTitle: S.mirrorSessionTitle,
  mobileNotifications: S.mobileNotifications,
  normalizeSnapshotScrollbackRows: S.normalizeSnapshotScrollbackRows,
  planCappedOutputAppend: S.planCappedOutputAppend,
  ptyRuntimeActivityDecision: S.ptyRuntimeActivityDecision,
  queueEngine: S.queueEngine,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
  requestTargetedConversationImport: notifyConversation.requestTargetedConversationImport,
  resolveLaunchFallback: S.resolveLaunchFallback,
  restoreRuntime: S.restoreRuntime,
  resumeExitContext: S.resumeExitContext,
  resumeFailureDetail: S.resumeFailureDetail,
  runTerminalOutputStages: S.runTerminalOutputStages,
  scanTuiInputModes: S.scanTuiInputModes,
  sessionDiagnostics: S.sessionDiagnostics,
  sessionEvents: S.sessionEvents,
  sessionExitPersistenceDecision: S.sessionExitPersistenceDecision,
  sessionInputAuthority: S.sessionInputAuthority,
  sessionRegistry: S.sessions,
  shouldReleaseCompletedInteractiveSyncFrame: S.shouldReleaseCompletedInteractiveSyncFrame,
  splitMirrorAndBrowserChunks: S.splitMirrorAndBrowserChunks,
  statusHooks: S.statusHooks,
  stripAnsi: terminalTail.stripAnsi,
  terminalOutputBatchSize: S.terminalOutputBatchSize,
  terminalOutputFlushDelay: S.terminalOutputFlushDelay,
  tuiModesChanged: S.tuiModesChanged,
  LAUNCH_PLAN_CACHE_ENABLED: S.LAUNCH_PLAN_CACHE_ENABLED,
  // finalizeProviderSession
  // needs the commit-time ownership republish, and the ownership read path it reuses lives in parts/48.
  refreshCommittedSessionOwnership: apiInstance._refreshCommittedSessionOwnershipProjection,
  _queueCodexSessionLink: runCtm._queueCodexSessionLink,
  _materializeRestoredSessionIndex: loadMessages._materializeRestoredSessionIndex,
  _persistSessionRenameOnDbOwner: getHeadless._persistSessionRenameOnDbOwner,
  _sessionPayload: sessionPayload._sessionPayload,
  extractResumeTarget: S.extractResumeTarget,
  path,
  serverConfig: S.serverConfig,
  setupQueueForSession: terminalTail.setupQueueForSession,
  _noteWheelRttOutput: (id) => S._wheelRttSampler.onOutput(id),
}));
S.sessionCreateTranscript.configure(() => ({
  addStartupTaskWithRetry: pdbOwner.addStartupTaskWithRetry,
  attentionMarkerMs: completeRestore._attentionMarkerMs,
  broadcastSessionList: heartbeatToken.broadcastSessionList,
  dbModule: S.dbModule,
  detachOwnerMutation: pdbOwner._detachOwnerMutation,
  handleMemdaMessage: readStored.handleMemdaMessage,
  hostname: S.HOSTNAME,
  logError: (...args) => console.error(...args),
  now: Date.now,
  recordMemdaTranscriptAppend: waitState._recordMemdaTranscriptAppend,
  resolveMemdaDefaultModelSelectionFromOwner: getMemda.resolveMemdaDefaultModelSelectionFromOwner,
  sendMemdaHistoryErrorFrame: S.memdaHistoryServe._sendMemdaHistoryErrorFrame,
  sendMemdaSessionCreated: resolveMemda._sendMemdaSessionCreated,
  sendMemdaSessionHistory: S.memdaHistoryServe._sendMemdaSessionHistory,
  setSession: (id, session) => S.sessions.set(id, session),
  setSessionAttentionFields: completeRestore._setSessionAttentionFields,
  setupQueueForSession: terminalTail.setupQueueForSession,
  smartRoutingManager: S.smartRoutingManager,
  telemetry: S.telemetry,
  memdaActivityRecency: S.memdaActivityRecency,
  memdaActivityRecencyEnabled: S.MEMDA_ACTIVITY_RECENCY_ENABLED,
  memdaTranscript: S.memdaTranscript,
  memdaTranscriptPathForSession: resolveMemda._memdaTranscriptPathForSession,
  wsSend: wsOutbound._wsSend,
}));

// The dsh create path: ONE ACP child per CTM session over pipes, never a PTY. Singleton; its registry is the child map. onUpdate: every ACP session/update lands in the owning session's CTM transcript (no reader here — the writer owns the file).
S._dshContextTruth = S.createDshContextTruth({ recordRuntimeTokenUsage: S.runtimeContextTruth.recordRuntimeTokenUsage, db: S.dbModule, recordDiagnostic: wsOutbound.recordSessionDiagnostic }); S.dshRuntime = S.createDshSessionRuntime({ // ACP `usage_update` -> runtime context truth for the dsh context chip
  resolveCliCommand: (cmd) => handleMemda.resolveAgentCliCommand(cmd),
  realpath: (p) => fs.promises.realpath(p),
  execPath: process.execPath,
  log: (entry) => console.log(`[dsh-runtime] ${entry.level}: ${entry.msg}`),
  onExit: (id, info) => apiResume._onDshChildExit(id, info), isTurnInFlight: (id) => S.dshPromptLane.isTurnInFlight(id),
  onUpdate: (id, update) => { const s = S.sessions.get(id); if (s && s._dshTranscript) s._dshTranscript.onUpdate(update); if (s) S._dshContextTruth.onUsageUpdate(s, update); S.dshPromptLane.onUpdate(id, update); },
  onRequestPermission: (id, params) => S.dshPromptLane.onRequestPermission(id, params),
});
// The ONE prompt/cancel/approval lane for conv-only ACP sessions. Every dep is an existing server helper — statuses ride the same receipt/broadcast channel the terminal path uses, and the chip is fed through the server's own turn-open/wait/turn-close stamps.
S.dshPromptLane = S.createDshPromptLane({ getSession: (id) => S.sessions.get(id), getRuntime: (id) => S.dshRuntime.get(id), observeCompletedTurn: (session, configOptions) => S.observeDshCompletedTurn(session, configOptions), storeStatus: (sessionId, messageId, status, details) => remoteTerminal._storeRemoteSubmissionStatus(sessionId, messageId, status, details), recordRuntimeApprovalRequested: (input) => S.runtimeApprovals.recordRuntimeApprovalRequested(S.dbModule, input), resolveRuntimeApproval: (approvalId, input) => S.runtimeApprovals.recordRuntimeApprovalResolved(S.dbModule, approvalId, input), markTurnOpen: (s) => markServer._markServerSessionTurnOpen(s, Date.now(), 'dsh-turn', { kind: S.STATUS_EVIDENCE.AGENT_TURN_START, meta: { source: 'dsh' } }), markWaiting: (s, blocking) => S._recordStatusEvidence(s, S.STATUS_EVIDENCE.AGENT_WAITING, Date.now(), 'dsh-permission', { kind: 'approval', blocking }), markTurnClosed: (s) => markServer._markServerSessionTurnClosed(s, Date.now(), 'dsh-turn-end', { kind: S.STATUS_EVIDENCE.AGENT_TURN_END, meta: { source: 'dsh' } }), requestWake: (s) => { void startDeferred._startDeferredRestoreSession(s, { source: 'dsh-input', clientKind: 'api' }); } });

S.sessionCreateStructured.configure(() => ({
  broadcastSessionList: heartbeatToken.broadcastSessionList,
  // The launch env the native create path ALREADY built for this request: resolve-launch-params.js
  // returns the sanitised `env` on the resolved launch params (state.launchParams), so reuse it rather
  // than re-deriving one; a caller with none (a unit test) gets a shallow copy of process.env.
  buildLaunchEnv: (state) => {
    const launchEnv = state && state.launchParams && state.launchParams.env;
    return { ...(launchEnv && typeof launchEnv === 'object' ? launchEnv : process.env) };
  },
  addStartupTaskWithRetry: pdbOwner.addStartupTaskWithRetry, dbModule: S.dbModule, getDataDir: () => require('../../lib/data-dir').getDataDir(), linkSession: (id, agentId, p) => { if (S._sessionStream) S._sessionStream.linkSession(id, agentId, p); },
  detachOwnerMutation: pdbOwner._detachOwnerMutation, modelStateRuntime: S._codingSessionModelRuntime, codingSessionGenerationRuntime: S._codingSessionGenerationRuntime,
  detectAgentType: S.detectAgentType,
  dshRuntime: S.dshRuntime, dshRouteDeps: { listRoutes: () => S.oauthProxySupervisor.listWorkerRoutes(), proxyPort: () => S.oauthProxySupervisor.DEFAULT_PORT, supervisor: S.oauthProxySupervisor, readiness: () => require('../../lib/session-create/proxy-route-readiness').getLeadRouteReadiness(), getDataDir: () => require('../../lib/data-dir').getDataDir() },
  hostname: S.HOSTNAME,
  logError: (...args) => console.error(...args),
  normalizeAgentType: S.normalizeAgentType,
  now: Date.now,
  sendCreated: apiResume._sendDshSessionCreated,
  setSession: (id, session) => S.sessions.set(id, session),
  setSessionAttentionFields: completeRestore._setSessionAttentionFields,
  setupQueueForSession: terminalTail.setupQueueForSession,
  telemetry: S.telemetry,
  wsSend: wsOutbound._wsSend,
}));

S.sessionCreateProvider.configure(() => ({
  CODEX_RESUME_CWD_GUARD_ENABLED: S.CODEX_RESUME_CWD_GUARD_ENABLED,
  CTM_CODEX_APPROVAL_PROXY_CANARY: S.CTM_CODEX_APPROVAL_PROXY_CANARY,
  CTM_CODEX_APPROVAL_PROXY_SHADOW: S.CTM_CODEX_APPROVAL_PROXY_SHADOW,
  RESUME_FIRSTBYTE_MS: S.RESUME_FIRSTBYTE_MS,
  RESUME_LIFECYCLE_V2_ENABLED: S.RESUME_LIFECYCLE_V2_ENABLED,
  SCROLLBACK_TAIL_CACHE_BYTES,
  _applyRestoreScrollbackCacheFields: restoreIdentity._applyRestoreScrollbackCacheFields,
  _armResumeHardCeiling: resumeLifecycle._armResumeHardCeiling,
  _attentionMarkerMs: completeRestore._attentionMarkerMs,
  _detachOwnerMutation: pdbOwner._detachOwnerMutation,
  _enqueueRestoredScrollbackHydration: restoreIdentity._enqueueRestoredScrollbackHydration,
  _fireResumeFirstByteWatchdog: fireResume._fireResumeFirstByteWatchdog,
  _fireResumeLoadingSafetyTimeout: fireResume._fireResumeLoadingSafetyTimeout,
  _isAgentWorktreePath: papiCapabilities._isAgentWorktreePath,
  _markRestoreInterruptionWaiting: completeRestore._markRestoreInterruptionWaiting,
  _markRestoredHeadlessSeedApplied: restoreIdentity._markRestoredHeadlessSeedApplied,
  _perfTracker: S._perfTracker,
  _prepareRestoredScrollbackSeed: S._prepareRestoredScrollbackSeed,
  _prepareScrollbackForSession: cachedSnapshot._prepareScrollbackForSession,
  _providerIdFromCmd: completeRestore._providerIdFromCmd,
  _reportWorkerIpc: wsOutbound._reportWorkerIpc,
  _resumeAttemptTracker: S._resumeAttemptTracker,
  _resumeLifecycleCoordinator: S._resumeLifecycleCoordinator,
  _resumeLoadingAgentEnabled: resumeLifecycle._resumeLoadingAgentEnabled,
  _resumeLoadingMaxMs: resumeLifecycle._resumeLoadingMaxMs,
  _resumeLoadingServerCore: fireResume._resumeLoadingServerCore,
  _retireResumeGenerationLocalState: waitState._retireResumeGenerationLocalState,
  _sessionHostOwnsLiveHeadless: getHeadless._sessionHostOwnsLiveHeadless,
  _sessionMcpProfileSetting: wsOutbound._sessionMcpProfileSetting,
  // A create runs inside the WS request zone, where a raw main-DB get throws
  // CTM_MAIN_DB_REQUEST_FORBIDDEN; the owner default is read from the committed control snapshot, the
  // same reader GET/PUT /api/models/lead-default use (lib/server-api-model-bridge-wiring.js).
  getLeadDefaultSetting: (key, fallback) => S._controlSnapshot.getSetting(key, fallback),
  _sessionStream: S._sessionStream,
  _setSessionAttentionFields: completeRestore._setSessionAttentionFields,
  _spawnSessionPty: getHeadless._spawnSessionPty,
  _providerRunningHoldMsForSession: markServer._providerRunningHoldMsForSession,
  _stateSyncCreateSubscriptionOptions: wsOutbound._stateSyncCreateSubscriptionOptions,
  _resyncViewingForSession: stateSync._resyncViewingForSession,
  _stripAgentWorktreePath: papiCapabilities._stripAgentWorktreePath,
  _subscribeStateSyncClient: wsOutbound._subscribeStateSyncClient,
  _useSessionHostProcessForPty: getHeadless._useSessionHostProcessForPty,
  _viewerArbitration: S._viewerArbitration,
  _wsSend: wsOutbound._wsSend,
  approvalAgent: S.approvalAgent,
  beginCodexApprovalProxyPreparation: S.beginCodexApprovalProxyPreparation,
  bindCodexApprovalProxyToPty: S.bindCodexApprovalProxyToPty,
  broadcastSessionList: heartbeatToken.broadcastSessionList,
  claudeProjectDirForCwd: recentSession.claudeProjectDirForCwd,
  codexConfigGuard: S.codexConfigGuard,
  codexPaths: S.codexPaths,
  createPtyStartupReservation: S.createPtyStartupReservation,
  createSessionWithStartupTaskWithRetry: pdbOwner.createSessionWithStartupTaskWithRetry,
  crypto,
  dbModule: S.dbModule,
  detectAgentType: S.detectAgentType,
  encodeClaudeProjectEntry: recentSession.encodeClaudeProjectEntry,
  encodeProjectEntry: recentSession.encodeProjectEntry,
  execFileCb: S.execFileCb,
  getDataDir: require('../../lib/data-dir').getDataDir,
  getSession: S.getSession,
  handleCreate: apiResume.handleCreate,
  // The restore-time backfill's insert-if-absent write, through the DB-owner
  // worker exactly like `persistLaunchModelPin` above (server.js:5773). It is the weakest pin
  // writer: `insertSessionLeadModelIfAbsent` never replaces a row that exists.
  // The fresh-create launch writes
  // through the SAME writer with source 'ctm-default' at its reserved generation; the backfill passes neither
  // and keeps its weakest-writer defaults.
  insertLeadModelPinIfAbsent: async ({ ctmSessionId, model, evidenceId = null, source = 'native-command', processGeneration = 0 }) => {
    const r = await runCtm._runCtmDbWorkerOp('runDbMutation', { action: 'insertSessionLeadModelIfAbsent',
      args: [ctmSessionId, 'claude', model, { source, evidenceId, processGeneration }] });
    // The store returns SQLite's `changes` (1 = inserted, 0 = a row already existed).
    return Number(r?.result ?? r) || 0;
  },
  headlessWorker: S.headlessWorker,
  normalizeAgentType: S.normalizeAgentType,
  parseSessionStartMs: S.parseSessionStartMs,
  path,
  recordSessionDiagnostic: wsOutbound.recordSessionDiagnostic,
  // The deterministic refusal hook the launch-time native-provider gate uses.
  markSessionResumeBlocked: fireResume.markSessionResumeBlocked,
  resolveResumeGeneration: S.resolveResumeGeneration,
  // The Memda delegate
  // pick reader for a lead launch. Injected here (not required in provider-process) so the launch
  // path stays testable with the dep absent.
  resolveSubagentPick: (input) => require('../../lib/session-create/subagent-pick').resolveSubagentPick(input, { mirror: S.dbModule.delegatePrefMirror }),
  // The Memda MCP entry an OpenCode LEAD's inline runtime config carries
  // (OPENCODE_CONFIG_CONTENT only -- CTM never writes OpenCode's user config). Absent dep => no
  // inline entry, which is exactly today's behaviour.
  opencodeMemdaMcp: () => require('../../lib/memda-mcp-auto-config').opencodeMemdaMcpEntry(process.env),
  // The lead-worker proxy registration for a native Claude lead with a routed pick.
  prepareLeadWorkerProxy: require('../../lib/session-create/lead-route-launch').prepareLeadWorkerProxy,
  // The coordinator's PURE current-generation accessor. Absent under a harness.
  isLaunchGenerationCurrent: (sessionId, generation) => S._launchPlanCoordinator.isCurrentGeneration(sessionId, generation),
  restoreRuntime: S.restoreRuntime, seedClaudeModel: S.seedClaudeModel, delegatePrefMirror: S.dbModule.delegatePrefMirror,
  serverConfig: S.serverConfig,
  sessionEvents: S.sessionEvents,
  sessionHostManager: S.sessionHostManager,
  sessionInputAuthority: S.sessionInputAuthority,
  sessionRegistry: S.sessions,
  statusHooks: S.statusHooks,
  telemetry: S.telemetry,
}));

// On a headless-serialize TIMEOUT (reflow/attach), the live serialize couldn't finish in
// time — mass-restore contention on the single shared worker, or an oversized Codex
// buffer. The old behavior sent `data: null`, which leaves the client stuck on its
// stale/half-painted frame (a "spacing / frozen frame after restart" symptom) and,
// on attach, fires a retry that RE-contends the worker. Instead, serve the last good
// cached snapshot when we have one at compatible dims: a clean, slightly-behind frame
// beats a corrupt one. restoreSource:'reflow' makes the client apply it as a forced full
// repaint (RIS reset, exempt from the seq-behind guard); the heartbeat-fingerprint
// divergence check + the client settle re-check then pull a FRESH frame once the worker
// frees up, so this self-heals. Returns true when a fallback frame was sent.
// Bridge ladder gate (default ON, opt out with CTM_SERIALIZE_TIMEOUT_BRIDGE=0). When off,
// only the dims-correct step-1 frame is served (today's behavior) and the rest falls to
// data:null.
S.CTM_SERIALIZE_TIMEOUT_BRIDGE = process.env.CTM_SERIALIZE_TIMEOUT_BRIDGE !== '0';

// Interactive (attach/reflow) serialize timeout. Shorter than the 8s soft timeout on the
// `case 'snapshot'` (late-arrival/prewarm) path so a saturated worker is detected fast and
// the bridge frame is served sooner — instead of the old 8s + 8s-retry stall. The serialize
// still caches if it lands late. Override with CTM_INTERACTIVE_SERIALIZE_TIMEOUT_MS.
S.CTM_INTERACTIVE_SERIALIZE_TIMEOUT_MS = Math.max(
  1000,
  Number(process.env.CTM_INTERACTIVE_SERIALIZE_TIMEOUT_MS) || 3000,
);

// Keep background hidden-snapshot PREWARM serializes from racing an INTERACTIVE
// attach/reflow serialize on the single shared worker (a 10k-row prewarm serialize ahead of
// it in the worker mailbox is head-of-line blocking). The server defers a prewarm serialize
// while any interactive serialize is in flight; the client prewarm loop retries it next pass,
// so prewarm is never starved — and any entry whose response was dropped auto-evicts after
// 2x the interactive timeout so a leak can't pin prewarm off. Opt out: CTM_PREWARM_INTERACTIVE_GATE=0.
S.CTM_PREWARM_INTERACTIVE_GATE = process.env.CTM_PREWARM_INTERACTIVE_GATE !== '0';
S._interactiveSerializeInFlight = new Map();

// Keep sampler startup above the exited-snapshot section extracted by its subprocess tests.
S._serverMemorySampler = S.startServerMemorySamplerRuntime({
  record: (event, sample) => wsOutbound.recordSessionDiagnostic('__host__', event, sample),
  // Per-worker heap/external/arrayBuffers +
  // live zstd contexts for the server-memory row -- read-pool workers plus both db-owner clients.
  workersSource: () => {
    const out = [];
    const rp = S._ctmReadPool?.getStatus?.();
    for (const w of (rp?.workers || [])) out.push({ owner: `read-pool:${w.id ?? out.length}`, memory: w.memory || {} });
    for (const [owner, client] of [['db-owner:base', S._ctmDbWorker], ['db-owner:maintenance', S._ctmDbMaintenanceWorker]]) {
      const st = client?.getStatus?.();
      if (st?.memory) out.push({ owner, memory: st.memory });
    }
    return out;
  },
  // What was in flight when this row was taken -- the read-pool workers
  // currently occupied, both db-owner clients' oldest pending ops, and the main loop's recent spans --
  // plus the CATEGORIZED footprint regions of the main pid, so a large "Malloc Large" step is
  // attributed instead of merely recorded. Measurement only: no gates, no behaviour change.
  inFlightSource: () => {
    const rp = S._ctmReadPool?.getStatus?.();
    const readPool = [];
    for (const [i, w] of (rp?.workers || []).entries()) {
      if (!w?.currentOp) continue;
      readPool.push({ w: w.id ?? i, op: w.currentOp, ageMs: w.currentOpAgeMs, n: w.occupiedCount });
    }
    return {
      readPool,
      dbOwner: {
        base: S._ctmDbWorker?.getStatus?.()?.pendingOps ?? [],
        maintenance: S._ctmDbMaintenanceWorker?.getStatus?.()?.pendingOps ?? [],
      },
      // getRecentSpans() -> { recent: [{name, dur, start, end}], top: [{name, ms}] }; only the
      // main-loop spans worth naming (>= 50 ms), newest first, capped at 8.
      mainSpans: (S._perfTracker?.getRecentSpans?.()?.recent || [])
        .map((span) => ({ name: span.name, ms: Math.round(span.dur) }))
        .filter((span) => span.ms >= 50)
        .slice(0, 8),
    };
  },
  regionSampler: S._sessionResourceSampler,
  sessionHostManager: S.sessionHostManager,
  desktopIndex: S._desktopIndex,
  footprintSampler: S._sessionResourceSampler,
  cacheSources: { messageResponses: () => S._msgResponseCache, terminalSnapshots: () => S._terminalSnapshotBudget,
    exitedTerminalSnapshots: () => S._exitedSnapshotBudget, historyWindow: () => S._historyWindowBudget },
  poolSources: { sessionDiagnosticsSessions: () => S.sessionDiagnostics.size(),
    terminalTailSessions: () => S._terminalTailState.size },
  errorSink: S.errorSink,
});
// The [perf-lag]/event-loop memory snapshot carries the per-worker and
// live-zstd numbers the sampler's last row already computed.
S._perfTracker.setMemoryExtrasProvider(() => S._serverMemorySampler.lastExtras());
S.EXITED_TERMINAL_SNAPSHOT_TTL_MS = 10 * 60 * 1000;
// This map was TTL-bounded but had NO byte cap, so a handful of giant exited sessions
// could hold their full payloads for the whole 10-minute window. TTL bounds how LONG an
// entry lives; this bounds how MUCH lives at once. Oldest-first eviction, alongside (not
// instead of) the TTL.
S.EXITED_TERMINAL_SNAPSHOT_MAX_BYTES = Math.max(
  256 * 1024,
  Number(process.env.CTM_EXITED_SNAPSHOT_MAX_BYTES) || 8 * 1024 * 1024,
);
S.exitedTerminalSnapshots = new Map();