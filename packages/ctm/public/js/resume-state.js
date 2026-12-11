'use strict';

/*
 * resume-state.js — the single source of truth for "what should the user see
 * while a session is resuming?"
 *
 * Lifecycle contract: replace the scattered web of
 * 4 client flags (+ s.meta mirrors), a server flag, a client timestamp, and a
 * cluster of Codex-only heuristics spread across ~10 functions and two overlays
 * with ONE pure reducer. Every consumer — the loading overlay, the skeleton
 * preview, the sidebar tag, the input-enable gate — reads from this.
 *
 * Two design rules encode the operator's guidance:
 *   - "Content-wait, not spinner-wait." → when the prior conversation is already
 *     composed (it usually is), surface it as a dimmed read-only skeleton instead
 *     of a spinner over a blank buffer.
 *   - "Eliminate the race, don't guard it." → the reducer is the SOLE owner of
 *     dismissal. A blank snapshot simply fails to advance to `live`, so it can
 *     never wipe the skeleton. The blank-page race becomes structurally
 *     impossible rather than defended in three fragile places.
 *
 * Isomorphic: same dual node/browser export as session-phase.js, so the server
 * and the client derive resume state from identical code, and node can unit-test it.
 */

(function initResumeState(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ResumeState = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildResumeState() {
  // ---- states ------------------------------------------------------------
  const STATES = {
    IDLE: 'idle',                 // no resume underway
    SPAWNING: 'spawning',         // PTY requested, no history yet (≤100ms window)
    PREVIEW: 'preview',           // prior conversation available → skeleton/L0 cache frame
    STREAMING: 'streaming',       // first rendered frame observed — content is live
                                   // (server resume.phase='streaming', or the client-local fallback:
                                   // the client itself painted a live PTY byte before the server told
                                   // us). Cold resumes with the INPUT_READY protocol remain input-locked.
    AWAITING_USER: 'awaiting_user', // provider prompt is actionable during resume
    LIVE: 'live',                 // first settled meaningful paint → done
    SLOW: 'slow',                 // genuine large silent-load, no bytes yet (server still loading)
    STALLED: 'stalled',           // Watchdog downgrade for a byte-producing session that has
                                   // gone quiet (server resume.phase='slow' + detail.stalled) — the
                                   // session is NOT killed, so whatever it last drew stays on screen
    DEGRADED: 'degraded',         // input is admitted after the hard ceiling without killing the PTY
    ERROR: 'error',               // preflight/spawn failed (true no-byte failure, or blocked/exited)
  };

  // ---- timing ------------------------------------------------------------
  // Only enter the `slow` state once a server-side load has genuinely run long,
  // so fast resumes never flash the "this can take a few minutes" copy. This is
  // the lone resume timing constant the UI needs; the old 600ms/700ms×8/250–2500ms
  // chain is an implementation detail the skeleton now hides.
  const SLOW_ELAPSED_MS = 3000;

  // Chip copy is only detailed (size + elapsed) once a transcript is "large" — small/unknown
  // sessions just get a plain "Loading…" so the chip doesn't imply a problem that isn't there.
  const CHIP_DETAIL_BYTES_THRESHOLD = 50 * 1024 * 1024;
  const LARGE_TRANSCRIPT_COPY_HINT_BYTES = 64 * 1024 * 1024;
  const CHIP_REVEAL_MS = 1000;
  const CHIP_DETAIL_MS = 10000;

  // ---- copy (one home for every resume string) ---------------------------
  const STRINGS = {
    spawning: 'Resuming…',
    resuming: 'Resuming',
    error: "Couldn't resume this session",
    footerReconnecting: 'reconnecting live session…',
    skeletonHeader: 'Resuming where you left off',
    awaitingUser: 'Choose how to continue',
    // Corner-chip copy — ≤3 words + optional size/elapsed.
    chipResuming: 'Resuming…',
    chipLoading: 'Loading',
    chipAlmostReady: 'Almost ready',
    chipNeedsAnswer: 'Needs your answer',
    chipStalled: 'Slow resume',
    chipFailed: 'Resume failed',
    chipDegraded: 'Ready — restoring history',
  };

  // ---- helpers -----------------------------------------------------------
  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    const rounded = v >= 100 || i === 0 ? Math.round(v) : Math.round(v * 10) / 10;
    return `${rounded} ${units[i]}`;
  }

  function formatElapsed(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  // Short elapsed form for the chip ("12s"), distinct from the overlay's "0:12".
  function formatElapsedSeconds(ms) {
    return `${Math.max(0, Math.floor((Number(ms) || 0) / 1000))}s`;
  }

  function etaCopy(detail, elapsedMs) {
    const etaMs = Math.max(0, Number(detail && detail.etaMs) || 0);
    const p90Ms = Math.max(etaMs, Number(detail && detail.etaP90Ms) || etaMs);
    const source = String(detail && detail.etaSource || '');
    if (!etaMs || !source) return '';
    const elapsed = Math.max(0, Number(elapsedMs) || 0);
    if (p90Ms > 0 && elapsed > p90Ms) {
      return `taking longer than usual · ${formatElapsedSeconds(elapsed)}`;
    }
    const floorSeconds = (ms) => Math.max(5, Math.floor(ms / 5000) * 5);
    const ceilSeconds = (ms) => Math.max(5, Math.ceil(ms / 5000) * 5);
    if (source === 'history') {
      return `usually ~${floorSeconds(etaMs)}–${ceilSeconds(p90Ms)}s`;
    }
    return `up to ~${ceilSeconds(p90Ms || etaMs)}s`;
  }

  function explicitInputReady(signals, resume) {
    if (signals && signals.inputReady === true) return true;
    if (resume && resume.inputReady === true) return true;
    return resume?.detail?.inputReady === true;
  }

  function chipIconFor(state) {
    switch (state) {
      case STATES.SPAWNING:
      case STATES.PREVIEW:
      case STATES.SLOW: return '⟳';
      case STATES.STREAMING: return '◌';
      case STATES.AWAITING_USER:
      case STATES.STALLED:
      case STATES.DEGRADED: return '⚠';
      case STATES.ERROR: return '✕';
      default: return '';
    }
  }

  function chipTextFor(state, signals) {
    const elapsedMs = Number(signals && signals.elapsedMs) || 0;
    const resume = signals && signals.resume || null;
    const bytes = Number(signals && signals.fileSize) || 0;
    const waitingForComposer = signals?.honestProgress !== false
      && !explicitInputReady(signals, resume)
      && state !== STATES.AWAITING_USER;
    if (waitingForComposer) {
      if (resume?.detail?.interstitialLikely === true) {
        const elapsed = formatElapsedSeconds(elapsedMs);
        return `Checking how to resume · ${elapsed} elapsed`;
      }
      return 'Resuming - input paused';
    }
    const detectorMiss = String(resume?.detail?.detectorMissReason || '');
    if (elapsedMs >= CHIP_DETAIL_MS) {
      const phase = String(resume?.phase || '') === 'loading' ? 'loading'
        : state === STATES.SPAWNING ? 'connecting'
        : state === STATES.PREVIEW ? 'restoring'
          : state === STATES.STREAMING ? 'streaming'
            : state === STATES.AWAITING_USER ? 'waiting for prompt'
              : state === STATES.STALLED ? 'stalled'
                : state === STATES.SLOW ? 'loading'
                  : 'resuming';
      const waitingFor = state === STATES.SPAWNING
        ? 'waiting for process output'
        : state === STATES.AWAITING_USER
          ? 'waiting for your choice'
          : state === STATES.STREAMING
            ? 'input ready · finalizing'
            : state === STATES.STALLED
              ? 'waiting for provider output'
              : resume?.detail?.interstitialLikely === true
                ? 'checking how to resume…'
                : 'still loading';
      const miss = detectorMiss ? ` · ${detectorMiss}` : '';
      return `${phase} · ${formatElapsedSeconds(elapsedMs)} · ${waitingFor}${miss}`;
    }
    switch (state) {
      case STATES.SPAWNING:
        return 'Connecting…';
      case STATES.PREVIEW:
        return 'Restoring…';
      case STATES.SLOW: {
        if (bytes > CHIP_DETAIL_BYTES_THRESHOLD) {
          const size = formatBytes(bytes);
          const elapsed = formatElapsedSeconds(signals && signals.elapsedMs);
          return `${STRINGS.chipLoading} — ${size} · ${elapsed}`;
        }
        return `${STRINGS.chipLoading}…`;
      }
      case STATES.STREAMING: return STRINGS.chipAlmostReady;
      case STATES.AWAITING_USER: {
        const prompt = signals?.resume?.prompt || {};
        const kind = String(prompt.kind || (Array.isArray(prompt.options) && prompt.options.length ? 'choice' : 'prompt'))
          .replaceAll('_', ' ');
        return `${STRINGS.chipNeedsAnswer} · ${kind}`;
      }
      case STATES.STALLED: return STRINGS.chipStalled;
      case STATES.DEGRADED: return STRINGS.chipDegraded;
      case STATES.ERROR: return STRINGS.chipFailed;
      default: return '';
    }
  }

  function slowProgressText(signals) {
    const elapsed = signals.elapsedMs ? ` (elapsed ${formatElapsed(signals.elapsedMs)})` : '';
    return `Waiting for the agent to become interactive.${elapsed}`;
  }

  // Build the dimmed skeleton lines from the prior user prompts (s.promptPreviews — already
  // maintained client-side, so the preview is decoupled from the live xterm buffer: no seeding,
  // no scatter/ghost/blank-on-seed risk). Newest-last, capped, whitespace-collapsed, truncated.
  const PREVIEW_MARKER = '› ';
  function previewLines(prompts, opts) {
    if (!Array.isArray(prompts) || !prompts.length) return [];
    const max = Math.max(1, (opts && opts.max) || 6);
    const width = Math.max(8, (opts && opts.width) || 64);
    return prompts
      .filter((p) => p != null && String(p).trim())
      .slice(-max)
      .map((p) => {
        const text = String(p).replace(/\s+/g, ' ').trim();
        const clipped = text.length > width ? text.slice(0, width - 1).trimEnd() + '…' : text;
        return PREVIEW_MARKER + clipped;
      });
  }

  function headerFor(state, title) {
    const named = title ? `${STRINGS.resuming}: ${title}` : STRINGS.resuming;
    switch (state) {
      case STATES.SPAWNING: return title ? named : STRINGS.spawning;
      case STATES.PREVIEW:
      case STATES.LIVE_PENDING:
      case STATES.SLOW: return named;
      case STATES.AWAITING_USER: return STRINGS.awaitingUser;
      case STATES.ERROR: return STRINGS.error;
      default: return ''; // idle / live → no resume header
    }
  }

  function acceptResumeProjection(current, incoming) {
    if (!incoming || Number(incoming.schemaVersion) !== 2) return current || null;
    const incomingGeneration = Number(incoming.generation || 0);
    if (!Number.isInteger(incomingGeneration) || incomingGeneration <= 0) return current || null;
    // A restarted server's generations restart from 1, so a long-lived client must not judge
    // them by bare (generation, revision) order — a higher bootEpoch (server start ms) always wins
    // regardless of generation/revision. Equal epochs (the common case: same server process) fall
    // through to the existing generation/revision comparison below. Missing bootEpoch on either side
    // (old server, or a projection built before this field existed) is treated as 0.
    const currentEpoch = Number(current && current.bootEpoch || 0);
    const incomingEpoch = Number(incoming.bootEpoch || 0);
    if (incomingEpoch > currentEpoch) return incoming;
    if (incomingEpoch < currentEpoch) return current;
    const currentGeneration = Number(current && current.generation || 0);
    if (currentGeneration > incomingGeneration) return current;
    if (currentGeneration === incomingGeneration) {
      const currentRevision = Math.max(0, Number(current && current.revision || 0));
      const incomingRevision = Math.max(0, Number(incoming.revision || 0));
      if (currentRevision > incomingRevision) return current;
    }
    return incoming;
  }

  // `projectInputOwnership` and its
  // dead-lock blocker ladder were the dead client-side input lock (a runtime reset deleted
  // input hold/replay). It had zero callers in the live
  // client — the live gate is `_terminalInputOwnershipForSession` / `decideTerminalInput`
  // (public/js/terminal/runtime-12.js:1044-1085, public/js/terminal-input-policy.js), mirrored
  // by the server's `decideRawTerminalInput` (server.js:42621-42640). Deleted here.

  // ------------------------------------------------------------------------
  // deriveResumeState — the ONLY place the resume state is decided.
  //
  // Signals (all optional):
  //   resuming            bool   a resume is underway (set at handleCreate, cleared on live)
  //   agentType           string 'codex' | 'claude' | …
  //   hasHistorySnapshot  bool   the prior conversation has been composed/cached
  //   serverResumeLoading bool   the server reports it is still loading the session
  //   firstLiveByteAt     number ts of the first live PTY frame (truthy ⇒ painting) — this is
  //                              ALSO the local fallback: the client sets this the moment it
  //                              renders a live byte itself, so STREAMING is entered even if the
  //                              server's schema-v2 'streaming' phase message hasn't arrived yet.
  //   meaningfulContent   bool   a settled, non-blank live paint has landed
  //   fileSize            number bytes of the session being loaded (for slow copy)
  //   elapsedMs           number ms since the resume began
  //   preflightError      string non-empty ⇒ resume cannot proceed
  //   title               string session title for the skeleton header
  // ------------------------------------------------------------------------
  function deriveResumeState(signals = {}) {
    const resume = signals.resume && Number(signals.resume.schemaVersion) === 2
      ? signals.resume
      : null;
    const resumePhase = String(resume && resume.phase || '');
    const resuming = !!signals.resuming || [
      'preparing', 'spawning', 'loading', 'streaming', 'slow', 'awaiting_user',
    ].includes(resumePhase);
    const hasHistory = !!signals.hasHistorySnapshot;
    const live = !!signals.firstLiveByteAt;
    const hasContentNow = hasHistory || live;
    const elapsedMs = Number(signals.elapsedMs) || 0;
    const isSlow = !!signals.serverResumeLoading && elapsedMs >= SLOW_ELAPSED_MS;
    const fileSize = Math.max(0, Number(signals.fileSize) || 0);
    const honestProgress = signals.honestProgress !== false;
    const inputReady = explicitInputReady(signals, resume);
    // The resume-attempt lease
    // and its three derived flags are retired. Whether a viewer can type is decided solely by
    // the transport-only ownership predicate (_terminalInputOwnershipForSession /
    // decideTerminalInput); this module no longer derives a second, wire-fed authority for it.
    const inputReadinessKnown = signals.inputReady === true || signals.inputReady === false
      || resume?.inputReady === true || resume?.inputReady === false
      || resume?.detail?.inputReady === true || resume?.detail?.inputReady === false;
    const requiresExplicitInputReady = honestProgress && resuming && inputReadinessKnown;
    const awaitingInputReady = requiresExplicitInputReady && !inputReady;

    // Generic process status may suppress an orphaned awaiting_user phase, but it cannot overrule
    // a generation-scoped prompt the resume coordinator just identified. The latter is direct,
    // actionable evidence; treating `running` as stronger hid Claude's resume-cost selector and
    // left the input gate permanently closed. Stale identified prompts are vacated server-side
    // only after a readable viewport proves that the menu is gone.
    const busy = String(signals.liveStatus || '') === 'running';
    const awaitingUserPhase = resumePhase === 'awaiting_user';
    const hasCurrentPrompt = !!(
      resume?.prompt
      && String(resume.prompt.fingerprint || '')
      && String(resume.prompt.promptKey || '')
    );
    const awaitsUser = awaitingUserPhase && (!busy || hasCurrentPrompt);
    const awaitsUserSuppressedByBusy = awaitingUserPhase && busy && !hasCurrentPrompt;

    let state;
    if (signals.preflightError || resumePhase === 'blocked' || resumePhase === 'exited') {
      state = STATES.ERROR;
    } else if (awaitsUser) {
      state = STATES.AWAITING_USER;
    } else if (resumePhase === 'ready' && resume?.detail?.degraded === true) {
      state = STATES.DEGRADED;
    } else if ((resumePhase === 'ready' || resumePhase === 'input_ready') && !awaitingInputReady) {
      state = STATES.LIVE;
    } else if (resumePhase === 'ready' && awaitingInputReady) {
      state = hasContentNow ? STATES.STREAMING : STATES.SPAWNING;
    } else if (!resume && signals.meaningfulContent) {
      state = STATES.LIVE;                 // settled → resume complete
    } else if (!resuming) {
      state = STATES.IDLE;
    } else if (resumePhase === 'slow') {
      // Watchdog downgrade (server-authoritative): the session produced bytes and then went
      // quiet. Never a kill — just a stalled chip with recovery affordances. Checked before the
      // legacy client-inferred STATES.SLOW below; the two are unrelated signals that happen to
      // share a name on the wire ('slow' phase) vs. locally (STATES.SLOW).
      state = STATES.STALLED;
    } else if (resumePhase === 'streaming' || live) {
      state = STATES.STREAMING;            // painting beats "silently loading" for visual progress
    } else if (isSlow) {
      state = STATES.SLOW;
    } else if (hasHistory) {
      state = STATES.PREVIEW;
    } else {
      state = STATES.SPAWNING;
    }

    const inResumeFlow = state === STATES.SPAWNING || state === STATES.PREVIEW
      || state === STATES.STREAMING || state === STATES.SLOW
      || state === STATES.AWAITING_USER || state === STATES.STALLED;
    const degraded = state === STATES.DEGRADED;
    const showSkeleton = hasHistory
      && (state === STATES.PREVIEW || state === STATES.STREAMING || state === STATES.SLOW);
    const showSlowProgress = state === STATES.SLOW;
    // The chip is visible for every non-terminal resume state EXCEPT the true no-content
    // case (SPAWNING/SLOW with nothing painted at all — see dismissBlocked below), which instead
    // shows the minimal full cover. ERROR keeps its own richer resume-blocked/failure card.
    const chipEligible = state === STATES.SPAWNING || state === STATES.PREVIEW
      || state === STATES.SLOW || state === STATES.STREAMING
      || state === STATES.AWAITING_USER || state === STATES.STALLED
      || degraded;
    const waitAffordance = signals.waitAffordance === true;
    const immediateLargeHistoryChip = honestProgress
      && fileSize >= LARGE_TRANSCRIPT_COPY_HINT_BYTES
      && awaitingInputReady;
    const chipVisible = degraded || (chipEligible
      && (immediateLargeHistoryChip || !waitAffordance || elapsedMs >= CHIP_REVEAL_MS));
    let unlockSource = '';
    if (state === STATES.AWAITING_USER) unlockSource = 'prompt';
    else if (state === STATES.STALLED) unlockSource = 'stalled';
    else if (state === STATES.LIVE) unlockSource = 'server-ready';
    else if (state === STATES.STREAMING) {
      unlockSource = String(resume?.detail?.unlockSource || '')
        || (resumePhase === 'streaming' ? 'server-streaming' : 'local-first-byte');
    }

    return {
      state,
      showSkeleton,
      showSlowProgress,
      headerText: headerFor(state, signals.title),
      footerText: inResumeFlow ? STRINGS.footerReconnecting : '',
      progressText: showSlowProgress ? slowProgressText(signals) : '',
      generation: Number(resume && resume.generation || 0),
      prompt: resume && resume.prompt || null,
      promptInputEnabled: state === STATES.AWAITING_USER,
      structuredPrompt: state === STATES.AWAITING_USER
        && resume?.prompt?.canSelectStructurally === true,
      enteredAwaitingUser: resume?.enteredAwaitingUser === true,
      // Dismissal (the MINIMAL full-cover, not the chip) is owned solely here, and now means
      // "there is literally nothing paintable yet" — not "a resume is in progress". Once a history
      // snapshot/L0 cache frame or a live byte exists, the cover never shows again; only the corner
      // chip (chipVisible) continues to track resume progress over the now-visible real content.
      // A blank snapshot can never reach `live` and never contributes hasContentNow, so the
      // blank-page race is still impossible by construction.
      dismissBlocked: !hasContentNow && (state === STATES.SPAWNING || state === STATES.SLOW),
      // Legacy/small resumes keep the STREAMING fast path. Cold resumes carrying the readiness
      // protocol unlock only on its explicit inputReady edge.
      inputEnabled: degraded || (requiresExplicitInputReady
        ? inputReady && state !== STATES.AWAITING_USER && state !== STATES.ERROR
        : state === STATES.IDLE || state === STATES.LIVE
          || state === STATES.STREAMING || state === STATES.STALLED),
      chipVisible,
      chipPending: chipEligible && !chipVisible,
      chipIcon: chipIconFor(state),
      chipText: chipTextFor(state, signals),
      detail: (resume && resume.detail) || null,
      unlockSource,
      awaitsUser,
      awaitsUserSuppressedByBusy,
    };
  }

  return {
    STATES,
    STRINGS,
    SLOW_ELAPSED_MS,
    CHIP_DETAIL_BYTES_THRESHOLD,
    LARGE_TRANSCRIPT_COPY_HINT_BYTES,
    CHIP_REVEAL_MS,
    CHIP_DETAIL_MS,
    formatBytes,
    formatElapsed,
    formatElapsedSeconds,
    slowProgressText,
    previewLines,
    acceptResumeProjection,
    deriveResumeState,
    chipIconFor,
    chipTextFor,
  };
});
