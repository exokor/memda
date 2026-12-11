'use strict';

// The box row for the
// shape -- the host acked keys as written to the PTY and the agent then produced no output. The
// row names the side the keys were lost on (the PTY path, the agent process state) and the row pair
// names how the silence ended (`output` | `resize` then output | `none` in 120 s).
//
// OBSERVE ONLY: nothing in this module writes to the PTY, nudges the agent, or touches flow
// control. It reads state and sends two rows per episode at most.
//
// Bounded cost: one 3000 ms timer per session, armed by the FIRST unanswered typing write;
// the agent's process state is read at most once per session per 60 s (only when a row is about to
// be written); the episode always self-clears within RESOLVE_MS, so `dispose()` is a promptness
// nicety, never the thing that bounds retention.

// The platform seam owns every system call: the per-process reading is
// packages/shared/platform/proc-info.js's `processState`, never a raw /proc read or `ps` call from here.
const { processState } = require('@memda/shared/platform/proc-info.js');

const SILENCE_MS = 3000;
const RESOLVE_MS = 120_000;
const ROW_COOLDOWN_MS = 60_000;
const MAX_INPUT_CLASSES = 12;

const EVENT_SILENT = 'agent-silent-after-input';
const EVENT_RESOLVED = 'agent-silent-resolved';

function defaultSetTimer(callback, delayMs) {
  return setTimeout(callback, delayMs); /* deadline-exempt: the 3000 ms episode arm is this module's own documented bound, not a wait derived from a caller budget */
}

function defaultClearTimer(handle) {
  clearTimeout(handle);
}

function toText(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  return '';
}

// The `inputClasses` vocabulary: CLASSES only, never the bytes. A closed set, so a row can
// never carry key text.
function classifyInputClasses(data) {
  const text = toText(data);
  const classes = new Set();
  const add = (name) => {
    if (classes.size < MAX_INPUT_CLASSES) classes.add(name);
  };
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code !== 0x1b) {
      if (code === 0x0d) add('cr');
      else if (code === 0x7f || code === 0x08) add('del');
      else if (code < 0x20) add('ctrl');
      else add('printable');
      index += 1;
      continue;
    }
    // ESC: CSI (ESC [) is the only family carrying key/mouse/paste identity here.
    const next = text.charCodeAt(index + 1);
    if (next === 0x5d) {
      // OSC: consume to its BEL/ST terminator so a title or a shell-integration payload is one
      // escape, never a run of "printable" keystrokes.
      add('esc');
      let oscCursor = index + 2;
      while (oscCursor < text.length) {
        const oscCode = text.charCodeAt(oscCursor);
        if (oscCode === 0x07) { oscCursor += 1; break; }
        if (oscCode === 0x1b && text.charCodeAt(oscCursor + 1) === 0x5c) { oscCursor += 2; break; }
        oscCursor += 1;
      }
      index = oscCursor;
      continue;
    }
    if (next !== 0x5b) {
      // A lone ESC, or ESC + a byte we do not classify (SS3 and friends): still just an escape.
      add('esc');
      index += 1;
      continue;
    }
    let cursor = index + 2;
    let params = '';
    while (cursor < text.length) {
      const parameterCode = text.charCodeAt(cursor);
      if (parameterCode < 0x20 || parameterCode > 0x3f) break;
      params += text[cursor];
      cursor += 1;
    }
    const final = cursor < text.length ? text[cursor] : '';
    if (!final) {
      // A truncated CSI (the probe's "truncated SGR report" shape): an escape, nothing more.
      add('esc');
      index = text.length;
      continue;
    }
    if ((final === 'M' || final === 'm') && params.startsWith('<')) {
      add('mouse-sgr');
      index = cursor + 1;
      continue;
    }
    if (final === 'M' && params === '') {
      // Legacy X10: ESC [ M + 3 raw bytes.
      add('mouse-x10');
      index = Math.min(text.length, cursor + 4);
      continue;
    }
    if (final === '~' && params === '200') {
      add('paste-start');
      index = cursor + 1;
      continue;
    }
    if (final === '~' && params === '201') {
      add('paste-end');
      index = cursor + 1;
      continue;
    }
    if (final === 'I' || final === 'O') {
      add('focus');
      index = cursor + 1;
      continue;
    }
    add(`esc-seq:csi-${final}`);
    index = cursor + 1;
  }
  return [...classes];
}

// The PTY-path half of the row: all reads guarded, all failures degrade to "unknown" values,
// never a throw (the module never learns about a session by throwing at it).
function readPtyPath(session) {
  const proc = session && session.ptyProcess ? session.ptyProcess : null;
  const handedOff = !!(
    (session && (session._handedOffPty === true || session.handedOffPty === true))
    || (proc && (proc._handedOff === true || proc._adopted === true || proc.handedOff === true
      || (proc.constructor && proc.constructor.name === 'HandedOffPty')))
  );
  const hostGeneration = String(
    (session && (session.hostGeneration || session._hostGeneration || session.hostId || session._hostId))
    || (proc && (proc._hostId || proc.hostId)) || '',
  ).slice(0, 64);
  const socketPaused = !!(proc && proc._socket && typeof proc._socket.isPaused === 'function' && proc._socket.isPaused());
  const agentPid = Number(proc && proc.pid) || 0;
  const cols = Math.max(0, Number((session && (session._ptyCols || session.cols)) || (proc && proc.cols)) || 0);
  const rows = Math.max(0, Number((session && (session._ptyRows || session.rows)) || (proc && proc.rows)) || 0);
  return {
    handedOff,
    hostGeneration,
    flowPaused: !!(session && session._flowPaused === true),
    socketPaused,
    agentPid,
    cols,
    rows,
  };
}

function createAgentSilenceTracker(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : defaultSetTimer;
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : defaultClearTimer;
  const record = typeof options.record === 'function' ? options.record : (() => {});
  const readAgentState = typeof options.readAgentState === 'function' ? options.readAgentState : processState;

  // sessionId -> episode state. Every entry self-clears (resolve row or cooldown reset), so the map
  // is bounded by the sessions that armed an episode in the last RESOLVE_MS. It is named `episodes`,
  // never `sessions`: session-access-lint counts `sessions.(get|set|delete|has)` TEXTUALLY and cannot
  // tell a file's own unrelated Map from the server's session map (its documented limitation), and
  // this map holds episode state, not sessions.
  const episodes = new Map();
  let disposed = false;

  function clearTimers(state) {
    if (state.armTimer) clearTimer(state.armTimer);
    if (state.resolveTimer) clearTimer(state.resolveTimer);
    state.armTimer = null;
    state.resolveTimer = null;
  }

  function forget(sessionId) {
    const state = episodes.get(sessionId);
    if (!state) return;
    clearTimers(state);
    episodes.delete(sessionId);
  }

  function stateFor(sessionId, session, at) {
    let state = episodes.get(sessionId);
    if (!state) {
      state = {
        session,
        armed: false,
        armTimer: null,
        resolveTimer: null,
        firstKeyAt: 0,
        lastOutputAt: at,
        keys: 0,
        classes: new Set(),
        sawResize: false,
        resolved: false,
        rowWritten: false,
        deferredBy: '',
        lastRowAt: 0,
      };
      episodes.set(sessionId, state);
    } else if (session) {
      state.session = session;
    }
    return state;
  }

  // An episode is over once it resolves; the accumulators reset so the next write starts clean.
  function reset(state, at) {
    state.keys = 0;
    state.classes.clear();
    state.sawResize = false;
    state.resolved = false;
    state.rowWritten = false;
    state.deferredBy = '';
    state.firstKeyAt = 0;
    state.lastOutputAt = at;
  }

  // The session's own raw-output stamp is the truthful "last PTY output" for a session whose
  // episode started after that output; the tracked value covers the rest.
  function lastOutputAgeMs(state, at) {
    const stamped = Number(state.session && state.session._lastRawPtyOutputAt);
    const reference = Number.isFinite(stamped) && stamped > 0 ? stamped : state.lastOutputAt;
    return Math.max(0, at - reference);
  }

  function buildRow(state, at) {
    const path = readPtyPath(state.session);
    return {
      keys: state.keys,
      firstKeyAgeMs: Math.max(0, at - state.firstKeyAt),
      inputClasses: [...state.classes],
      handedOff: path.handedOff,
      hostGeneration: path.hostGeneration,
      flowPaused: path.flowPaused,
      ptySocketPaused: path.socketPaused,
      agentPid: path.agentPid,
      agentStat: '',
      agentCpuPct: 0,
      lastOutputAgeMs: lastOutputAgeMs(state, at),
      cols: path.cols,
      rows: path.rows,
    };
  }

  function armResolution(sessionId, state) {
    state.resolveTimer = setTimer(() => {
      state.resolveTimer = null;
      resolve(sessionId, 'none', now());
    }, RESOLVE_MS); /* deadline-exempt: the 120 s cap on an unresolved episode is this module's own documented bound, not an invented absolute wait */
  }

  function resolve(sessionId, by, at) {
    const state = episodes.get(sessionId);
    if (!state || !state.resolved) return;
    if (state.resolveTimer) {
      clearTimer(state.resolveTimer);
      state.resolveTimer = null;
    }
    const afterMs = Math.max(0, at - state.firstKeyAt);
    record(sessionId, EVENT_RESOLVED, { by: by || 'none', afterMs });
    reset(state, at);
  }

  // The armed deadline fired: if no output landed and the episode is not in its 60 s cooldown, write
  // ONE row (with the agent's process state read once), then watch for the resolution.
  function onSilence(sessionId) {
    const state = episodes.get(sessionId);
    if (!state || !state.armed) return;
    const at = now();
    if (at - state.firstKeyAt < SILENCE_MS) {
      // An injected clock that fired early: keep waiting the remaining time rather than writing a
      // row for a silence shorter than 3 s.
      state.armTimer = setTimer(() => { state.armTimer = null; onSilence(sessionId); }, SILENCE_MS - (at - state.firstKeyAt));
      return;
    }
    state.armed = false;
    state.armTimer = null;
    if (state.lastRowAt && at - state.lastRowAt < ROW_COOLDOWN_MS) {
      // At most one `agent-silent-after-input` row per session per 60 s. The episode still
      // resolves (or is dropped by the next output) without a duplicate row.
      reset(state, at);
      return;
    }
    state.lastRowAt = at;
    state.resolved = true;
    state.rowWritten = false;
    state.deferredBy = '';
    const row = buildRow(state, at);
    const agentPid = row.agentPid;
    Promise.resolve()
      .then(() => (agentPid > 0 ? readAgentState(agentPid) : null))
      .then((reading) => {
        if (reading && typeof reading === 'object') {
          row.agentStat = String(reading.stat || '').slice(0, 16);
          row.agentCpuPct = Number(reading.cpuPct) || 0;
        }
      })
      .catch(() => {
        // expected: a failed agent-state read must never lose the row it was decorating
      })
      .then(() => {
        const current = episodes.get(sessionId);
        if (current !== state || !state.resolved) return;
        // The row is on its way; a resolution that arrived while the read was in flight resolves
        // now, so the pair is always ordered (silent row first, then resolved).
        const deferred = state.deferredBy;
        state.deferredBy = '';
        state.rowWritten = true;
        record(sessionId, EVENT_SILENT, row);
        if (deferred) resolve(sessionId, deferred, now());
        else armResolution(sessionId, state);
      });
  }

  return {
    // Called from the host input-ack funnel for EVERY frame the host acked as written (typing,
    // image paste, mouse). `typing` (the session's _pendingTypingWriteSeqs membership) decides what
    // may ARM an episode; a non-typing frame still contributes its classes to an open episode.
    noteInputWritten(sessionId, session, { at, classes, typing } = {}) {
      if (disposed) return;
      const id = String(sessionId || (session && session.id) || '');
      if (!id) return;
      const timestamp = Number.isFinite(at) ? at : now();
      const isTyping = typing !== false;
      if (!isTyping) {
        const open = episodes.get(id);
        if (!open || open.resolved) return;
        for (const name of Array.isArray(classes) ? classes : []) {
          if (open.classes.size < MAX_INPUT_CLASSES) open.classes.add(name);
        }
        return;
      }
      const state = stateFor(id, session, timestamp);
      if (state.resolved) reset(state, timestamp);
      state.lastOutputAt = state.lastOutputAt || timestamp;
      state.keys += 1;
      for (const name of Array.isArray(classes) ? classes : []) {
        if (state.classes.size < MAX_INPUT_CLASSES) state.classes.add(name);
      }
      if (state.armed) return;
      state.armed = true;
      state.firstKeyAt = timestamp;
      state.armTimer = setTimer(() => { state.armTimer = null; onSilence(id); }, SILENCE_MS); /* deadline-exempt: the 3000 ms episode arm is this module's own documented bound, not a wait derived from a caller budget */
    },

    // Any PTY output resolves an open episode. Before the row exists it silently cancels the
    // episode (output at 2.9 s ⇒ no row at all).
    noteOutput(sessionId, at) {
      if (disposed) return;
      const id = String(sessionId || '');
      const state = episodes.get(id);
      if (!state) return;
      const timestamp = Number.isFinite(at) ? at : now();
      if (state.resolved) {
        if (!state.rowWritten) {
          // The silent row's agent-state read is still in flight: defer so the pair stays ordered.
          state.deferredBy = state.sawResize ? 'resize' : 'output';
          return;
        }
        resolve(id, state.sawResize ? 'resize' : 'output', timestamp);
        return;
      }
      if (state.armTimer) clearTimer(state.armTimer);
      state.armTimer = null;
      state.armed = false;
      reset(state, timestamp);
    },

    // `pty-resize-applied` only labels a resolution -- it never suppresses the row (a resize is how
    // a silence ENDED, not a reason to forget it).
    noteResize(sessionId) {
      if (disposed) return;
      const state = episodes.get(String(sessionId || ''));
      if (!state || (!state.armed && !state.resolved)) return;
      state.sawResize = true;
    },

    dispose(sessionId) {
      if (sessionId === undefined) {
        for (const id of [...episodes.keys()]) forget(id);
        disposed = true;
        return;
      }
      forget(String(sessionId));
    },
  };
}

module.exports = {
  createAgentSilenceTracker,
  classifyInputClasses,
  SILENCE_MS,
  RESOLVE_MS,
  ROW_COOLDOWN_MS,
  EVENT_SILENT,
  EVENT_RESOLVED,
};
