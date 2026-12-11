const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const completeRestore = require('./03-complete-restore');
// The client-visible
// `resume-input-ready` edge is published from THIS module's ready-composer fact (below), not from a
// bare first-PTY-output phase. The require closes a 29 -> 03 -> 32 -> 28 -> 14 -> 29 loop, so it is
// safe only because the edge is READ by property at call time, never during module evaluation (see
// tests/provider-ready-gate.test.js's load-order probe, and 03-complete-restore.js:7 which already
// pulls 32 into 29's graph).
const resumeLifecycle = require('./32-resume-lifecycle');
const inputReadiness = require('../../lib/input-readiness');

 // Wait 5s of silence after prompt marker

function _providerWaitingInputDetection(session, lastLines) {
  const providerId = session?._providerId || completeRestore._providerIdFromCmd(session?.cmd || '');
  let detector = null;
  try {
    detector = S.getStateDetector(providerId);
  } catch {
    detector = null;
  }
  if (!detector || typeof detector.detectWaitingInput !== 'function') return null;
  try {
    const result = detector.detectWaitingInput(lastLines);
    if (!result) return null;
    if (typeof result === 'string') return { reason: result || 'input' };
    if (typeof result === 'object') return { reason: result.reason || 'input' };
  } catch (e) {
    wsOutbound.recordSessionDiagnostic(session?.id || '', 'provider-waiting-detection-error', {
      providerId,
      error: e && e.message || String(e),
    });
  }
  return null;
}


// Positive "the agent returned to its ready prompt" signal from the provider's
// state detector (e.g. Codex's idle composer with no Working… status line).
// Used to close the active turn so a finished hookless/local-command TUI
// session settles to Idle instead of riding the long open-turn hold. Distinct
// from waiting-input.
//
// This is also
// where the session records `_providerComposerReadyAt` -- the ONE fact the
// provider-ready submission gate reads. `meta` carries the provenance of the
// viewport the detector just judged (a live, non-seed read only).
function _providerTurnFinishedDetection(session, lastLines, meta = {}) {
  const providerId = session?._providerId || completeRestore._providerIdFromCmd(session?.cmd || '');
  let detector = null;
  try {
    detector = S.getStateDetector(providerId);
  } catch {
    detector = null;
  }
  if (!detector || typeof detector.detectTurnFinished !== 'function') return false;
  try {
    const finished = !!detector.detectTurnFinished(lastLines);
    // Gate reconciled with "busy is not a refusal": the stamp answers "has the
    // TUI drawn its own input chrome this generation?", NOT "did the turn end?". A provider that
    // offers the narrower `detectComposerDrawn` predicate is asked for it, because ITS busy veto
    // ("Working … • esc to interrupt") belongs to turn-end detection and is load-bearing there
    // (a live busy Codex would otherwise never earn the stamp — the exact refusal the rule forbids).
    // Providers without it keep the pre-change behaviour (turn-finished alone, as today).
    const drawn = typeof detector.detectComposerDrawn === 'function'
      ? !!detector.detectComposerDrawn(lastLines, meta)
      : finished;
    // The stamp is earned ONLY through a caller that can say where the frame came from
    // (`seedProvenance === 'live'`): a caller with no provenance -- a diagnostic probe, a
    // fixture -- gets the bare detection and records nothing.
    if ((finished || drawn) && String(meta?.seedProvenance || '') === 'live') {
      _markProviderComposerReady(session, { ...meta, providerId, text: lastLines });
    }
    // RETURN stays the turn-end verdict: this value tells idle-notify to CLOSE the active turn,
    // so a busy frame must never be reported as finished here.
    return finished;
  } catch (e) {
    wsOutbound.recordSessionDiagnostic(session?.id || '', 'provider-turn-finished-detection-error', {
      providerId,
      error: e && e.message || String(e),
    });
    return false;
  }
}

// The process generation a ready-composer observation belongs to.
// Launch-plan generations are reserved once per spawn/replacement and stay stable
// for that process's lifetime (server/parts/30-wait-state.js), so a mismatch means
// the session respawned and the observation is stale.
function _providerComposerReadyGeneration(session) {
  const generation = Number(session?._launchPlanGeneration || 0);
  return Number.isInteger(generation) && generation > 0 ? generation : 0;
}

// Has this session shown a ready composer SINCE IT SPAWNED? Returns the
// timestamp, or 0 when it has not (or when the stamp belongs to an earlier process
// generation). Clearing on respawn is by generation: the stamp is honoured only
// while `session._launchPlanGeneration` is the generation that saw the composer, so
// a respawn/restore (which reserves a new generation) reads as "not ready yet".
// The stale fields are dropped on that read, so the object cannot accumulate them.
function _providerComposerReadyAt(session) {
  if (!session) return 0;
  const at = Number(session._providerComposerReadyAt || 0);
  if (!at) return 0;
  if (Number(session._providerComposerReadyGeneration || 0) !== _providerComposerReadyGeneration(session)) {
    delete session._providerComposerReadyAt;
    delete session._providerComposerReadyGeneration;
    return 0;
  }
  return at;
}

// The ONE fact that says
// "THIS CTM process launched the PTY that owns this session, and that launch has not drawn
// its composer yet" -- `session._providerLaunchPendingGeneration`, stamped at the committed-PTY
// spawn boundary (server/parts/30-wait-state.js `_retireResumeGenerationLocalState(session,
// { all: true })`, whose only caller is the session-create commit path).
//
// The ready-composer fact above lives in memory, so a CTM restart loses it. An agent PTY that
// SURVIVED (session-host reattach) or was adopted from a host comes back sitting idle and
// prints nothing new, so it can never earn the fact again: gating it on "no composer yet"
// would refuse every submission to it until the autosend max age, for a process CTM never
// launched. Only a launch stamp arms the gate, and only for the launch that has not yet seen a
// composer; the stamp is IGNORED (never mutated here) once the ready-composer fact for the
// current launch-plan generation exists, and a respawn stamps its own new generation, so the
// gate re-arms for it.
//
// Returns the pending launch generation, or 0 when this submission owes no composer wait.
function _providerLaunchPendingGeneration(session) {
  const pending = Number(session?._providerLaunchPendingGeneration || 0);
  if (!Number.isInteger(pending) || pending <= 0) return 0;
  return _providerComposerReadyAt(session) ? 0 : pending;
}

// Record the first ready-composer / turn-finished detection since this
// process generation started. Fails closed on every amplifier:
//   * only a LIVE, non-seed viewport counts -- content CTM itself seeded (a restored
//     scrollback) is not proof the agent has drawn its own composer;
//   * a codex startup dialog (trust / update / hooks) is a blocking widget, not a
//     ready composer, whatever the provider detector makes of its footer
//     (lib/input-readiness.js detectCodexStartupDialog);
//   * set once per generation (idempotent).
function _markProviderComposerReady(session, meta = {}) {
  if (!session) return false;
  if (_providerComposerReadyAt(session)) return false;
  if (String(meta.seedProvenance || '') !== 'live') return false;
  if (inputReadiness.detectCodexStartupDialog(String(meta.text || '')).kind) return false;
  const generation = _providerComposerReadyGeneration(session);
  session._providerComposerReadyAt = Date.now();
  session._providerComposerReadyGeneration = generation;
  wsOutbound.recordSessionDiagnostic(session.id || '', 'provider-composer-ready', {
    providerId: String(meta.providerId || ''),
    generation,
    source: String(meta.source || 'provider-ready-composer'),
  });
  // THIS fact -- "the CLI drew its own composer" -- is the readiness a
  // FRESH launch reaches; a bare first-PTY-output frame is not (an earlier release was too early and the
  // Enter was lost). Publish the client-visible `resume-input-ready` edge here, from the SAME
  // once-per-generation publisher the resume producer uses (32-resume-lifecycle.js), naming this
  // process generation. Skipped while a resume attempt is live so a resume keeps its own single
  // emission and timing; the shared generation guard makes a double call a no-op.
  if (!resumeLifecycle._resumeLifecycleActive(session)) {
    resumeLifecycle._publishInputReadyEdge(
      session,
      generation,
      String(meta.source || 'provider-ready-composer'),
      Number(session._providerComposerReadyAt),
    );
  }
  return true;
}
// The gate's SECOND
// producer of the ready-composer fact, and the one that can answer the question at the instant it is
// asked.
//
// `_providerTurnFinishedDetection` (above) is fed a HEADLESS VIEWPORT READ, and its only caller is
// the idle-settle pass (lib/idle-notify.js), which fires IDLE_NOTIFY_DELAY_MS (5 s) after the first
// PTY chunk and is deliberately NOT reset by status-only paints. A TUI that painted its composer soon
// after start would otherwise stay `provider_not_ready` with its chrome plainly on
// screen, even though submissions are made as soon as the CLIENT reads the session busy/settled.
//
// This asks the same provider predicate against the session's CURRENT live PTY tail: the bytes the
// PTY most recently wrote, as accumulated by the idle-notify chokepoint (`checkIdleNotify`, the same
// pass that feeds the viewport detector above) on EVERY live chunk. Its provenance is a property of
// the CHANNEL, not a guess about the bytes: restored scrollback is written into the headless mirror
// as a SEED (`{ seed: true }`, lib/headless-term-service) and never through the PTY, and this map row
// is dropped on respawn / attach / park (`cleanIdleNotify`, server/parts/30-wait-state.js), so it
// cannot carry a previous process generation's paint.
//
// No recency window, no timer, no `_ptySpawnedAt`: "the TUI has drawn its chrome" is an existence
// fact about what this PTY has already written, so it needs none of them. Providers with no
// `detectComposerDrawn` are not asked at all -- the gate keeps today's behaviour for them. Fails
// closed on every amplifier: an empty tail, a detector that throws, or a tail that is not drawn all
// leave the session refused, and the stamp itself still goes through `_markProviderComposerReady`
// (live provenance required, startup dialogs vetoed, once per process generation).
function _providerComposerDrawnNow(session) {
  if (!session) return false;
  // `_providerComposerReadyAt` also drops a stamp left by an earlier process generation, so this
  // read is generation-correct before the tail is even consulted.
  if (_providerComposerReadyAt(session)) return false;
  const st = S.idleNotifyState && typeof S.idleNotifyState.get === 'function'
    ? S.idleNotifyState.get(session.id)
    : null;
  const text = st && typeof st.buf === 'string' ? st.buf : '';
  if (!text) return false;
  const providerId = session._providerId || completeRestore._providerIdFromCmd(session.cmd || '');
  let detector = null;
  try {
    detector = S.getStateDetector(providerId);
  } catch {
    detector = null;
  }
  if (!detector || typeof detector.detectComposerDrawn !== 'function') return false;
  let drawn = false;
  try {
    drawn = !!detector.detectComposerDrawn(text, { seedProvenance: 'live' });
  } catch (e) {
    wsOutbound.recordSessionDiagnostic(session.id || '', 'provider-composer-drawn-detection-error', {
      providerId,
      error: e && e.message || String(e),
    });
    return false;
  }
  if (!drawn) return false;
  return _markProviderComposerReady(session, { seedProvenance: 'live', providerId, text, source: 'submit-gate' });
}

// The RAW "is this session's own composer on its live
// tail right now?" read — the non-stamping sibling of `_providerComposerDrawnNow` above.
//
// `_providerComposerDrawnNow` cannot answer this question for a RE-DRIVE: its first line returns false
// once `_providerComposerReadyAt` is set, and a queued/blocked row is re-driven precisely BECAUSE that
// fact has since been earned. Here the question is asked with no stamp, no side effect and no
// memory: `true` = the provider's own predicate sees its composer in the current tail; `false` = the
// provider publishes the predicate and the tail is not a composer (a full-screen panel, dialog or menu
// replaced it); `null` = this provider publishes no `detectComposerDrawn` at all, so CTM has no reader
// and the caller must keep its pre-existing behaviour rather than block the provider forever.
function _providerComposerOnTailNow(session) {
  if (!session) return null;
  const st = S.idleNotifyState && typeof S.idleNotifyState.get === 'function'
    ? S.idleNotifyState.get(session.id)
    : null;
  const text = st && typeof st.buf === 'string' ? st.buf : '';
  if (!text) return null; // no live tail yet: nothing to judge, never a refusal on its own
  const providerId = session._providerId || completeRestore._providerIdFromCmd(session.cmd || '');
  let detector = null;
  try {
    detector = S.getStateDetector(providerId);
  } catch {
    detector = null;
  }
  if (!detector || typeof detector.detectComposerDrawn !== 'function') return null;
  try {
    return !!detector.detectComposerDrawn(text, { seedProvenance: 'live' });
  } catch (e) {
    wsOutbound.recordSessionDiagnostic(session.id || '', 'provider-composer-on-tail-detection-error', {
      providerId,
      error: e && e.message || String(e),
    });
    return null; // REPORT: a throwing detector must never turn into a refusal
  }
}

// The send gate's
// blocking-prompt read — the sibling of `_providerComposerDrawnNow` above.
//
// `_providerComposerDrawnNow` answers "has the TUI drawn its input chrome?". A codex hooks / trust /
// update menu REPLACES the composer, so that answer stays FALSE for as long as the menu is up and the
// launch stamp never clears (the phone's "still starting" refusal never resolved, and the
// truthful `session_waiting_for_approval` below it was unreachable). This asks the other half: "is the
// live screen a blocking prompt the OWNER must answer?".
//
// Source: the SAME live PTY tail the idle-notify chokepoint (`checkIdleNotify`) appends every chunk
// to — the identical bytes `_providerComposerDrawnNow` reads, live — so the gate opens no second
// viewport reader. (The headless MIRROR read the codex update-dialog auto-skip uses is a worker
// round-trip and is async; this gate is synchronous, so the PTY tail is its source.)
//
// It is a RECOGNIZER, not an actor: nothing here answers, trusts or skips a menu. Fails closed
// to null on an empty tail or a throwing detector, so the caller's existing `provider_not_ready`
// answer stands.
// @returns {null | { reason: 'approval'|'choice'|'plan'|'dialog', kind: string, message: string }}
const PROVIDER_BLOCKING_PROMPT_REASONS = new Set(['approval', 'choice', 'plan', 'dialog']);
const PROVIDER_BLOCKING_PROMPT_MESSAGES = Object.freeze({
  hooks: 'Codex is asking you to review its hooks. Open the session and choose an option, then send again.',
  trust: 'Codex is asking whether to trust this folder. Open the session and answer it, then send again.',
  update: 'Codex is offering an update. Open the session and choose, then send again.',
});

// STALENESS. The tail is a rolling ~4 KB window, so trust/update PROSE
// the owner answered minutes ago is still in it and `inputReadiness.detectCodexStartupDialog` keeps
// naming it. Answering the gate with the non-retryable `session_waiting_for_approval` for that
// scrollback would strand every later send on a prompt that is not on screen (the same shape, one
// screen later), so a trust/update match is dated against the LIVE screen:
//   counts ⟺ the prose is on the frame the terminal last painted, and no codex composer follows it.
//   * "the last painted frame" = the tail after the last full-screen erase / alt-screen entry. A
//     screen reset wipes everything above it, so prose that is not in that suffix was repainted away
//     (codex repaints its whole frame with `ESC[2J`, or re-enters the alternate screen on resume).
//   * "a codex composer follows it" = a prompt row that is NOT numbered menu chrome, with a model/cwd
//     footer row under it — the same exclusion `hasLaterLiveComposer` (workers/state-detectors/
//     codex.js:544) makes, so the option rows + footer a DIALOG paints under itself are not mistaken
//     for a composer, and kept local because that detector exports its widget parse, not this
//     position question.
// Both questions are asked of the shipped recognizer (`inputReadiness.detectCodexStartupDialog`),
// never of a second copy of the prose patterns. The `hooks` menu needs none of this: it carries its
// own parse + staleness verdict (isStaleCodexHookReview) and is decided first inside that recognizer.
const CODEX_FRAME_RESET_RE = /\x1b\[(?:2J|3J)|\x1b\[\?(?:1049|1047|47)h/g;
const CODEX_FRAME_ROW_BREAK_RE = /\r\n?|\n|\x1b\[[0-9]+;[0-9]+[Hf]|\x1b\[[0-9]+[ABCD]/g;
const CODEX_FRAME_ANSI_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<=>]*[a-zA-Z]|\x1b\[[0-9;?]*[ -/]+[@-~]|\x1b[@-Z\\-_]/g;
const CODEX_COMPOSER_PROMPT_ROW_RE = /^(?:›|❯|>)\s*(?:\S.*)?$/;
const CODEX_NUMBERED_OPTION_ROW_RE = /^[›❯▶▸◉○>]\s*\d{1,2}[.)]\s+\S/;
const CODEX_MODEL_FOOTER_ROW_RE = /^(?:gpt|claude|codex|gemini|deepseek|kimi|moonshot|qwen|llama|mistral)[\w.+-]*(?:\s+[\w.+-]+){0,8}\s+[·-]\s+(?:~|\/|\.\.?\/)/i;

/** The suffix the terminal painted last: everything after the last full-screen erase / alt entry. */
function _codexLastFrameTail(text) {
  CODEX_FRAME_RESET_RE.lastIndex = 0;
  let at = -1;
  for (let match; (match = CODEX_FRAME_RESET_RE.exec(text)); ) at = match.index + match[0].length;
  return at < 0 ? text : text.slice(at);
}

/** The frame's ROWS: the break points `printableLines` uses (newlines and cursor-address moves),
 *  inlined because this read is sliced and run without module scope by tests/provider-ready-gate. */
function _codexFrameRows(text) {
  return String(text || '')
    .replace(CODEX_FRAME_ROW_BREAK_RE, '\n')
    .replace(CODEX_FRAME_ANSI_RE, '')
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map((row) => row.trim())
    .filter(Boolean);
}

/** True when a genuine codex composer (prompt row + model footer row) is painted below `fromIndex`. */
function _codexComposerFollows(rows, fromIndex) {
  const tail = rows.slice(fromIndex + 1);
  for (let i = 0; i < tail.length - 1; i += 1) {
    if (CODEX_NUMBERED_OPTION_ROW_RE.test(tail[i])) continue;
    if (!CODEX_COMPOSER_PROMPT_ROW_RE.test(tail[i])) continue;
    if (tail.slice(i + 1).some((row) => CODEX_MODEL_FOOTER_ROW_RE.test(row))) return true;
  }
  return false;
}

/** True when a trust/update match is on the live screen rather than scrollback (see the STALENESS note above). */
function _codexDialogProseIsLive(kind, text) {
  const rows = _codexFrameRows(_codexLastFrameTail(String(text || '')));
  if (!rows.length) return false;
  // The prose's LAST row: the largest index whose own suffix this recognizer still names `kind`.
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (inputReadiness.detectCodexStartupDialog(rows.slice(i).join('\n')).kind !== kind) continue;
    return i === rows.length - 1 || !_codexComposerFollows(rows, i);
  }
  return false; // not on the frame the terminal last painted: scrollback, not a prompt
}

function _providerBlockingPromptMessage(kind) {
  return PROVIDER_BLOCKING_PROMPT_MESSAGES[String(kind || '')]
    || 'This session is waiting for an approval or choice. Respond to that prompt before sending a new message.';
}

function _providerBlockingPromptNow(session) {
  if (!session) return null;
  const st = S.idleNotifyState && typeof S.idleNotifyState.get === 'function'
    ? S.idleNotifyState.get(session.id)
    : null;
  const text = st && typeof st.buf === 'string' ? st.buf : '';
  if (!text || !text.trim()) return null;
  const providerId = session._providerId || completeRestore._providerIdFromCmd(session.cmd || '');
  // 1. The startup dialog (hooks / trust / update) is named FIRST: codex paints its own model footer
  //    underneath the menu, so the generic widget detector alone cannot say WHICH widget is up.
  let dialogKind = '';
  try {
    dialogKind = String(inputReadiness.detectCodexStartupDialog(text).kind || '');
  } catch (e) {
    dialogKind = '';
    wsOutbound.recordSessionDiagnostic(session.id || '', 'provider-prompt-detection-error', {
      providerId, detector: 'detectCodexStartupDialog', error: e && e.message || String(e),
    });
  }
  // 1b. STALENESS: `trust`/`update` are the two prose-only kinds, and prose is sticky in a rolling tail.
  //     Ask the staleness question before believing the match; `hooks` decides its own (the
  //     recognizer's isStaleCodexHookReview) and is already excluded when it is scrollback.
  if ((dialogKind === 'trust' || dialogKind === 'update')
      && typeof _codexDialogProseIsLive === 'function'
      && !_codexDialogProseIsLive(dialogKind, text)) {
    dialogKind = '';
  }
  // 2. The provider's own blocking-widget detector (approval / choice / plan).
  let reason = '';
  let kind = '';
  try {
    const detector = S.getStateDetector(providerId);
    const waiting = detector && typeof detector.detectWaitingInput === 'function'
      ? detector.detectWaitingInput(text) : null;
    if (typeof waiting === 'string') reason = waiting;
    else if (waiting && typeof waiting === 'object') { reason = String(waiting.reason || ''); kind = String(waiting.kind || ''); }
  } catch (e) {
    reason = '';
    wsOutbound.recordSessionDiagnostic(session.id || '', 'provider-prompt-detection-error', {
      providerId, detector: 'detectWaitingInput', error: e && e.message || String(e),
    });
  }
  // Only the blocking verdicts count: an idle-composer 'input'/'finished' is not a prompt the owner
  // must answer, so it must not turn a transient refusal into a non-retryable one.
  if (!PROVIDER_BLOCKING_PROMPT_REASONS.has(reason)) reason = '';
  if (!reason && !dialogKind) return null;
  const resolvedKind = dialogKind || kind;
  return { reason: reason || 'dialog', kind: resolvedKind, message: _providerBlockingPromptMessage(resolvedKind) };
}

exports._providerWaitingInputDetection = _providerWaitingInputDetection;
exports._providerBlockingPromptNow = _providerBlockingPromptNow;
exports._providerTurnFinishedDetection = _providerTurnFinishedDetection;
exports._providerComposerDrawnNow = _providerComposerDrawnNow;
exports._providerComposerOnTailNow = _providerComposerOnTailNow;
exports._providerComposerReadyGeneration = _providerComposerReadyGeneration;
exports._providerComposerReadyAt = _providerComposerReadyAt;
exports._providerLaunchPendingGeneration = _providerLaunchPendingGeneration;
exports._markProviderComposerReady = _markProviderComposerReady;
