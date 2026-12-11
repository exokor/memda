'use strict';

// The three SCREEN input envelopes — `session.screen_keys`, `session.screen_text` and
// `session.screen_click`.
//
// The phone answers a terminal screen it just READ with real keys, pasted text or a tap on a cell,
// under exactly the authority of typing today and never against a screen it did not see. The whole
// vocabulary is closed (lib/screen-keys.js), the write is the same authenticated `handleInput` byte
// path the sibling `session.submit_input` / `session.prompt_history` handlers use, and the envelope is
// refused unless it is not working, its `seen_validator` still matches the live screen AND
// it is not a second envelope minted from the screen the last accepted input already answered before
// the phone saw that input's ack (the `input_seq`/`after_input_seq` rule).
//
// The precondition is now
// the WEAK VALIDATOR (the screen class, plus the prompt rows and highlight for a menu), not the
// viewport fingerprint — churn outside a menu (spinners, timers, footers, the update banner) no longer
// refuses a tap for the wrong reason. `seen_fingerprint` is still ACCEPTED and IGNORED for one release.
// Close (`intent:'close'`) is decided by the server from the live class and never consults the
// validator at all: ready → no write, working → no write, anything else → exactly one Esc.
//
// The live class is computed with the SESSION'S OWN `agentRequiresReadyPrompt`
// (the `_remoteTerminalRequiresReadyPrompt` deps seam), the same per-session rule the tail path uses —
// a hard-coded `true` here made the server's live validator disagree with the frame the phone had read
// on any non-ready-prompt transport (memda/ACP), so every tap was refused `screen_changed`.
//
// Deliberately NOT on this path (the point of the feature): the composer-ready gate and the
// submission ladder. A screen input answers a MENU, not the composer, so `_remoteTerminalSubmissionBlocker`
// is asked only for the ownership verdicts it also gives the send gate (lead-model switch, liveness,
// input-in-flight) and never for its provider/composer readiness.
//
// Nothing here matches a command name, a provider name or a screen phrase: a key is a NAME from the
// fixed table, text and click coordinates are data, and the refusals that decide whether the write
// happens are the live screen class + weak validator, the terminal's own mouse mode and the interrupt
// rules. A lint enforces that mechanically (tests/screen-wire-generic.test.js scans this file).

const S = require('./remote-sessions/state');
const { getSession } = require('../../server-state');
const screenKeysLib = require('../screen-keys');
const screenWire = require('../terminal-screen-wire');
// The ONE pure predicate the borrow envelope shares with the borrow module — the
// phone-width column rule (40..100). The borrow INSTANCE is never imported here; it arrives through
// `S._deps.geometryBorrow` (see `_borrowApi`), so lib/ still imports no server/ and one composition
// site owns the wiring.
const { isPhoneCols } = require('../session-geometry-borrow');
const stateDetectors = require('../../workers/state-detectors');
const agentCapabilities = require('../agent-capabilities');
const remoteCommandStore = require('../remote-command-store');
const envFlags = require('../env-flags');

const SCREEN_READ_TIMEOUT_MS = 1000;
const PHONE_PROMPT_INTERRUPT_REPEAT_MS = screenKeysLib.PHONE_PROMPT_INTERRUPT_REPEAT_MS;
const INTERRUPT_KEY = 'interrupt';
// The one Close intent the server decides itself. Its `keys` must be EXACTLY this list.
const CLOSE_INTENT = 'close';
const CLOSE_KEYS = Object.freeze(['esc']);
// Step 5b (REVISED — the first revision refused too much): per session, the SCREEN the
// LAST ACCEPTED input was written against (its WEAK VALIDATOR) and a monotonic `input_seq`
// counting every WRITTEN input of the three kinds.
//
// The first revision refused ANY later input whose `seen_fingerprint` equalled the last-written one
// until the screen changed. That is wrong for a legitimate next input that does not repaint: a `down`
// at the bottom of a menu, a key the CLI ignores, and above all a Close on an unchanged screen
// → "Still open" → Interrupt. Those are deliberate next inputs, not two envelopes minted from one
// frame, and refusing them left the phone stuck on that frame forever.
//
// The guard therefore stops two envelopes minted from the SAME screen BEFORE the phone saw the first
// one's ack: the envelope may name the ack it is answering (`after_input_seq`), and a same-validator
// envelope that has NOT seen that ack is refused `screen_input_repeat`. A changed screen is always fine
// and never needs a seq. Close is EXEMPT from the guard (it returns before step 5e): its weak
// `seen_validator` rides along as ADVISORY evidence of the frame the phone read and is never compared
// here — the live CLASS alone decides it (see the Close branch).
//
// Bounded FIFO: a long-lived process keeps at most this many rows, evicting the oldest-inserted once a
// NEW session crosses the cap. A session-gone path is deliberately NOT a cleanup point: a
// single `session_not_found` can be a transient lookup miss, and dropping the row mid-flight would let
// a same-frame replay through — so the FIFO is the ONE cleanup (there is no server-side session-destroy
// hook reachable from lib/ anyway: the tail maps are cleared in server/parts/08-get-headless.js, which
// this module may not import).
const MAX_TRACKED_SESSIONS = 500;
const _lastWritten = new Map(); // sessionId -> { validator: string, seq: number }
// The last accepted `interrupt` per session, as the handler clock's millisecond stamp.
const _lastInterruptAt = new Map();
// Step 3: the SCREEN path's OWN per-session in-flight marker, one session id per
// screen input currently being delivered. The submit ladder's `session._remoteTerminalSubmissionInFlight`
// cannot serve here: the ownership blocker above is its only reader, the submit path is its only setter,
// and a screen input is deliberately OFF the composer/submit ladder — a key tap must never block a
// prompt, nor the reverse. This marker is armed SYNCHRONOUSLY (the check and the `add` below have no
// `await` between them, so two envelopes for one session dispatched together cannot both pass) and
// released in a `finally` on EVERY exit — refusal, throw or success. Per session, so two sessions still
// run at once; the submit path does not consult it.
const _inFlight = new Set();

function _deps() {
  return S._deps || {};
}

// ── the three seams to the outside world ───────────────────────────────────────────────────────
// Every one arrives through the SAME `S._deps` table every other server-provided function on this
// path uses: `server/init/14.js` composes them in its one `remoteSessionsApi.configure({...})` call,
// and lib/ never imports server/ (lint/dependency-rules.json: the layer ladder is lib/kernel -> lib ->
// server -> server.js). The two server seams are late-bound lambdas, so a test or another composition
// may replace either module export and the deps table still resolves the live one.
//
// The session lookup falls back to server-state.js's own accessor — the ONE sanctioned reader of the
// session map (lint/session-access.config.json), never a raw `sessions.get`.
//
// With no `_getHeadlessScreen` the read is null, which the caller refuses as `screen_unavailable`: a
// screen this process could not read is never typed into.
function _seam(name) {
  const fn = _deps()[name];
  return typeof fn === 'function' ? fn : null;
}

function _sessionOf(sessionId) {
  return (_seam('getSession') || getSession)(sessionId);
}

function _readScreen(sessionId) {
  const read = _seam('_getHeadlessScreen');
  return read ? read(sessionId, SCREEN_READ_TIMEOUT_MS) : null;
}

function _scheduleFlush(sessionId, delayMs) {
  const flush = _seam('_scheduleTerminalTailFlush');
  if (!flush) return undefined;
  try {
    return flush(sessionId, delayMs);
  } catch {
    return undefined; /* expected: a flush implementation that throws must not fail an input already written to the terminal */
  }
}

// Any accepted screen input schedules an immediate tail flush, so the phone's next frame is the
// screen AFTER its key, not the one it already has.
function _flushSoon(sessionId) {
  _scheduleFlush(sessionId, 0);
}

// The registry row for this envelope, so the redaction policy travels with the TYPE and never with a
// `switch (message.type)` at a storage call site. Read defensively: the handler is exercised in
// bare test harnesses that supply neither the protocol nor a body.
function _registryEntry(message) {
  const protocol = _deps().remoteRelayProtocol;
  const type = message && message.type;
  if (!protocol || !type) return null;
  return protocol.MESSAGE_REGISTRY[type] || null;
}

// The same authenticated write path the sibling handlers use: `S.handleInput` is the one PTY byte
// sink, reached through the terminal-target seam so a replaced/dead target refuses the write instead
// of typing into the wrong process. A harness without the seam writes through `S.handleInput` itself.
async function _writeRemoteInput(req, sessionId, data) {
  const deps = _deps();
  const target = deps.remoteTerminalTarget;
  if (!target || typeof target.writeRemoteTerminalInput !== 'function') {
    S.handleInput({ auth: req && req.ctmAuth }, { id: sessionId, data }, { authenticatedRemote: true });
    return { ok: true };
  }
  const captured = target.captureRemoteTerminalTarget(sessionId, _sessionOf(sessionId), _sessionOf, deps._terminalProcessGeneration);
  const result = await target.writeRemoteTerminalInput({
    handleInput: S.handleInput,
    request: { auth: req && req.ctmAuth },
    message: { id: sessionId, data },
    isTerminalTargetCurrent: captured.isCurrent,
  });
  return result && result.ok === false ? result : { ok: true };
}

function _diagnostic(receipt) {
  return { source: 'remote-api', ...receipt };
}

// ── The server's OWN live-screen classification ────────────────────────────────────────
// The class and the weak validator are computed over the snapshot this handler just read, with the
// SAME `buildScreenWire` the styled tail frame uses, so a phone's `seen_validator` and the server's
// live one are the same kind of value. The provider is resolved from the session (its `_providerId`,
// else the same command → provider derivation the rest of the server uses), and the detector comes
// from the shared registry — never a name, command or phrase matched here (a lint scans this file).
function _providerIdOf(session) {
  const direct = session && session._providerId;
  if (direct) return String(direct);
  const cmd = String((session && session.cmd) || '');
  if (!cmd) return '';
  const derive = _seam('_providerIdFromCmd');
  if (typeof derive === 'function') {
    try { const id = derive(cmd); if (id) return String(id); } catch { /* expected: fall through to the registry's own agent detection */ }
  }
  try { return String(agentCapabilities.detectAgentType(cmd) || ''); } catch { return ''; }
}

function _detectorFor(session) {
  const seam = _seam('getStateDetector');
  const get = typeof seam === 'function' ? seam : stateDetectors.getStateDetector;
  try { return get(_providerIdOf(session)) || null; } catch { return null; }
}

// Whether THIS session runs an agent that needs the ready-prompt
// contract — the same per-session question the tail path asks (`server/parts/28-terminal-tail.js`
// `_screenWireOptions` → `recordRuntime._remoteTerminalRequiresReadyPrompt`). It arrives as a deps
// seam because lib/ may not import server/. It MUST agree with the tail path: the phone's
// `seen_validator` is read off a tail frame, so a hard-coded `true` here would classify an ACP/memda
// session as a real class while its frames say `unknown:<fp>`, and every tap would be refused
// `screen_changed` for a mismatch that can never resolve.
//
// A harness with no seam (the unit tests) falls back to `true`, which is what this path hard-coded
// before the fix, so those cases keep their behaviour. An unreadable session becomes `false`, exactly
// as the tail path's own catch does.
function _requiresReadyPrompt(session) {
  const seam = _seam('_remoteTerminalRequiresReadyPrompt');
  if (!seam) return true; /* expected: no seam (a bare test harness) keeps the earlier behaviour */
  try {
    return seam(session) === true;
  } catch {
    return false; /* expected: an unreadable session is not a ready-prompt agent (the tail path's own disposition) */
  }
}

// `{ screenClass, validator }` for the live snapshot, or the safe `unknown` pair when the wire cannot
// be built. A detector that publishes no composer predicate (the base detector, a plain shell) yields
// `unknown`, exactly as the tail path does — never a guess.
function _classifyLiveScreen(sessionId, session, screen) {
  try {
    const wire = screenWire.buildScreenWire(screen, {
      detector: _detectorFor(session),
      agentRequiresReadyPrompt: _requiresReadyPrompt(session),
      sessionId,
    });
    if (!wire) return { screenClass: 'unknown', validator: 'unknown' };
    return { screenClass: wire.interactive.screenClass, validator: wire.validator };
  } catch {
    return { screenClass: 'unknown', validator: 'unknown' };
  }
}

// Is this envelope the Close intent, and does it carry exactly the one key Close means?
function _isCloseIntent(body) {
  if (!body || body.intent !== CLOSE_INTENT) return false;
  const keys = body.keys;
  return Array.isArray(keys) && keys.length === CLOSE_KEYS.length
    && keys.every((key, index) => key === CLOSE_KEYS[index]);
}

// The escalation marker the card puts on an AUTOMATIC Close Esc — its ordinal
// (2 or 3 for a layered panel). A first-tap Close has no marker, so anything absent/non-positive reads 0.
function _closeEscalation(body) {
  const raw = Number(body && body.escalation);
  return Number.isInteger(raw) && raw > 0 ? raw : 0;
}

// One `screen_input_refused` record per refusal, carrying BOTH validators and the live class —
// never any screen text.
function _recordRefusal(sessionId, { code, escalation, seenValidator, liveValidator, liveClass, kind, intent }) {
  const record = _seam('recordSessionDiagnostic');
  if (typeof record !== 'function') return;
  try {
    record(sessionId, 'screen_input_refused', _diagnostic({
      code: String(code || ''),
      // The escalation ordinal is the ONE field that tells an escalated Close
      // refusal apart from a plain `screen_changed`; it is present only when the envelope carried a
      // positive `escalation`, so every other refusal's record is byte-identical to before.
      ...(Number.isInteger(escalation) && escalation > 0 ? { escalation } : {}),
      seenValidator: seenValidator == null ? null : String(seenValidator),
      liveValidator: liveValidator == null ? null : String(liveValidator),
      liveClass: liveClass == null ? null : String(liveClass),
      kind: String(kind || ''),
      intent: intent == null ? null : String(intent),
    }));
  } catch { /* expected: a diagnostic write must never affect the refusal it is reporting */ }
}

// A key must never reach a running turn. Nothing was typed, and the phone's one action is to wait.
function _agentWorkingRefusal() {
  return {
    ok: false,
    error: 'agent_working',
    retryable: false,
    effect: 'none',
    message: 'The agent is working, so nothing was sent.',
  };
}

// The phone sent an input before it held a screen frame, so it has no validator to prove the
// screen it acted on. The client never sends this (defence in depth); nothing was typed.
function _screenUnseenRefusal() {
  return {
    ok: false,
    error: 'screen_unseen',
    retryable: false,
    effect: 'none',
    message: "The phone hasn't read this screen yet. Wait a moment and try again.",
  };
}

// The Close outcomes that write nothing. Close always SETTLES: the card hides and the phone
// shows one plain sentence, never the refusal copy.
function _closeSettled(outcome) {
  return {
    ok: true,
    delivered: true,
    outcome,
    input_effect: 'none',
    effect: 'none',
    keys: CLOSE_KEYS.slice(),
  };
}

// The handler's clock: an injected `S._deps.now` in tests, `Date.now` in production (the same seam
// the ownership blocker call already reads its `Date.now()`, so a test can drive the interrupt repeat
// window with no timers).
function _now(deps) {
  return typeof deps.now === 'function' ? Number(deps.now()) : Date.now();
}

// The closed-vocabulary refusal, shared by the encoder and the interrupt gate so both name
// the same code, the same copy and the same 0-byte effect.
function _invalidKeyRefusal(key) {
  return {
    ok: false,
    error: 'invalid_screen_key',
    key: String(key == null ? '' : key),
    retryable: false,
    effect: 'none',
    message: 'That key is not one CTM can send to a terminal.',
  };
}

// Step 5a: the screen moved out from under the tap. Nothing is written and the phone is handed a
// fresh frame.
function _screenChangedRefusal() {
  return {
    ok: false,
    error: 'screen_changed',
    retryable: false,
    effect: 'none',
    message: 'The screen changed before your key arrived. Look again and retry.',
  };
}

// Step 5b: the phone is answering the frame its last input already answered AND has not yet seen
// that input's ack. Deliberately NOT `screen_changed`: the screen did NOT change, so the copy must not
// claim it did — the phone waits for the ack and taps again.
//
// `_screenInput` adds `input_seq` (the last WRITTEN seq, `_currentSeq`) to EVERY result, this
// refusal included, so a phone that lost its ack (a re-open that dropped it, a page reload, a second
// phone) receives the seq it must echo and its next deliberate tap is written. Nothing here writes, and
// nothing auto-resends the refused frame — the owner's next tap is the retry.
function _screenInputRepeatRefusal() {
  return {
    ok: false,
    error: 'screen_input_repeat',
    retryable: false,
    effect: 'none',
    message: 'Your last tap is still being answered. Wait for the screen to update, then tap again.',
  };
}

function _isLoneInterrupt(keys) {
  return Array.isArray(keys) && keys.length === 1 && keys[0] === INTERRUPT_KEY;
}

// Step 3: a second envelope for a session whose first screen input has not settled
// yet. Deliberately the SAME code and copy the submit path returns (server/parts/14-record-runtime.js),
// so the phone classifies a screen input's in-flight refusal exactly like a prompt's — retryable, and
// nothing was typed (`effect: 'none'`).
function _sessionInputInFlightRefusal() {
  return {
    ok: false,
    error: 'session_input_in_flight',
    retryable: true,
    effect: 'none',
    message: 'Another prompt is already being delivered to this session.',
  };
}

// The interrupt rules. `interrupt` is the one control chord the phone may send, and only
// as a LONE key, only while the switch is on, and never twice inside PHONE_PROMPT_INTERRUPT_REPEAT_MS.
// Returns a refusal object, or null when the lone interrupt may be written.
function _interruptRefusal(sessionId, keys, deps, now) {
  if (!Array.isArray(keys) || !keys.includes(INTERRUPT_KEY)) return null;
  if (!_isLoneInterrupt(keys)) return _invalidKeyRefusal(INTERRUPT_KEY);
  if (envFlags.boolFlag('CTM_PHONE_PROMPT_INTERRUPT_ENABLED', true) !== true) return _invalidKeyRefusal(INTERRUPT_KEY);
  const last = _lastInterruptAt.get(sessionId);
  if (last !== undefined && now - last < PHONE_PROMPT_INTERRUPT_REPEAT_MS) {
    return {
      ok: false,
      error: 'interrupt_repeat_refused',
      retryable: false,
      effect: 'none',
      message: 'A second interrupt was refused — a repeated Ctrl-C can quit the CLI.',
    };
  }
  return null;
}

// Step 6: a click is only sent when the mirror reports SGR mouse tracking, and only for a
// cell inside the viewport the handler just read. Refusal order: the terminal's own mouse
// support first (`mouse_unavailable`, retryable), then the request's own coordinates.
function _clickRefusal(screen, body) {
  const mouse = (screen.modes && screen.modes.mouse) || {};
  if (mouse.encoding !== 'sgr' || !mouse.tracking || mouse.tracking === 'none') {
    return {
      ok: false,
      error: 'mouse_unavailable',
      retryable: true,
      effect: 'none',
      message: 'This terminal is not reporting mouse input. Use the key bar.',
    };
  }
  const encoded = screenKeysLib.encodeScreenClick(body.row, body.col);
  if (typeof encoded !== 'string' || !(body.row < screen.rows) || !(body.col < screen.cols)) {
    return {
      ok: false,
      error: 'invalid_screen_click',
      retryable: false,
      effect: 'none',
      message: 'That tap is not on the screen CTM can see. Look again and retry.',
    };
  }
  return null;
}

// Step 5b: the session's current `input_seq` — the count of WRITTEN inputs of the three kinds.
// 0 for a session that has never had one written, which is also the value an envelope that has seen no
// ack compares against. Kept in the SAME row as the validator so the two can never drift apart.
function _currentSeq(sessionId) {
  const entry = _lastWritten.get(sessionId);
  return entry ? entry.seq : 0;
}

// Step 5b: does this envelope name the ack of the frame it is answering? An envelope that has seen
// no ack (`after_input_seq` absent, null or `''`) counts as "not seen" — which is exactly what makes a
// same-frame second envelope refuse. `afterInputSeq` is accepted as the same field name in a camelCase
// body; the value is compared numerically so `'3'` and `3` are the same ack.
function _answersSeq(body, seq) {
  if (!body) return false;
  const acked = body.after_input_seq !== undefined ? body.after_input_seq : body.afterInputSeq;
  if (acked === undefined || acked === null || acked === '') return false;
  const n = Number(acked);
  return Number.isFinite(n) && n === seq;
}

// Step 5b: remember the screen the accepted input answered — its WEAK validator —
// AND advance its `input_seq`. Bounded FIFO — evict the oldest row once the cap is reached.
function _rememberWrittenInput(sessionId, validator) {
  if (!_lastWritten.has(sessionId) && _lastWritten.size >= MAX_TRACKED_SESSIONS) {
    const oldest = _lastWritten.keys().next().value;
    _lastWritten.delete(oldest);
  }
  _lastWritten.set(sessionId, {
    validator: String(validator == null ? '' : validator),
    seq: _currentSeq(sessionId) + 1,
  });
}

// The explicit one-id drop seam (exported for tests / a future destroy hook). NOT called on
// `session_not_found` any more — a transient lookup miss must not clear a guard mid-flight.
function _forgetSession(sessionId) {
  _lastWritten.delete(sessionId);
  _lastInterruptAt.delete(sessionId);
}

/**
 * The shared entry of all three envelopes.
 *
 * @param {object} req                        the HTTP request carrying `ctmAuth`
 * @param {string} sessionId
 * @param {object} body                       `{ keys, intent? }` / `{ text, enter }` / `{ row, col }`,
 *                                            plus `seen_validator` and the optional `after_input_seq`
 * @param {object} message                    the relay envelope (its `type` selects the redaction policy)
 * @param {'keys'|'text'|'click'} kind
 */
async function _screenInputInner(req, sessionId, body = {}, message = {}, kind) {
  const deps = _deps();
  const session = _sessionOf(sessionId);
  if (!session) {
    // A single `session_not_found` does NOT drop the guards (no `_forgetSession` here). The
    // lookup can miss transiently (a session mid-rebuild), and clearing a row mid-flight would let a
    // same-frame replay through; the bounded FIFO in `_rememberWrittenInput` is the one cleanup.
    return { ok: false, error: 'session_not_found' };
  }
  const now = _now(deps);
  // (1)-(3) ownership: the send gate owns these verdicts, so ask IT — with the composer-ready gate
  // switched off, which is exactly what a screen input is exempt from.
  if (typeof deps._remoteTerminalSubmissionBlocker === 'function') {
    const blocker = deps._remoteTerminalSubmissionBlocker(sessionId, session, now, { screenInput: true });
    if (blocker) return blocker;
  }
  // (3) the screen path's own serialization. A second envelope for this session is refused
  // HERE — before it reads the screen — so two envelopes that arrive together cannot both write. Armed
  // and released around `_screenInputAdmitted`; see `_inFlight` for why the submit flag is not reused.
  if (_inFlight.has(sessionId)) return _sessionInputInFlightRefusal();
  _inFlight.add(sessionId);
  try {
    return await _screenInputAdmitted(req, sessionId, session, body, message, kind, now);
  } finally {
    _inFlight.delete(sessionId);
  }
}

/**
 * Steps 4-7 for ONE admitted screen input: read the viewport, run the stale-screen and
 * last-written guards, encode and write, then arm the guards and push the next frame. Reached only
 * through `_screenInputInner`, which holds the per-session in-flight marker around it.
 */
async function _screenInputAdmitted(req, sessionId, session, body, message, kind, now) {
  const deps = _deps();
  // (4) the viewport.
  let screen = null;
  try {
    screen = await _readScreen(sessionId);
  } catch {
    screen = null; /* expected: an unreadable screen is the `screen_unavailable` refusal below, never a thrown handler */
  }
  if (!screen || typeof screen !== 'object') {
    _recordRefusal(sessionId, {
      code: 'screen_unavailable',
      seenValidator: _seenValidator(body),
      liveValidator: null,
      liveClass: null,
      kind,
      intent: body.intent,
    });
    return {
      ok: false,
      error: 'screen_unavailable',
      retryable: true,
      effect: 'none',
      message: 'CTM could not read the screen yet. Retrying.',
    };
  }
  // (4b) Classify the LIVE screen. The class decides Close and gates every guarded key.
  const live = _classifyLiveScreen(sessionId, session, screen);
  const seenValidator = _seenValidator(body);
  // (5) Close: the server decides from the live class and NEVER consults the weak validator
  // (that is exactly the guard that refused three Closes on a churning screen). Ready or working →
  // write nothing and settle; anything else → exactly one Esc.
  if (_isCloseIntent(body)) {
    if (live.screenClass === 'ready') return _closeSettled('already_closed');
    if (live.screenClass === 'working') return _closeSettled('agent_working');
    // An AUTOMATIC escalation Esc (the card marks it `escalation: n`) is
    // written ONLY while the LIVE screen is still a read-only `screen` panel. The card's own gates
    // (public/js/core/phone-prompt.js closeOutcome) already refuse to escalate into a `prompt`/`unknown`
    // frame; this is the server's independent, defence-in-depth refusal, so a stale or racing frame can
    // never turn the walk into a blind Esc on a menu or approval box (Esc there answers/declines it). A
    // first-tap Close carries no marker and keeps today's behaviour (below).
    //
    // The code is the registered `screen_changed`: the walk stopped because the live screen is no longer
    // the panel the phone acted on, which is exactly that row's meaning, and the phone already knows it
    // as a real server refusal (`CLOSE_REFUSAL_CODES` in public/m/prompt-card.js keeps the card up with
    // it instead of hiding). A dedicated `close_escalation_refused` row would be marginally better copy,
    // but the registry (`public/js/core/remote-outcome-codes.js`) is outside this change's owned files and
    // the write was denied — the `escalation` field below is what makes the diagnostic distinguishable.
    if (_closeEscalation(body) > 0 && live.screenClass !== 'screen') {
      _recordRefusal(sessionId, {
        code: 'screen_changed',
        escalation: _closeEscalation(body),
        seenValidator,
        liveValidator: live.validator,
        liveClass: live.screenClass,
        kind,
        intent: body.intent,
      });
      return _screenChangedRefusal();
    }
    // The repeat guard is deliberately NOT applied to Close: its effect is idempotent in intent ("leave
    // whatever is showing") and refusing it is exactly the owner's bug. The card does send the frame's
    // own weak `seen_validator` as ADVISORY evidence (it is never compared here), and the per-session
    // in-flight lock still serializes simultaneous envelopes, so a double-tap cannot produce two writes
    // in one dispatch.
    return _writeScreenInput(req, sessionId, { ...body, keys: CLOSE_KEYS.slice() }, message, kind, now, screen, seenValidator);
  }
  // (5c) No key, text or click may reach a WORKING turn — the one exception is the lone
  // Interrupt, which exists to stop a turn and behaves exactly as today.
  if (live.screenClass === 'working' && !(kind === 'keys' && _isLoneInterrupt(body.keys))) {
    _recordRefusal(sessionId, {
      code: 'agent_working', seenValidator, liveValidator: live.validator, liveClass: live.screenClass, kind, intent: body.intent,
    });
    return _agentWorkingRefusal();
  }
  // (5d) The weak-validator guard. `seen_fingerprint` is accepted and IGNORED (back-compat for
  // one release); what decides is the validator the phone read off the frame it acted on.
  if (seenValidator === null) {
    _flushSoon(sessionId);
    _recordRefusal(sessionId, {
      code: 'screen_unseen', seenValidator: null, liveValidator: live.validator, liveClass: live.screenClass, kind, intent: body.intent,
    });
    return _screenUnseenRefusal();
  }
  if (seenValidator !== live.validator) {
    _flushSoon(sessionId);
    _recordRefusal(sessionId, {
      code: 'screen_changed', seenValidator, liveValidator: live.validator, liveClass: live.screenClass, kind, intent: body.intent,
    });
    return _screenChangedRefusal();
  }
  // (5e) the last-written guard, ack-based (REVISED; re-keyed on the validator). The
  // screen the LAST accepted input was written against cannot answer a SECOND envelope that has not
  // seen that input's ack — but a deliberate next input against the same screen (one that names the
  // ack via `after_input_seq`, or a screen that changed and needs no seq) is allowed through.
  //
  // This refusal still writes NOTHING (a genuine double-fire of one frame is refused once), and
  // it is `retryable:false` — but `_screenInput` stamps it with `input_seq: lastWritten.seq` (the seq
  // the phone must echo), so a phone whose re-open dropped the ack recovers on its NEXT tap rather than
  // being refused forever.
  const lastWritten = _lastWritten.get(sessionId);
  if (lastWritten && lastWritten.validator === seenValidator && !_answersSeq(body, lastWritten.seq)) {
    _flushSoon(sessionId);
    return _screenInputRepeatRefusal();
  }
  return _writeScreenInput(req, sessionId, body, message, kind, now, screen, seenValidator);
}

// The phone proves the screen it acted on with `seen_validator`. An absent, null or empty value is
// `null` (→ `screen_unseen`), never the string `'null'`.
function _seenValidator(body) {
  if (!body) return null;
  const value = body.seen_validator !== undefined ? body.seen_validator : body.seenValidator;
  if (value === undefined || value === null || value === '') return null;
  return String(value);
}

// (6) encode with the screen's OWN modes and (7) write, arm the guards and push the next frame.
async function _writeScreenInput(req, sessionId, body, message, kind, now, screen, seenValidator) {
  const deps = _deps();
  const modes = screen.modes || {};
  let data;
  let receipt;
  if (kind === 'keys') {
    const interruptRefusal = _interruptRefusal(sessionId, body.keys, deps, now);
    if (interruptRefusal) return interruptRefusal;
    const encoded = screenKeysLib.encodeScreenKeys(body.keys, modes);
    if (typeof encoded !== 'string') {
      return _invalidKeyRefusal(encoded && encoded.key);
    }
    data = encoded;
    receipt = { keys: Array.isArray(body.keys) ? body.keys.map(String) : [] };
  } else if (kind === 'click') {
    const clickRefusal = _clickRefusal(screen, body);
    if (clickRefusal) return clickRefusal;
    data = screenKeysLib.encodeScreenClick(body.row, body.col);
    // Receipt row: the cell the phone tapped, never anything read off the screen.
    receipt = { row: body.row, col: body.col };
  } else {
    const clean = screenKeysLib.sanitizeScreenText(body.text);
    if (typeof clean !== 'string') {
      return {
        ok: false,
        error: 'invalid_screen_text',
        retryable: false,
        effect: 'none',
        message: 'That text is not valid for this screen.',
      };
    }
    data = screenKeysLib.encodeScreenText(clean, { bracketedPaste: modes.bracketedPaste === true });
    // The receipt proves what was sent (sha256 + length) and never carries the text. The policy
    // is the envelope type's own (`redactBody`), honoured at the store's normalisation point.
    const redacted = remoteCommandStore.redactRemoteCommandBodyFields(_registryEntry(message), { text: clean });
    receipt = { text_sha256: redacted.text_sha256, text_length: redacted.text_length };
  }

  const writeResult = await _writeRemoteInput(req, sessionId, data);
  if (writeResult && writeResult.ok === false) {
    deps.recordSessionDiagnostic && deps.recordSessionDiagnostic(sessionId, 'remote-screen-input', _diagnostic({
      message_id: (message && message.id) || '',
      device_id: (message && message.device_id) || (req && req.ctmAuth && req.ctmAuth.deviceId) || '',
      outcome: 'refused',
      reason: String(writeResult.reason || ''),
      ...receipt,
    }));
    return {
      ok: false,
      error: 'terminal_input_refused',
      retryable: false,
      effect: 'none',
      input_effect: 'none',
      reason: String(writeResult.reason || ''),
      message: 'CTM could not type into this terminal. Open the session to see its current state.',
    };
  }
  // An Enter rides as a SECOND write AFTER the paste, so a bracketed paste is not swallowed
  // into the same sequence.
  if (kind === 'text' && body.enter === true) {
    await _writeRemoteInput(req, sessionId, '\r');
  }
  // Step 5b: only a WRITTEN input arms the guards — the frame it answered and its `input_seq`,
  // and (for a lone interrupt) the repeat window. A refused write above returns before reaching here.
  _rememberWrittenInput(sessionId, seenValidator);
  if (kind === 'keys' && _isLoneInterrupt(body.keys)) _lastInterruptAt.set(sessionId, now);
  // (7) push the frame the phone should see next.
  _flushSoon(sessionId);
  const result = { ok: true, delivered: true, outcome: 'delivered', input_effect: 'typed', ...receipt };
  // Key NAMES, or the text's sha256 + length — never the text itself.
  deps.recordSessionDiagnostic && deps.recordSessionDiagnostic(sessionId, 'remote-screen-input', _diagnostic({
    message_id: (message && message.id) || '',
    device_id: (message && message.device_id) || (req && req.ctmAuth && req.ctmAuth.deviceId) || '',
    outcome: 'delivered',
    ...receipt,
  }));
  return result;
}

// Step 5b: every result — a success, a refusal, or a blocker verdict passed straight
// through — carries the session's current `input_seq`, so the phone always knows the value its next
// envelope may name as `after_input_seq`. The read happens AFTER the write path has run, so a success
// returns the seq its own write minted.
async function _screenInput(req, sessionId, body = {}, message = {}, kind) {
  const result = await _screenInputInner(req, sessionId, body, message, kind);
  if (!result || typeof result !== 'object') return result;
  return { ...result, input_seq: _currentSeq(sessionId) };
}

function screenKeys(req, sessionId, body = {}, message = {}) {
  return _screenInput(req, sessionId, body, message, 'keys');
}

function screenText(req, sessionId, body = {}, message = {}) {
  return _screenInput(req, sessionId, body, message, 'text');
}

// The click envelope. Same authority and write path as its two siblings; the
// only new decisions are "is this terminal reporting SGR mouse input" and "is the cell inside the
// viewport the phone just read" (`_clickRefusal`).
function screenClick(req, sessionId, body = {}, message = {}) {
  return _screenInput(req, sessionId, body, message, 'click');
}

// The terminal-size BORROW.
// `borrow` asks the server to narrow this session's PTY to the columns the phone's pane can show
// while its prompt card is on screen; `release` gives the columns back. It is the one envelope on
// this path that does NOT type into the terminal: the decision is a width, made server-side by
// lib/session-geometry-borrow.js, and the write goes through the same single PTY writer every other
// resize uses (never the geometry lease).
//
// The refusal set is CLOSED: `op` is exactly `borrow` or `release`, `cols` is a phone width
// only for a borrow (40..100), and the device comes from the ENVELOPE — never from the body, so a
// phone cannot borrow on another device's behalf. Every code below is a row in
// public/js/core/remote-outcome-codes.js; `tests/remote-outcome-codes-complete.test.js` walks this
// table and fails a code with no owner-facing sentence.
const GEOMETRY_REFUSALS = Object.freeze({
  geometry_invalid: Object.freeze({
    ok: false,
    error: 'geometry_invalid',
    retryable: false,
    effect: 'none',
    message: 'That terminal size request is not one CTM can make. Open the terminal pane again.',
  }),
  // Returned by lib/session-geometry-borrow.js#borrow; declared here so the whole closed set, and
  // its owner-facing text, is stated in one place.
  geometry_borrow_preempted: Object.freeze({
    ok: false,
    error: 'geometry_borrow_preempted',
    retryable: true,
    effect: 'none',
    message: 'The terminal was just used on the computer, so CTM gave it its own size back. Open the pane to borrow it again.',
  }),
  geometry_borrow_not_holder: Object.freeze({
    ok: false,
    error: 'geometry_borrow_not_holder',
    retryable: false,
    effect: 'none',
    message: 'Another phone is holding this terminal size. Open the pane on this phone to take it over.',
  }),
  geometry_unavailable: Object.freeze({
    ok: false,
    error: 'geometry_unavailable',
    retryable: true,
    effect: 'none',
    message: 'CTM could not change the terminal size yet. Retrying.',
  }),
  session_not_found: Object.freeze({
    ok: false,
    error: 'session_not_found',
    retryable: false,
    effect: 'none',
    message: 'This session no longer exists on that computer.',
  }),
  session_not_live: Object.freeze({
    ok: false,
    error: 'session_not_live',
    retryable: true,
    effect: 'none',
    message: 'This session is not accepting terminal input. Activate it to send.',
  }),
});

// The borrow instance is composed ONCE in server/init/14.js alongside the screen seams above, and
// reached the same way — through `S._deps`, never a module singleton, so a test drives the handler
// with a plain object. A server that has not composed it refuses honestly (`geometry_unavailable`,
// retryable) instead of throwing into the relay.
function _borrowApi() {
  const api = _deps().geometryBorrow;
  return api && typeof api.borrow === 'function' && typeof api.release === 'function' ? api : null;
}

// Validation order: the body's own closed vocabulary first (the phone's own bug), then the
// session (gone, then not-live), then the op. The device id is the ENVELOPE's, so a body cannot
// claim to be another device.
function screenGeometry(req, sessionId, body = {}, message = {}) {
  const borrowApi = _borrowApi();
  if (!borrowApi) return GEOMETRY_REFUSALS.geometry_unavailable;
  if (typeof body.session_id !== 'string' || !body.session_id) return GEOMETRY_REFUSALS.geometry_invalid;
  const op = String(body.op || '');
  if (op !== 'borrow' && op !== 'release') return GEOMETRY_REFUSALS.geometry_invalid;
  if (op === 'borrow' && !isPhoneCols(body.cols)) return GEOMETRY_REFUSALS.geometry_invalid;
  const session = _sessionOf(sessionId);
  if (!session) return GEOMETRY_REFUSALS.session_not_found;
  if (!session.ptyProcess) return GEOMETRY_REFUSALS.session_not_live;
  const deviceId = String((message && message.device_id) || '');
  return op === 'borrow'
    ? borrowApi.borrow(session, sessionId, { deviceId, cols: body.cols })
    : borrowApi.release(session, sessionId, { deviceId, reason: 'release' });
}

// The registry handlers, handed to `handleRemoteApi` as ONE object spread so that frozen
// function grows by a single line (no comments inside its body). `req`
// is closed over here for the same authenticated write path every sibling handler uses.
function relayHandlers(req) {
  return {
    screenKeys: (sessionId, body = {}, message = {}) => screenKeys(req, sessionId, body, message),
    screenText: (sessionId, body = {}, message = {}) => screenText(req, sessionId, body, message),
    screenClick: (sessionId, body = {}, message = {}) => screenClick(req, sessionId, body, message),
    screenGeometry: (sessionId, body = {}, message = {}) => screenGeometry(req, sessionId, body, message),
  };
}

// `reset()` clears the per-session state — the two guards and the in-flight marker — so a unit test
// starts from a clean singleton. `_forgetSession` remains the explicit one-id drop seam (no longer on
// the session-gone path).
function _reset() {
  _lastWritten.clear();
  _lastInterruptAt.clear();
  _inFlight.clear();
}

module.exports = {
  screenKeys,
  screenText,
  screenClick,
  // The borrow envelope. Same export shape as its three screen siblings, so the ONE
  // `relayHandlers(req)` spread in lib/api/remote-sessions/parts/01-functions.js is still the only
  // place the relay's handler table is composed.
  screenGeometry,
  relayHandlers,
  _internal: { SCREEN_READ_TIMEOUT_MS, PHONE_PROMPT_INTERRUPT_REPEAT_MS, _forgetSession, _reset },
};
