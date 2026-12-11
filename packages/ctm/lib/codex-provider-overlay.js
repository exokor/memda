'use strict';

// the provider-modal facts Codex exposes on screen, made server-owned instead of client-guessed.
//
//   overlay   '' | 'codex-transcript-pager' | 'alt-screen'
//   backtrack '' | 'primed'
//
// `overlay` is gated on the DECSET-derived `altScreen` fact FIRST (an authoritative terminal
// mode), and only then refined by screen text — the text detector says WHICH overlay, never whether
// one is open: `backtrack` is the primed-Backtrack footer of Codex's own idle composer and is
// deliberately independent of `altScreen` (the footer shows on the normal screen).
//
// The pager-marker matching itself is NOT re-implemented here: `lib/codex-transcript-pager.js`
// already normalizes the agent type and requires ALL FOUR markers (heading + quit + scroll + edit),
// which is exactly the "a half-drawn frame must not classify as the pager" behaviour the doc wants.
const { looksLikeCodexTranscriptPagerSnapshot, normalizeText } = require('./codex-transcript-pager');

// Codex agent-type aliases, kept in step with codex-transcript-pager.js's own normalizeAgentType.
// The pager module does not export its normalizer, so this is a small duplicate of a string alias
// list — never of the marker matcher.
const CODEX_AGENT_TYPES = new Set(['codex', 'codex-cli', 'codex_cli', 'codex_cli_rs']);

// The footer Codex shows under its idle composer once backtrack is primed (prime_backtrack).
const BACKTRACK_FOOTER_RE = /esc again to edit previous message/i;

// The primed footer is the bottom-most line of Codex's idle composer, so a footer copy that appears
// higher on the screen must NOT match. Normalize (ANSI + NBSP + runs of whitespace), split on
// newlines, drop blank rows, and keep the LAST n rows.
function lastRows(value, n = 3) {
  const count = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  if (!count) return '';
  const text = normalizeText(value);
  if (!text) return '';
  const rows = text.split('\n').filter((row) => row.trim() !== '');
  return rows.slice(-count).join('\n');
}

function isCodexAgentType(agentType) {
  return CODEX_AGENT_TYPES.has(String(agentType == null ? '' : agentType).trim().toLowerCase());
}

// Verbatim intent. Never throws on odd input (null/undefined input object, non-string text,
// huge text): every field is coerced before use.
function classifyCodexProviderOverlay(input) {
  const { agentType, altScreen, screenText } = input && typeof input === 'object' ? input : {};
  const overlay = !altScreen
    ? ''
    : (looksLikeCodexTranscriptPagerSnapshot(agentType, screenText) ? 'codex-transcript-pager' : 'alt-screen');
  const backtrack = isCodexAgentType(agentType) && BACKTRACK_FOOTER_RE.test(lastRows(screenText, 3)) ? 'primed' : '';
  return { overlay, backtrack };
}

// Fold the classifier onto a session's `_tuiModes` object: `overlay` is read from `modes.altScreen`
// and resets to '' with it; `backtrack` is independent. Pure — returns a NEW modes
// object plus whether either fact changed, so the caller can decide to re-broadcast ("on change
// and on attach").
function applyCodexProviderOverlay(modes, { agentType, screenText } = {}) {
  const base = modes && typeof modes === 'object' ? modes : {};
  const { overlay, backtrack } = classifyCodexProviderOverlay({
    agentType,
    altScreen: base.altScreen === true,
    screenText,
  });
  const next = { ...base, overlay, backtrack };
  const changed = (base.overlay || '') !== overlay || (base.backtrack || '') !== backtrack;
  return { modes: next, changed };
}

const OVERLAY_DEBOUNCE_MS = 200;

// The settle hook (the fact is checked "on the next headless-mirror settle", never on the
// synchronous output path). Timing rules only — every side effect is injected, so this is unit
// testable with fake timers and no server dependency:
//   readScreenText(sessionId, session) -> string | { ok, text } | Promise<of either>
//   agentTypeFor(session)              -> agentType string
//   isAlive(session)                   -> false once the session is gone
//   applyModes(session, modes, changed) -> commit the modes and (when changed) broadcast
//
// Guarantees: codex sessions only; at most ONE in-flight mirror read per session (a tick that lands
// while a read is outstanding is DEFERRED, not dropped — a per-session `dirty` flag makes the
// completion path run one more read, the same inFlight/dirty trailing re-run
// `server/parts/28-terminal-tail.js` uses for `_flushTerminalTail`); a trailing debounce so a burst
// of output frames costs a single read; a read counts only when the worker answered with non-empty
// text (see `_run`); a non-object / missing read or apply dep is a no-op; every step is wrapped so
// nothing here can throw into the output path.
function createCodexProviderOverlayClassifier({
  readScreenText,
  applyModes,
  agentTypeFor,
  isAlive,
  debounceMs = OVERLAY_DEBOUNCE_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const pending = new Map(); // sessionId -> debounce timer
  const inFlight = new Set(); // sessionIds with a mirror read outstanding
  const dirty = new Set(); // sessionIds whose screen changed while a read was outstanding

  function _agentTypeOf(session) {
    try {
      if (typeof agentTypeFor === 'function') return agentTypeFor(session);
    } catch (error) { void error; }
    return session ? session.agentType : '';
  }

  function _alive(session) {
    try {
      if (!session || typeof session !== 'object') return false;
      if (typeof isAlive === 'function') return isAlive(session) !== false;
      return true;
    } catch (error) { void error; return false; }
  }

  function _run(session, sessionId, agentType) {
    if (!_alive(session)) return;
    if (inFlight.has(sessionId)) {
      // A read is already outstanding and the screen may have changed under it (Esc primes the footer,
      // then a key clears it — Codex goes idle and sends nothing more). Defer instead of dropping: the
      // completion path re-runs once while `dirty` is set, so the newest screen wins. Mirrors
      // `_flushTerminalTail`'s inFlight/dirty trailing re-run in server/parts/28-terminal-tail.js.
      dirty.add(sessionId);
      return;
    }
    inFlight.add(sessionId);
    let read;
    try {
      read = readScreenText(sessionId, session);
    } catch (error) {
      inFlight.delete(sessionId);
      void error;
      return;
    }
    Promise.resolve(read).then((result) => {
      try {
        if (!_alive(session)) return;
        const ok = result && typeof result === 'object' ? result.ok !== false : true;
        const screenText = typeof result === 'string' || result == null
          ? result
          : result.text;
        // Measured = the worker answered AND it saw something. An empty text is NOT an observation:
        // the mirror worker replies `{ type: 'text', text: '' }` for a missing mirror entry and
        // `_getHeadlessTextRead` resolves `{ ok: true, text: '' }` for it, and a live Codex screen
        // always carries at least its composer row. So keep the last fact on an unmeasured read
        // rather than clearing it on a blind one.
        if (!ok || typeof screenText !== 'string' || screenText === '') return;
        const { modes, changed } = applyCodexProviderOverlay(session._tuiModes, { agentType, screenText });
        applyModes(session, modes, changed);
      } catch (error) { void error; }
    }).catch((error) => { void error; }).finally(() => {
      inFlight.delete(sessionId);
      try {
        if (dirty.has(sessionId)) {
          dirty.delete(sessionId);
          _run(session, sessionId, _agentTypeOf(session));
        }
      } catch (error) { void error; }
    });
  }

  function schedule(session) {
    try {
      if (!session || typeof session !== 'object') return false;
      const sessionId = String(session.id || '');
      if (!sessionId) return false;
      if (typeof readScreenText !== 'function' || typeof applyModes !== 'function') return false;
      const agentType = _agentTypeOf(session);
      if (!isCodexAgentType(agentType)) return false; // codex sessions only
      const prev = pending.get(sessionId);
      if (prev !== undefined) clearTimer(prev);
      const timer = setTimer(() => {
        pending.delete(sessionId);
        _run(session, sessionId, agentType);
      }, debounceMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      pending.set(sessionId, timer);
      return true;
    } catch (error) { void error; return false; }
  }

  return {
    schedule,
    _pendingCount: () => pending.size,
    _inFlightCount: () => inFlight.size,
    _dirtyCount: () => dirty.size,
  };
}

module.exports = {
  classifyCodexProviderOverlay,
  applyCodexProviderOverlay,
  createCodexProviderOverlayClassifier,
  lastRows,
  isCodexAgentType,
  OVERLAY_DEBOUNCE_MS,
};
