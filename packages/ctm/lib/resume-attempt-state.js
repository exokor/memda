'use strict';

const { mintPromptKey, parsePromptKey, classifyPromptOccurrence } = require('./prompt-instance-key');

const RESUME_PHASE = Object.freeze({
  PREPARING: 'preparing',
  SPAWNING: 'spawning',
  LOADING: 'loading',
  // A rendered-frame chunk (or first byte, for providers with no frame detector) observed
  // directly on the raw PTY stream. Sits between LOADING and READY — it is the signal that clears
  // _resumeLoading early, before the viewport classifier ever gets to declare READY_SCREEN. Not a
  // terminal phase: PTY_BYTES/BLOCKING_PROMPT/READY_SCREEN/watchdogs all keep evaluating it exactly
  // like LOADING.
  STREAMING: 'streaming',
  AWAITING_USER: 'awaiting_user',
  READY: 'ready',
  BLOCKED: 'blocked',
  EXITED: 'exited',
  CANCELLED: 'cancelled',
});

const RESUME_EVENT = Object.freeze({
  SPAWNED: 'SPAWNED',
  PTY_BYTES: 'PTY_BYTES',
  RENDERED_FRAME: 'RENDERED_FRAME',
  TERMINAL_CLEAR_DEADLINE: 'TERMINAL_CLEAR_DEADLINE',
  VIEWPORT_SETTLED: 'VIEWPORT_SETTLED',
  BLOCKING_PROMPT: 'BLOCKING_PROMPT',
  PROMPT_ANSWERED: 'PROMPT_ANSWERED',
  READY_SCREEN: 'READY_SCREEN',
  INPUT_READY: 'INPUT_READY',
  HARD_CEILING: 'HARD_CEILING',
  NO_BYTE_DEADLINE: 'NO_BYTE_DEADLINE',
  QUIET_DEADLINE: 'QUIET_DEADLINE',
  SAFETY_DEADLINE: 'SAFETY_DEADLINE',
  PTY_EXIT: 'PTY_EXIT',
  CANCEL: 'CANCEL',
  PROMPT_VACATED: 'PROMPT_VACATED',
});

// Thresholds for a record-only diagnostic that flags a suspiciously "busy"
// awaiting_user prompt — sustained PTY output while the reducer still believes a blocking prompt
// is unanswered. This is deliberately NOT an auto-exit
// the viewport classifier is known to fire on content CTM itself seeded
// and a blocking prompt legitimately
// redraws (spinners, cursor blink) without being answered, so byte volume alone cannot prove the
// prompt is gone. The bug this measures has not been observed in the retention window (0/19 attempt
// tails ended stuck in awaiting_user) — this converts it from theoretical to measurable so a future
// change can design an exit with data in hand.
const PROMPT_VACATED_SUSPECT_BYTES = 2048;
const PROMPT_VACATED_SUSPECT_MS = 3000;

// Bounded ring of promptKeys this attempt has already answered (most-recent-last). Consulted
// by BLOCKING_PROMPT so a repaint of an already-answered instance (same key, by construction of
// classifyPromptOccurrence in lib/prompt-instance-key.js) is suppressed instead of re-raised.
const PROMPT_ANSWERED_RING_MAX = 16;

const foldAwaitingUser = (a, at) => ({ awaitingUserStartedAt: 0,
  awaitingUserMs: a.awaitingUserMs + (a.awaitingUserStartedAt ? Math.max(0, at - a.awaitingUserStartedAt) : 0) });

function rememberAnsweredKey(keys, key) {
  const existingKeys = Array.isArray(keys) ? keys : [];
  // A falsy key must NEVER enter the ring. The ring is consulted with .includes(promptKey), so a
  // stored '' or undefined would match any prompt whose key failed to mint and SUPPRESS it — i.e.
  // silently hide a real prompt from the user, which is the one failure direction this whole
  // design refuses to accept. Dropping the record instead only risks a redundant re-raise, which
  // is visible and recoverable.
  if (!key) return existingKeys;
  const next = existingKeys.filter((existing) => existing !== key);
  next.push(key);
  while (next.length > PROMPT_ANSWERED_RING_MAX) next.shift();
  return next;
}

// Guard for exiting AWAITING_USER on positive evidence instead of a timeout. Byte volume
// alone is deliberately NOT an input here — see the rejected-attempt note above rememberAnsweredKey
// and PROMPT_VACATED_SUSPECT_MS/BYTES. Exactly one input combination may vacate: a readable
// viewport, the provider actively generating, and no menu still parsed out of that viewport.
/**
 * The guard. BOTH conditions required. An unreadable mirror is NOT evidence.
 * @param {boolean} readOk             the viewport read succeeded (ok:true)
 * @param {boolean} activelyGenerating provider-positive "agent is working" signal
 * @param {boolean} menuPresent        a choice menu still parses out of the live viewport
 * @returns {{ vacate: boolean, reason: string }}
 *   reason: 'generating-no-menu' | 'read-unavailable' | 'menu-present' | 'not-generating'
 */
function shouldVacatePrompt({ readOk, activelyGenerating, menuPresent }) {
  // Checked FIRST: we could not see, so we know nothing. An unreadable mirror must never be read
  // as "the prompt is gone" — that is exactly the byte-volume mistake an earlier attempt was rejected for once.
  if (readOk !== true) return { vacate: false, reason: 'read-unavailable' };
  if (menuPresent) return { vacate: false, reason: 'menu-present' };
  if (!activelyGenerating) return { vacate: false, reason: 'not-generating' };
  return { vacate: true, reason: 'generating-no-menu' };
}

const TERMINAL_PHASES = new Set([
  RESUME_PHASE.READY,
  RESUME_PHASE.BLOCKED,
  RESUME_PHASE.EXITED,
  RESUME_PHASE.CANCELLED,
]);

function finiteTime(value, fallback) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : fallback;
}

function normalizeGeneration(value) {
  const numeric = Number(value);
  return Number.isInteger(numeric) && numeric > 0 ? numeric : 0;
}

function resolveResumeGeneration(...candidates) {
  for (const candidate of candidates) {
    const generation = normalizeGeneration(candidate);
    if (generation) return generation;
  }
  return 1;
}

function releaseResumeAutoAnswerAttempt(session, info = {}) {
  if (!session || session._resumeAutoAnswerPromise !== info.pending) return false;
  session._resumeAutoAnswerPromise = null;
  if (info.applied !== false
      || session._resumeAutoAnswerKey !== info.key
      || Number(session._resumeAutoAnswerGeneration || 0) !== Number(info.generation || 0)) {
    return false;
  }
  session._resumeAutoAnswerKey = '';
  session._resumeAutoAnswerGeneration = 0;
  return true;
}

function clonePrompt(prompt) {
  if (!prompt || typeof prompt !== 'object') return null;
  const copy = {
    kind: String(prompt.kind || 'text').slice(0, 32),
    fingerprint: String(prompt.fingerprint || '').slice(0, 128),
    promptKey: String(prompt.promptKey || '').slice(0, 128),
    title: String(prompt.title || '').slice(0, 240),
    options: Array.isArray(prompt.options)
      ? prompt.options.slice(0, 32).map((option) => ({
        value: String(option && option.value || '').slice(0, 64),
        label: String(option && option.label || '').slice(0, 512),
        selected: option && option.selected === true,
      }))
      : [],
    canSelectStructurally: prompt.canSelectStructurally === true,
  };
  if (prompt.safeAutoAnswer) {
    copy.safeAutoAnswer = String(prompt.safeAutoAnswer).slice(0, 64);
  }
  // Click repair marks a prompt the server has proof is gone (a click-time read found no
  // menu while still latched AWAITING_USER, but not confidently enough to vacate outright) as
  // stale, so the client can offer an exit. clonePrompt is an ALLOWLIST — an unlisted key is
  // silently dropped, which is exactly how this flag would fail to reach the wire.
  copy.stale = prompt.stale === true;
  return copy;
}

function cloneEvidence(evidence) {
  if (!evidence || typeof evidence !== 'object') return null;
  const copy = {};
  if (evidence.fingerprint != null) copy.fingerprint = String(evidence.fingerprint).slice(0, 128);
  if (evidence.sample != null) copy.sample = String(evidence.sample).slice(-1200);
  if (evidence.viewport != null) copy.viewport = String(evidence.viewport).slice(-4096);
  if (evidence.hasRenderedFrameHint != null) {
    copy.hasRenderedFrameHint = evidence.hasRenderedFrameHint === true;
  }
  return copy;
}

function createResumeAttempt(info) {
  const generation = normalizeGeneration(info && info.generation);
  if (!generation) throw new TypeError('resume generation must be a positive integer');
  const startedAt = finiteTime(info && info.startedAt, Date.now());
  return {
    sessionId: String(info && info.sessionId || ''),
    generation,
    provider: String(info && info.provider || ''),
    etaMs: Math.max(0, Number(info && info.etaMs) || 0),
    etaP90Ms: Math.max(0, Number(info && info.etaP90Ms) || 0),
    etaSource: ['history', 'floor', 'model'].includes(String(info && info.etaSource || ''))
      ? String(info.etaSource)
      : '',
    revision: 0,
    phase: RESUME_PHASE.PREPARING,
    startedAt,
    spawnedAt: 0,
    firstByteAt: 0,
    lastOutputAt: 0,
    readyAt: 0,
    inputReadyAt: 0,
    endedAt: 0,
    outputBytes: 0,
    enteredAwaitingUser: false,
    awaitingUserStartedAt: 0,
    awaitingUserMs: 0,
    // An outputBytes snapshot taken when awaitingUserStartedAt is set, so PTY_BYTES
    // can derive bytes-since-prompt without a second accumulator. Diagnostic bookkeeping only —
    // never serialized, never changes phase or an existing effect.
    awaitingUserBytesAtStart: 0,
    // Latches once the record_awaiting_user_suspect effect has fired for this attempt, so a chatty
    // stream cannot spam telemetry. Internal bookkeeping, not user-visible copy
    //
    awaitingUserSuspectReported: false,
    // Identity bookkeeping for the current AWAITING_USER prompt. promptSeq is monotonic
    // for the whole attempt (does NOT reset when the phase re-enters AWAITING_USER, unlike
    // awaitingUserSuspectReported above). lastRaiseAt/sawNonWaitingFrameSinceRaise update per
    // raise; see classifyPromptOccurrence in lib/prompt-instance-key.js.
    promptSeq: 0,
    lastRaiseAt: 0,
    sawNonWaitingFrameSinceRaise: false,
    // Bounded ring (max 16, most-recent-last) of promptKeys PROMPT_ANSWERED has recorded for
    // this attempt. See rememberAnsweredKey above and the BLOCKING_PROMPT case below.
    answeredPromptKeys: [],
    prompt: null,
    failure: null,
    evidence: null,
    exitCode: null,
    exitSignal: null,
    // Set once a RENDERED_FRAME event fires. Lets PROMPT_ANSWERED return to STREAMING
    // (instead of regressing to LOADING) after an awaiting_user prompt that happened post-stream.
    streamedAt: 0,
    renderedFrameAt: 0,
    unlockSource: '',
    detectorMissReason: '',
    evidenceSource: '',
    degraded: null,
    // predicted once at attempt creation from the transcript's pre-spawn size/mtime (see
    // lib/resume-interstitial.js). Never mutated mid-attempt, so it must NOT participate in
    // dispatch()'s semantic-change comparison — a revision bump is for phase/prompt/failure
    // edges the client needs to react to, and this field never changes after createResumeAttempt.
    interstitialLikely: !!(info && info.interstitialLikely),
    // Non-terminal "the PTY has bytes but has gone quiet" marker set by a watchdog downgrade.
    // Wire-only projection (serializeResumeAttempt renders it as phase='slow') — the internal phase
    // stays loading/streaming so PTY_BYTES/classifier keep evaluating the attempt normally.
    stalled: null,
  };
}

function unchanged(attempt, effects = []) {
  return { attempt, effects, changed: false, stale: false };
}

function changed(attempt, effects) {
  return { attempt, effects, changed: true, stale: false };
}

function blocked(attempt, event, reason) {
  const at = finiteTime(event.at, Date.now());
  return changed({
    ...attempt,
    phase: RESUME_PHASE.BLOCKED,
    endedAt: at,
    prompt: null,
    awaitingUserStartedAt: 0,
    stalled: null,
    failure: {
      reason,
      at,
      evidence: cloneEvidence(event.evidence),
    },
  }, [
    { type: 'cancel_all_timers' },
    { type: 'capture_final_viewport' },
    { type: 'terminate_pty' },
    { type: 'publish_resume_state' },
  ]);
}

// Watchdogs mark, never kill, once the PTY has produced at least one byte — unless the
// caller has explicitly restored the old kill behavior (event.forceKill, threaded through by the
// coordinator from CTM_RESUME_WATCHDOG_KILL=1). Phase is left untouched (loading/streaming keep
// being evaluated by PTY_BYTES/the classifier exactly as before); only a wire-facing `stalled`
// marker is set, which serializeResumeAttempt projects as phase='slow' with {stalled:true, code,
// quietMs}. Re-arms the same deadlines so a still-silent resume keeps getting checked instead of
// going unmonitored forever.
function stalledMark(attempt, event, reason) {
  const at = finiteTime(event.at, Date.now());
  const quietMs = Math.max(0, at - (attempt.lastOutputAt || attempt.spawnedAt || attempt.startedAt || at));
  return changed({
    ...attempt,
    stalled: { reason, at, quietMs, evidence: cloneEvidence(event.evidence) },
  }, [
    { type: 'arm_loading_deadlines' },
    { type: 'record_resume_stalled', source: reason },
    { type: 'publish_resume_state' },
  ]);
}

// event.forceKill (threaded by the coordinator from CTM_RESUME_WATCHDOG_KILL=1) restores the old
// unconditional-kill behavior. Otherwise a session that has produced any output at all (outputBytes
// > 0) only ever gets downgraded — a true no-byte stall (e.g. SAFETY_DEADLINE firing while still
// SPAWNING, before any byte arrived) has nothing to downgrade to and keeps killing.
function shouldKillOnWatchdog(attempt, event) {
  if (event && event.forceKill) return true;
  return !(Number(attempt.outputBytes) > 0);
}

function reduceResumeAttempt(attempt, event) {
  if (!attempt || !event || !event.type) return unchanged(attempt);
  if (normalizeGeneration(event.generation) !== attempt.generation) {
    return {
      attempt,
      effects: [{ type: 'record_stale_event', source: event.type }],
      changed: false,
      stale: true,
    };
  }

  if (TERMINAL_PHASES.has(attempt.phase)) {
    if (event.type !== RESUME_EVENT.PTY_EXIT || attempt.phase === RESUME_PHASE.READY) {
      return unchanged(attempt);
    }
    return changed({
      ...attempt,
      exitCode: event.exitCode == null ? null : event.exitCode,
      exitSignal: event.signal == null ? null : String(event.signal),
      endedAt: attempt.endedAt || finiteTime(event.at, Date.now()),
    }, []);
  }

  const at = finiteTime(event.at, Date.now());
  switch (event.type) {
    case RESUME_EVENT.SPAWNED:
      if (attempt.phase !== RESUME_PHASE.PREPARING) return unchanged(attempt);
      return changed({ ...attempt, phase: RESUME_PHASE.SPAWNING, spawnedAt: at }, [
        { type: 'arm_no_byte_deadline' },
        { type: 'publish_resume_state' },
      ]);

    case RESUME_EVENT.PTY_BYTES: {
      if (![
        RESUME_PHASE.SPAWNING, RESUME_PHASE.LOADING, RESUME_PHASE.STREAMING, RESUME_PHASE.AWAITING_USER,
      ].includes(attempt.phase)) {
        return unchanged(attempt);
      }
      const firstByte = !attempt.firstByteAt;
      const next = {
        ...attempt,
        phase: attempt.phase === RESUME_PHASE.SPAWNING ? RESUME_PHASE.LOADING : attempt.phase,
        firstByteAt: attempt.firstByteAt || at,
        lastOutputAt: at,
        outputBytes: attempt.outputBytes + Math.max(0, Number(event.byteCount) || 0),
        // Any new byte means the resume is no longer silently stalled right now (even if it goes
        // quiet again later and re-trips a watchdog).
        stalled: null,
      };
      const effects = [];
      if (firstByte) {
        effects.push({ type: 'cancel_no_byte_deadline' });
        effects.push({ type: 'arm_terminal_clear_deadline' });
      }
      // Quiet means no recent output, not merely "not ready within N ms of the first byte".
      // Re-arm from every loading byte while the coordinator recomputes the fixed active safety
      // budget. Prompt redraws must not wake kill timers during a human wait.
      if (attempt.phase !== RESUME_PHASE.AWAITING_USER) {
        effects.push({ type: 'arm_loading_deadlines' });
      }
      // Record-only diagnostic. Never changes phase or any existing effect — see
      // the PROMPT_VACATED_SUSPECT_* comment above for why this does not auto-exit awaiting_user.
      if (attempt.phase === RESUME_PHASE.AWAITING_USER && !attempt.awaitingUserSuspectReported) {
        const bytesSincePrompt = Math.max(0, next.outputBytes - (attempt.awaitingUserBytesAtStart || 0));
        const elapsedMs = Math.max(0, at - (attempt.awaitingUserStartedAt || at));
        if (bytesSincePrompt >= PROMPT_VACATED_SUSPECT_BYTES && elapsedMs >= PROMPT_VACATED_SUSPECT_MS) {
          next.awaitingUserSuspectReported = true;
          effects.push({ type: 'record_awaiting_user_suspect', bytes: bytesSincePrompt, elapsedMs });
        }
      }
      effects.push({ type: 'classify_after_settle' });
      if (attempt.phase === RESUME_PHASE.SPAWNING) effects.push({ type: 'publish_resume_state' });
      return changed(next, effects);
    }

    case RESUME_EVENT.RENDERED_FRAME: {
      if (![
        RESUME_PHASE.SPAWNING, RESUME_PHASE.LOADING, RESUME_PHASE.STREAMING,
        RESUME_PHASE.AWAITING_USER,
      ].includes(attempt.phase)) return unchanged(attempt);
      if (attempt.renderedFrameAt) return unchanged(attempt);
      const awaitingUser = attempt.phase === RESUME_PHASE.AWAITING_USER;
      return changed({
        ...attempt,
        phase: awaitingUser ? RESUME_PHASE.AWAITING_USER : RESUME_PHASE.STREAMING,
        firstByteAt: attempt.firstByteAt || at,
        lastOutputAt: at,
        streamedAt: awaitingUser ? attempt.streamedAt : (attempt.streamedAt || at),
        renderedFrameAt: at,
        unlockSource: 'server-streaming',
        stalled: null,
      }, awaitingUser ? [
        { type: 'publish_resume_state' },
      ] : [
        { type: 'cancel_no_byte_deadline' },
        { type: 'cancel_terminal_clear_deadline' },
        { type: 'arm_loading_deadlines' },
        { type: 'arm_evidence_probe', reason: 'painted-surface' },
        { type: 'publish_resume_state' },
      ]);
    }

    case RESUME_EVENT.TERMINAL_CLEAR_DEADLINE:
      if (attempt.phase === RESUME_PHASE.AWAITING_USER) {
        return unchanged(attempt, [{ type: 'record_suspended_deadline', source: event.type }]);
      }
      if (![RESUME_PHASE.SPAWNING, RESUME_PHASE.LOADING].includes(attempt.phase)) {
        return unchanged(attempt);
      }
      return changed({
        ...attempt,
        phase: RESUME_PHASE.STREAMING,
        streamedAt: at,
        unlockSource: 'backstop',
        detectorMissReason: 'terminal-clear-deadline',
        stalled: null,
      }, [
        { type: 'cancel_terminal_clear_deadline' },
        { type: 'clear_resume_loading', source: 'terminal-timeout' },
        { type: 'record_resume_detector_miss', evidence: cloneEvidence(event.evidence) },
        { type: 'arm_evidence_probe', reason: 'terminal-clear-deadline' },
        { type: 'publish_resume_state' },
      ]);

    case RESUME_EVENT.BLOCKING_PROMPT: {
      const prompt = clonePrompt(event.prompt);
      if (!prompt || !prompt.fingerprint) return unchanged(attempt, [{ type: 'record_invalid_prompt' }]);

      // Identity only — mint a new promptKey for a genuinely new prompt instance, or
      // preserve the existing one verbatim across a repaint (e.g. a fingerprint change
      // on the same on-screen menu). This must not change phase/effects.
      //
      // PROMPT_ANSWERED nulls attempt.prompt, so a prompt that re-raises AFTER being
      // answered has no live currentPrompt to compare against — classifyPromptOccurrence's rule 1
      // ("no currentPrompt -> new-instance") would otherwise fire unconditionally and mint a fresh
      // key every time, defeating the answered-set check below by construction. promptSeq/
      // lastRaiseAt/sawNonWaitingFrameSinceRaise are deliberately left untouched by PROMPT_ANSWERED
      // (see their comments above) specifically so this fallback can reconstruct the last-answered
      // instance's identity and let classifyPromptOccurrence tell a genuine repaint of what was
      // just answered from a truly new prompt, exactly as it already does while still AWAITING_USER.
      const lastAnsweredKey = attempt.answeredPromptKeys.length
        ? attempt.answeredPromptKeys[attempt.answeredPromptKeys.length - 1]
        : '';
      const lastAnswered = lastAnsweredKey ? parsePromptKey(lastAnsweredKey) : null;
      const referencePrompt = attempt.prompt || (lastAnswered && lastAnswered.generation === attempt.generation
        ? { fingerprint: lastAnswered.contentFp, promptKey: lastAnsweredKey }
        : null);

      const occurrence = classifyPromptOccurrence({
        contentFp: prompt.fingerprint,
        currentPrompt: referencePrompt,
        sawNonWaitingFrame: attempt.sawNonWaitingFrameSinceRaise,
        msSinceLastRaise: attempt.lastRaiseAt ? at - attempt.lastRaiseAt : Infinity,
      });
      const isNewInstance = occurrence === 'new-instance';
      const promptSeq = isNewInstance ? attempt.promptSeq + 1 : attempt.promptSeq;
      const lastRaiseAt = isNewInstance ? at : attempt.lastRaiseAt;
      const sawNonWaitingFrameSinceRaise = isNewInstance ? false : attempt.sawNonWaitingFrameSinceRaise;
      prompt.promptKey = isNewInstance
        ? mintPromptKey({ generation: attempt.generation, seq: promptSeq, contentFp: prompt.fingerprint })
        : String((referencePrompt && referencePrompt.promptKey) || '');

      // A repaint of a prompt instance already answered by PROMPT_ANSWERED (same promptKey,
      // by construction — see classifyPromptOccurrence) must not re-raise. A genuine 'new-instance'
      // mints a fresh key that, by construction, is not yet in the ring, so this never suppresses a
      // real re-ask. No phase change, no publish, no prompt object replacement.
      if (attempt.answeredPromptKeys.includes(prompt.promptKey)) {
        return unchanged(attempt, [{
          type: 'record_prompt_reraise_suppressed',
          promptKey: prompt.promptKey,
          contentFp: prompt.fingerprint,
        }]);
      }

      if (attempt.phase === RESUME_PHASE.AWAITING_USER) {
        return changed({
          ...attempt,
          promptSeq,
          lastRaiseAt,
          sawNonWaitingFrameSinceRaise,
          prompt,
          evidence: cloneEvidence(event.evidence) || attempt.evidence,
        }, [{ type: 'publish_resume_state' }]);
      }
      if (![RESUME_PHASE.SPAWNING, RESUME_PHASE.LOADING, RESUME_PHASE.STREAMING].includes(attempt.phase)) {
        return unchanged(attempt);
      }
      return changed({
        ...attempt,
        phase: RESUME_PHASE.AWAITING_USER,
        enteredAwaitingUser: true,
        awaitingUserStartedAt: at,
        awaitingUserBytesAtStart: attempt.outputBytes,
        awaitingUserSuspectReported: false,
        promptSeq,
        lastRaiseAt,
        sawNonWaitingFrameSinceRaise,
        prompt,
        stalled: null,
      }, [
        { type: 'cancel_kill_deadlines' },
        { type: 'publish_resume_state' },
      ]);
    }

    case RESUME_EVENT.PROMPT_ANSWERED:
      if (attempt.phase !== RESUME_PHASE.AWAITING_USER) return unchanged(attempt);
      if (event.fingerprint && String(event.fingerprint) !== attempt.prompt?.fingerprint) {
        return unchanged(attempt, [{ type: 'record_stale_prompt' }]);
      }
      return changed({
        ...attempt,
        // A resume that already reached a rendered frame before this prompt interrupted it
        // must not regress to LOADING (that would flip _resumeLoading back to true and re-show the
        // cover for a session the user could already see and type into).
        phase: (attempt.renderedFrameAt || attempt.streamedAt)
          ? RESUME_PHASE.STREAMING
          : RESUME_PHASE.LOADING,
        // Remember what was answered BEFORE nulling prompt, so a re-raise of this same
        // instance (classify_after_settle below can trigger exactly that) is suppressed.
        answeredPromptKeys: rememberAnsweredKey(
          attempt.answeredPromptKeys,
          attempt.prompt && attempt.prompt.promptKey,
        ),
        prompt: null,
        awaitingUserMs: attempt.awaitingUserMs + Math.max(0, at - attempt.awaitingUserStartedAt),
        awaitingUserStartedAt: 0,
        lastOutputAt: at,
        stalled: null,
      }, [
        { type: 'arm_loading_deadlines' },
        { type: 'arm_terminal_clear_deadline' },
        { type: 'classify_after_settle' },
        { type: 'publish_resume_state' },
      ]);

    // Mirrors PROMPT_ANSWERED's shape exactly — same phase computation (STREAMING if the
    // attempt already reached a rendered frame, else LOADING back to loading-cover), same
    // awaitingUserMs accounting, same answeredPromptKeys bookkeeping (a vacated prompt must not be
    // re-raisable — otherwise the vacate/re-raise pair becomes a new loop) — plus the two effects
    // this event alone needs: recording why it fired, and clearing the wait card the coordinator's
    // BLOCKING_PROMPT path raised.
    case RESUME_EVENT.PROMPT_VACATED:
      if (attempt.phase !== RESUME_PHASE.AWAITING_USER) return unchanged(attempt);
      return changed({
        ...attempt,
        phase: (attempt.renderedFrameAt || attempt.streamedAt)
          ? RESUME_PHASE.STREAMING
          : RESUME_PHASE.LOADING,
        answeredPromptKeys: rememberAnsweredKey(
          attempt.answeredPromptKeys,
          attempt.prompt && attempt.prompt.promptKey,
        ),
        prompt: null,
        awaitingUserMs: attempt.awaitingUserMs + Math.max(0, at - attempt.awaitingUserStartedAt),
        awaitingUserStartedAt: 0,
        lastOutputAt: at,
        stalled: null,
      }, [
        { type: 'arm_loading_deadlines' },
        { type: 'arm_terminal_clear_deadline' },
        { type: 'classify_after_settle' },
        { type: 'publish_resume_state' },
        {
          type: 'record_prompt_vacated',
          promptKey: String((attempt.prompt && attempt.prompt.promptKey) || ''),
          reason: String(event.reason || ''),
        },
        { type: 'clear_resume_wait_card' },
      ]);

    case RESUME_EVENT.READY_SCREEN:
      if (![
        RESUME_PHASE.SPAWNING, RESUME_PHASE.LOADING, RESUME_PHASE.STREAMING,
      ].includes(attempt.phase)) {
        return unchanged(attempt);
      }
      return changed({
        ...attempt,
        phase: RESUME_PHASE.STREAMING,
        firstByteAt: attempt.firstByteAt || at,
        lastOutputAt: at,
        streamedAt: attempt.streamedAt || at,
        renderedFrameAt: attempt.renderedFrameAt || at,
        unlockSource: 'server-streaming',
        stalled: null,
        evidence: cloneEvidence(event.evidence),
      }, [
        { type: 'cancel_no_byte_deadline' },
        { type: 'cancel_terminal_clear_deadline' },
        { type: 'arm_loading_deadlines' },
        { type: 'publish_resume_state' },
      ]);

    case RESUME_EVENT.INPUT_READY:
      // A prompt is a stronger, newer fact than any surface evidence. It must be answered and
      // reclassified before input can become composer-ready.
      if (![
        RESUME_PHASE.SPAWNING, RESUME_PHASE.LOADING, RESUME_PHASE.STREAMING,
      ].includes(attempt.phase)) {
        return unchanged(attempt);
      }
      return changed({
        ...attempt,
        phase: RESUME_PHASE.READY,
        unlockSource: 'server-ready',
        evidenceSource: String(event.evidenceSource || attempt.evidenceSource || 'natural'),
        readyAt: at,
        inputReadyAt: at,
        endedAt: at,
        prompt: null,
        ...foldAwaitingUser(attempt, at),
        stalled: null,
        evidence: cloneEvidence(event.evidence),
      }, [
        { type: 'cancel_all_timers' },
        { type: 'publish_resume_state' },
      ]);

    case RESUME_EVENT.HARD_CEILING:
      // The ceiling also bounds AWAITING_USER: a latched prompt is a classifier belief, and the
      // ceiling bounds how long a belief may hold the keyboard hostage.
      // QUIET/SAFETY stay suspended.
      if (![RESUME_PHASE.SPAWNING, RESUME_PHASE.LOADING, RESUME_PHASE.STREAMING,
        RESUME_PHASE.AWAITING_USER].includes(attempt.phase)) return unchanged(attempt);
      return changed({
        ...attempt,
        phase: RESUME_PHASE.READY,
        unlockSource: 'ceiling',
        evidenceSource: 'ceiling',
        readyAt: at,
        inputReadyAt: at,
        endedAt: at,
        prompt: null,
        ...foldAwaitingUser(attempt, at),
        stalled: null,
        degraded: { reason: 'readiness_unverified', at },
      }, [
        { type: 'cancel_all_timers' },
        { type: 'publish_resume_state' },
      ]);

    case RESUME_EVENT.VIEWPORT_SETTLED:
      if (event.classification === 'ready') {
        return reduceResumeAttempt(attempt, { ...event, type: RESUME_EVENT.READY_SCREEN });
      }
      if (event.classification === 'waiting' && event.prompt) {
        return reduceResumeAttempt(attempt, { ...event, type: RESUME_EVENT.BLOCKING_PROMPT });
      }
      // A settled frame that is neither ready nor waiting means the menu genuinely left
      // the screen. Identity bookkeeping only — no phase/effect change.
      //
      // The `waiting` test above also requires `event.prompt`, so a waiting classification that
      // arrives WITHOUT a prompt object falls through to here. Today that cannot happen — the
      // sole dispatcher (resume-session-coordinator.js:477) is only reached after the `waiting`
      // and `ready` branches have already returned — but this flag is what tells a later raise
      // "the menu left and came back", i.e. it is the difference between suppressing a re-raise
      // of an answered prompt and re-opening it. A promptless `waiting` frame must therefore
      // never be counted as the menu leaving; guard on the classification, not on the fallthrough.
      //
      // an unknown classification used to return zero effects, leaving the attempt
      // with NO armed classify and no timer but the >=150s quiet watchdog. Re-arm a classify retry
      // so the attempt is re-evaluated well before that watchdog. READY/BLOCKED/EXITED/CANCELLED are
      // already filtered out above (TERMINAL_PHASES), so the only phase reaching this branch that
      // must NOT get a background retry is AWAITING_USER — a latched prompt is dismissed by the user
      // answering it, not by polling the viewport again.
      return changed({
        ...attempt,
        sawNonWaitingFrameSinceRaise: event.classification === 'waiting'
          ? attempt.sawNonWaitingFrameSinceRaise
          : true,
        evidence: cloneEvidence(event.evidence),
      }, attempt.phase === RESUME_PHASE.AWAITING_USER ? [] : [{ type: 'arm_classify_retry' }]);

    case RESUME_EVENT.NO_BYTE_DEADLINE:
      return attempt.phase === RESUME_PHASE.SPAWNING
        ? blocked(attempt, event, 'no_provider_output')
        : unchanged(attempt);

    case RESUME_EVENT.QUIET_DEADLINE: {
      if (attempt.phase === RESUME_PHASE.AWAITING_USER) {
        return unchanged(attempt, [{ type: 'record_suspended_deadline', source: event.type }]);
      }
      if (![RESUME_PHASE.LOADING, RESUME_PHASE.STREAMING].includes(attempt.phase)) return unchanged(attempt);
      return shouldKillOnWatchdog(attempt, event)
        ? blocked(attempt, event, 'quiet_before_composer')
        : stalledMark(attempt, event, 'quiet_before_composer');
    }

    case RESUME_EVENT.SAFETY_DEADLINE: {
      if (attempt.phase === RESUME_PHASE.AWAITING_USER) {
        return unchanged(attempt, [{ type: 'record_suspended_deadline', source: event.type }]);
      }
      if (![RESUME_PHASE.SPAWNING, RESUME_PHASE.LOADING, RESUME_PHASE.STREAMING].includes(attempt.phase)) {
        return unchanged(attempt);
      }
      return shouldKillOnWatchdog(attempt, event)
        ? blocked(attempt, event, 'resume_active_budget_exceeded')
        : stalledMark(attempt, event, 'resume_active_budget_exceeded');
    }

    case RESUME_EVENT.PTY_EXIT:
      return changed({
        ...attempt,
        phase: RESUME_PHASE.EXITED,
        endedAt: at,
        prompt: null,
        awaitingUserStartedAt: 0,
        stalled: null,
        exitCode: event.exitCode == null ? null : event.exitCode,
        exitSignal: event.signal == null ? null : String(event.signal),
        failure: {
          reason: 'provider_exit',
          at,
          evidence: cloneEvidence(event.evidence),
        },
      }, [
        { type: 'cancel_all_timers' },
        { type: 'publish_resume_state' },
      ]);

    case RESUME_EVENT.CANCEL:
      return changed({
        ...attempt,
        phase: RESUME_PHASE.CANCELLED,
        endedAt: at,
        prompt: null,
        awaitingUserStartedAt: 0,
        stalled: null,
      }, [
        { type: 'cancel_all_timers' },
        { type: 'publish_resume_state' },
      ]);

    default:
      return unchanged(attempt);
  }
}

function resumePolicyForAttempt(attempt) {
  if (!attempt) return { inputChannel: 'composer', watchdog: 'off' };
  switch (attempt.phase) {
    case RESUME_PHASE.AWAITING_USER:
      return {
        inputChannel: 'prompt-navigation',
        watchdog: 'suspended-awaiting-user',
      };
    case RESUME_PHASE.READY:
      return { inputChannel: 'composer', watchdog: 'off' };
    case RESUME_PHASE.BLOCKED:
    case RESUME_PHASE.EXITED:
      return { inputChannel: 'blocked', watchdog: 'off' };
    case RESUME_PHASE.CANCELLED:
      return { inputChannel: 'blocked', watchdog: 'off' };
    case RESUME_PHASE.SPAWNING:
      return { inputChannel: 'blocked', watchdog: 'no-byte' };
    // A rendered frame only proves that the terminal surface exists. Input stays held until
    // live composer evidence advances the attempt to READY.
    case RESUME_PHASE.STREAMING:
      return { inputChannel: 'blocked', watchdog: 'quiet-no-ready' };
    default:
      return { inputChannel: 'blocked', watchdog: 'quiet-no-ready' };
  }
}

function serializeResumeAttempt(attempt) {
  if (!attempt) return null;
  // A watchdog downgrade is a wire-only projection. The internal phase stays loading/
  // streaming (so PTY_BYTES/the classifier keep evaluating the attempt normally) while the client
  // sees an honest `slow` chip with the stall detail instead of the real phase.
  const stalled = attempt.stalled || null;
  let detail = attempt.etaMs > 0 ? {
    etaMs: Math.round(attempt.etaMs),
    etaP90Ms: Math.max(Math.round(attempt.etaMs), Math.round(attempt.etaP90Ms || attempt.etaMs)),
    etaSource: attempt.etaSource || 'floor',
  } : null;
  if (stalled) {
    detail = {
      ...(detail || {}),
      stalled: true,
      code: String(stalled.reason || ''),
      quietMs: Math.max(0, Number(stalled.quietMs) || 0),
      unlockSource: 'stalled',
    };
  } else if (attempt.unlockSource || attempt.detectorMissReason) {
    detail = {
      ...(detail || {}),
      unlockSource: String(attempt.unlockSource || ''),
      detectorMissReason: String(attempt.detectorMissReason || ''),
    };
  }
  // surface the once-computed prediction on the wire so the client can say "checking how
  // to resume" instead of a bare loading spinner. Never mutates after createResumeAttempt.
  if (attempt.interstitialLikely) {
    detail = { ...(detail || {}), interstitialLikely: true };
  }
  if (attempt.evidenceSource) {
    detail = { ...(detail || {}), evidenceSrc: String(attempt.evidenceSource) };
  }
  if (attempt.degraded) {
    detail = {
      ...(detail || {}),
      degraded: true,
      degradedReason: String(attempt.degraded.reason || 'readiness_unverified'),
    };
  }
  return {
    schemaVersion: 2,
    generation: attempt.generation,
    revision: Math.max(0, Number(attempt.revision || 0)),
    phase: stalled ? 'slow' : attempt.phase,
    inputReady: Number(attempt.inputReadyAt || 0) > 0,
    inputReadyAt: finiteTime(attempt.inputReadyAt, 0),
    startedAt: attempt.startedAt,
    lastOutputAt: attempt.lastOutputAt,
    enteredAwaitingUser: attempt.enteredAwaitingUser === true,
    awaitingUserMs: Math.max(0, Number(attempt.awaitingUserMs) || 0),
    prompt: clonePrompt(attempt.prompt),
    detail,
    failure: attempt.failure ? {
      reason: String(attempt.failure.reason || ''),
      at: finiteTime(attempt.failure.at, 0),
      evidence: cloneEvidence(attempt.failure.evidence),
    } : null,
  };
}

function legacyResumeFieldsForAttempt(attempt, externalBlock = null) {
  if (!attempt) return null;
  const resumeLoading = [
    RESUME_PHASE.PREPARING,
    RESUME_PHASE.SPAWNING,
    RESUME_PHASE.LOADING,
    RESUME_PHASE.AWAITING_USER,
  ].includes(attempt.phase);
  // Exit-loop quarantine is decided after PTY_EXIT closes a generation, so its schema-v2 phase is
  // already `exited`. Preserve that independent server-owned block in compatibility projections;
  // otherwise a later session-list broadcast can erase the recovery card delivered by the
  // targeted resume-blocked event.
  const lifecycleBlocked = attempt.phase === RESUME_PHASE.BLOCKED;
  const resumeBlocked = lifecycleBlocked || !!externalBlock;
  return {
    resumeLoading,
    resumeLoadingStartedAt: resumeLoading ? finiteTime(attempt.startedAt, 0) : 0,
    resumeBlocked,
    resumeBlockedCode: resumeBlocked
      ? String(externalBlock?.code || (lifecycleBlocked && attempt.failure?.reason) || 'resume_blocked')
      : '',
  };
}

module.exports = {
  RESUME_EVENT,
  RESUME_PHASE,
  createResumeAttempt,
  legacyResumeFieldsForAttempt,
  normalizeGeneration,
  releaseResumeAutoAnswerAttempt,
  reduceResumeAttempt,
  resolveResumeGeneration,
  resumePolicyForAttempt,
  serializeResumeAttempt,
  shouldVacatePrompt,
};
