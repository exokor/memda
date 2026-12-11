'use strict';

/*
 * The SECOND producer for
 * the prompt-origin journal (`ctm_prompt_origins`) — the bytes the OWNER TYPES at a local TUI line.
 *
 * WHY A SECOND PRODUCER. Today only a WHOLE-prompt submission journals a row
 * (lib/root-prompt-flow.js#submit -> lib/prompt-origin-runtime.js#deliverRoot). A line typed directly
 * at the TUI arrives as one `{type:'input', data:'<key>'}` ws frame per keystroke
 * (lib/ws/input.js) and writes nothing, so "the owner typed this" is unprovable for exactly the most
 * common owner surface. This module reconstructs the line from those bytes and feeds the SAME
 * `finalizeOrigin`/`writeOrigin` sink — no second writer, no second store, no second model of authority.
 *
 * FAIL CLOSED EVERYWHERE:
 *   * OWNER DOOR ONLY. An observation opens only when `classifyDoor('ws', <fresh socket auth>)` says
 *     `actor === 'owner'` (owner_ui / owner_phone). A peer, sync or application door never opens one.
 *   * LINE RECONSTRUCTION is exactly the bytes the owner sent: printable bytes (UTF-8 included) append,
 *     `\x7f`/`\b` delete the last character, a bracketed-paste block contributes its inner text, `\r`
 *     completes the line. ANY other control or escape sequence (arrows, history recall, tab completion,
 *     Ctrl-keys, Esc, Alt-Enter or any other multi-line input) ABANDONS the line: nothing is written
 *     and that line can never become owner evidence.
 *   * DELIVERY CONFIRMATION. Every keystroke frame of the line must be confirmed at the owned-input
 *     boundary (lib/host-input-ack.js#observeOwnedInput): a positive, strictly increasing inputSeq and a
 *     matching `written` ACK of the exact byte length. A missing/refused/mismatched frame, or a foreign
 *     write into the same session while a line is open, abandons the line (never a partial proof).
 *   * NO BEHAVIOUR CHANGE TO KEYSTROKE DELIVERY. This is a PASSIVE side path: it never delays, reorders,
 *     blocks or drops a keystroke. Every step is O(1) and synchronous except the ONE asynchronous write
 *     at `\r`; a fault anywhere is REPORTED (the runtime's diagnostic sink) and swallowed for delivery.
 *
 * The observation SETUP (owner door, identity snapshot, ~300 ms source capture, adapter) is the
 * runtime's (`lib/prompt-origin-runtime.js#beginTypedObservation`), shared with `deliverRoot`, so a
 * typed row and a submitted row can never disagree about identity, source, hashing or the store.
 */

const { classifyDoor } = require('./prompt-origin-runtime');
const { observeOwnedInput } = require('./host-input-ack');
const flags = require('./env-flags');

/**
 * Requirement 8: the kill switch, default ON in source (`!== '0'` polarity, exactly what
 * `boolFlag`'s falsy set gives). Read through the canonical accessor (tools/flag-lint.js keeps raw
 * `process.env.CTM_*` reads on lib/env-flags.js); the surface is registered in
 * release/ownership-registry.json. `CTM_TYPED_PROMPT_ORIGIN=0` makes the producer inert — keystroke
 * delivery is byte-for-byte unchanged either way.
 */
function typedPromptOriginEnabled() {
  return flags.boolFlag('CTM_TYPED_PROMPT_ORIGIN', true);
}

// Named constants (never a bare literal): the idle bound for a line with no keystroke, and the two
// bracketed-paste sentinels an xterm-compatible emulator wraps a paste in.
const TYPED_LINE_IDLE_MS = 30_000;
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const CR = 0x0d;
const BACKSPACE = 0x08;
const DELETE = 0x7f;
const ESC = 0x1b;
const SPACE = 0x20;
const MAX_CODE_POINT = 0xffff;

/** Every code point is printable-or-space (a bracketed pastes' inner text must be a single line). */
function isPlainText(text) {
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (code < SPACE || code === DELETE) return false;
  }
  return true;
}

/** Append the code points of `text` (UTF-8 aware: a surrogate pair is ONE character). */
function appendCodePoints(line, text) {
  for (const ch of text) line.chars.push(ch);
}

/**
 * The typed-line producer. Binds ONE runtime (the configured singleton in production, a test runtime in
 * a contract) and owns the per-session line state and the owned-input observation it registers.
 *
 * @param {object} runtime a value returned by lib/prompt-origin-runtime.js#createPromptOriginRuntime
 * @param {{now?:Function, classifyDoor?:Function, observeOwnedInput?:Function}} [deps]
 */
function createTypedLineProducer(runtime, deps = {}) {
  if (!runtime || typeof runtime.beginTypedObservation !== 'function') {
    throw new TypeError('prompt-origin-typed-line requires a prompt-origin runtime');
  }
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const classify = typeof deps.classifyDoor === 'function' ? deps.classifyDoor : classifyDoor;
  const observe = typeof deps.observeOwnedInput === 'function' ? deps.observeOwnedInput : observeOwnedInput;
  // sessionId -> { sessionId, adapter, cleanup, lines, expectations, frames }
  const bySession = new Map();

  function report(kind, reason) {
    try {
      runtime.reportTyped(kind, reason);
    } catch {
      /* expected: a diagnostic-sink fault is contained here -- it never reaches the keystroke path */
    }
  }

  function resolveAdapterForSession(sessionId) {
    try {
      return runtime.resolveAdapterForSession(sessionId);
    } catch {
      return null;
    }
  }

  /** Mark a line abandoned (telemetry once) without detaching it — a queued frame may still consume it. */
  function markAbandon(line, reason) {
    if (line.abandoned || line.finalized) return;
    line.abandoned = true;
    report('abandoned', reason);
  }

  function teardown(state) {
    if (typeof state.cleanup === 'function') {
      try {
        state.cleanup();
      } catch {
        // expected: the boundary's cleanup is idempotent; there is nothing left to undo
      }
    }
    state.cleanup = null;
    state.frames.clear();
    bySession.delete(state.sessionId);
  }

  /** Detach abandoned/finalized lines; drop the whole session state (and its observer) once it is empty. */
  function sweep(state) {
    if (state.lines.length > 0) state.lines = state.lines.filter((line) => !line.abandoned && !line.finalized);
    if (state.lines.length === 0 && state.expectations.length === 0) teardown(state);
  }

  function stateFor(sessionId, adapter) {
    let state = bySession.get(sessionId);
    if (state && state.adapter !== adapter) {
      teardown(state);
      state = null;
    }
    if (state) return state;
    state = { sessionId, adapter, cleanup: null, lines: [], expectations: [], frames: new Map() };
    bySession.set(sessionId, state);
    state.cleanup = observe(adapter, (event) => onEvent(state, event));
    if (typeof state.cleanup !== 'function') {
      bySession.delete(sessionId);
      return null;
    }
    return state;
  }

  function startObservation(ctx, ws, sessionId, adapter) {
    let session = null;
    try {
      session = ctx && typeof ctx.getSession === 'function' ? ctx.getSession(sessionId) : null;
    } catch {
      session = null; // REPORT via null: an unreadable session is captured as the honest unknown
    }
    const input = {
      session,
      sessionId,
      submissionId: null,
      transportKind: 'ws',
      auth: ws.auth,
      // The scope guard: the observation only journals while THIS adapter is still the live host for
      // the session. A replaced/unhosted target fails `stillCurrent` at the write, never a guess.
      isCurrent: () => resolveAdapterForSession(sessionId) === adapter,
    };
    try {
      return Promise.resolve(runtime.beginTypedObservation(input));
    } catch {
      return Promise.resolve({ ok: false, reason: 'observer_failed' });
    }
  }

  function openLine(state, ctx, ws, sessionId, adapter) {
    const line = {
      ctx, ws, sessionId, adapter,
      chars: [], frames: [], lastSeq: null,
      closing: false, finalized: false, abandoned: false,
      paste: false, pasteBuf: '', lastAtMs: now(), obsPromise: null,
    };
    line.obsPromise = startObservation(ctx, ws, sessionId, adapter);
    state.lines.push(line);
    return line;
  }

  /** The open line for this socket in this session, or null. An idle line is dropped (requirement 2). */
  function lineFor(state, ws) {
    for (const line of state.lines) {
      if (line.ws !== ws) continue;
      if (line.abandoned || line.finalized || line.closing) continue;
      if (now() - line.lastAtMs > TYPED_LINE_IDLE_MS) {
        markAbandon(line, 'idle');
        continue;
      }
      return line;
    }
    return null;
  }

  /**
   * The line reducer: fold `data` (the exact bytes the owner sent) into `line`. Returns every line the
   * chunk was written to (the current line, plus a new one when a `\r` is followed by more text).
   */
  function feedChunk(state, line, data) {
    const touched = [line];
    let current = line;
    let i = 0;
    while (i < data.length) {
      if (current.abandoned) break;
      if (current.paste) {
        const end = data.indexOf(PASTE_END, i);
        if (end < 0) {
          current.pasteBuf += data.slice(i);
          i = data.length;
          break;
        }
        current.pasteBuf += data.slice(i, end);
        // A paste whose inner text is not a single printable line is multi-line input: abandon.
        if (!isPlainText(current.pasteBuf)) {
          markAbandon(current, 'multiline_paste');
          break;
        }
        appendCodePoints(current, current.pasteBuf);
        current.pasteBuf = '';
        current.paste = false;
        i = end + PASTE_END.length;
        continue;
      }
      const code = data.codePointAt(i);
      const size = code > MAX_CODE_POINT ? 2 : 1;
      if (code === ESC) {
        if (data.startsWith(PASTE_START, i)) {
          current.paste = true;
          i += PASTE_START.length;
          continue;
        }
        // An arrow / history recall / any other escape sequence: abandon, never guess the line.
        markAbandon(current, 'escape_sequence');
        break;
      }
      if (code === CR) {
        current.closing = true;
        i += 1;
        if (i < data.length) {
          // Text after the \r in the same frame starts a NEW line (requirement 2).
          const next = openLine(state, current.ctx, current.ws, current.sessionId, current.adapter);
          touched.push(next);
          current = next;
        }
        continue;
      }
      if (code === BACKSPACE || code === DELETE) {
        current.chars.pop();
        i += 1;
        continue;
      }
      if (code < SPACE) {
        // Tab completion, Ctrl-keys, Alt-Enter, a bare newline: any other control abandons the line.
        markAbandon(current, 'control_key');
        break;
      }
      appendChars(current, code);
      i += size;
    }
    return touched;
  }

  function appendChars(line, code) {
    line.chars.push(String.fromCodePoint(code));
  }

  function abandonLines(state, lines, reason) {
    for (const line of lines) markAbandon(line, reason);
  }

  function abandonAll(state, reason) {
    for (const line of state.lines) markAbandon(line, reason);
    // No queued frame may be matched to a line that is already abandoned.
    state.expectations.length = 0;
  }

  function maybeFinalize(state, lines) {
    for (const line of lines) {
      if (line.abandoned || line.finalized || !line.closing) continue;
      if (line.frames.length === 0) continue;
      if (line.frames.some((frame) => !frame.confirmed)) continue;
      line.finalized = true;
      // The write is async and off the keystroke path; finalizeLine never throws to this caller.
      void finalizeLine(line);
    }
  }

  async function finalizeLine(line) {
    let text = '';
    try {
      text = line.chars.join('');
    } catch {
      report('skipped', 'text_invalid');
      return;
    }
    if (text.trim() === '') {
      report('skipped', 'empty');
      return;
    }
    let result;
    try {
      result = await line.obsPromise;
    } catch {
      report('skipped', 'observer_failed');
      return;
    }
    if (!result || result.ok !== true) {
      report('skipped', (result && result.reason) || 'observation_failed');
      return;
    }
    const observation = result.observation;
    if (!observation || observation.adapter !== line.adapter) {
      report('abandoned', 'adapter_changed');
      return;
    }
    try {
      runtime.completeTypedObservation(observation, text);
    } catch {
      report('skipped', 'write_failed');
    }
  }

  function handleFrame(state, frame) {
    if (state.lines.length === 0 && state.expectations.length === 0) return;
    const data = typeof frame?.data === 'string' ? frame.data : '';
    const seq = frame?.inputSeq;
    const expectation = state.expectations.shift();
    // A frame no keystroke of THIS producer queued is another writer (automation, peer, a whole-prompt
    // delivery) in the same session: abandon every open line rather than attest someone else's bytes.
    if (!expectation) {
      abandonAll(state, 'foreign_write');
      return;
    }
    if (expectation.data !== data) {
      abandonAll(state, 'foreign_write');
      return;
    }
    if (!Number.isSafeInteger(seq) || seq <= 0) {
      abandonLines(state, expectation.lines, 'seq_invalid');
      return;
    }
    for (const line of expectation.lines) {
      if (line.abandoned || line.finalized) continue;
      if (line.lastSeq !== null && seq <= line.lastSeq) {
        markAbandon(line, 'seq_not_increasing');
        continue;
      }
      line.lastSeq = seq;
      line.frames.push({ seq, bytes: expectation.bytes, confirmed: false });
    }
    state.frames.set(seq, { lines: expectation.lines, bytes: expectation.bytes });
    maybeFinalize(state, expectation.lines);
  }

  function handleAck(state, ack) {
    if (state.lines.length === 0) return;
    const seq = ack?.inputSeq;
    if (!Number.isSafeInteger(seq) || seq <= 0) return; // unattributable -> never proof, never refusal
    const record = state.frames.get(seq);
    if (!record) {
      abandonAll(state, 'foreign_ack');
      return;
    }
    if (ack.outcome !== 'written') {
      abandonLines(state, record.lines, 'ack_failed');
      return;
    }
    if (!Number.isSafeInteger(ack.bytes) || ack.bytes !== record.bytes) {
      abandonLines(state, record.lines, 'ack_length_mismatch');
      return;
    }
    for (const line of record.lines) {
      const frame = line.frames.find((entry) => entry.seq === seq);
      if (frame) frame.confirmed = true;
    }
    maybeFinalize(state, record.lines);
  }

  function onEvent(state, event) {
    try {
      if (event && event.kind === 'frame') handleFrame(state, event.frame);
      else if (event && event.kind === 'ack') handleAck(state, event.ack);
    } catch {
      // REPORT + swallow: a fault in this passive observer never reaches the keystroke path.
      report('abandoned', 'observer_failed');
    }
    try {
      sweep(state);
    } catch {
      // expected: cleanup is best-effort; a sweep fault never breaks the keystroke path
    }
  }

  /**
   * The one synchronous entry point from lib/ws/input.js, called AFTER noteSocketInput and BEFORE the
   * keystroke is delivered. It never awaits, never does I/O and is O(1) per frame.
   */
  function noteKeystroke(ctx, msg) {
    try {
      const ws = ctx && ctx.ws;
      if (!ws) return;
      const sessionId = String((msg && msg.id) || '');
      if (!sessionId) return;
      const data = typeof (msg && msg.data) === 'string' ? msg.data : null;
      if (data === null) return;
      // Requirement 1: the OWNER door, read from the FRESH socket auth at this keystroke. A peer /
      // sync / application socket never opens a line (its frames still abandon an open owner line).
      const door = classify('ws', ws.auth);
      if (!door || door.actor !== 'owner') return;
      const adapter = resolveAdapterForSession(sessionId);
      if (!adapter) return;
      const state = stateFor(sessionId, adapter);
      if (!state) return;
      let line = lineFor(state, ws);
      if (!line) line = openLine(state, ctx, ws, sessionId, adapter);
      line.lastAtMs = now();
      const touched = feedChunk(state, line, data);
      state.expectations.push({ data, bytes: Buffer.byteLength(data, 'utf8'), lines: touched });
      sweep(state);
    } catch {
      // REPORT + swallow: the observation is a passive side path; a fault here NEVER delays, reorders,
      // blocks or drops the keystroke that the caller delivers immediately after this returns.
      report('abandoned', 'producer_failed');
    }
  }

  return Object.freeze({ noteKeystroke });
}

// ── The production singleton ─────────────────────────────────────────────────────────────────────
// lib/ws/input.js's 'input' handler calls `noteKeystroke(ctx, msg)` unconditionally (tolerantly, like
// the presence runtime). The runtime is resolved LAZILY from the configured singleton, so an
// unconfigured process (and a sibling-only VM harness) journals nothing and delivery is unchanged.
let _singleton = null;

function runtimeOrNull() {
  try {
    const runtime = require('./prompt-origin-runtime').getRuntime();
    return runtime && typeof runtime.beginTypedObservation === 'function' ? runtime : null;
  } catch {
    // expected: an unresolvable runtime (a sibling-only VM harness) leaves capture inert
    return null;
  }
}

function noteKeystroke(ctx, msg) {
  if (!typedPromptOriginEnabled()) return;
  const runtime = runtimeOrNull();
  if (!runtime) return;
  if (!_singleton) _singleton = createTypedLineProducer(runtime);
  _singleton.noteKeystroke(ctx, msg);
}

function _resetForTest() {
  _singleton = null;
}

module.exports = {
  createTypedLineProducer,
  noteKeystroke,
  typedPromptOriginEnabled,
  TYPED_LINE_IDLE_MS,
  _resetForTest,
};
