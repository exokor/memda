'use strict';

// Every
// fold-produced row carries the owning prompt's uuid as metadata.turnId, and the
// live-frame path counts frames it could not stamp a turnId onto. Split out of
// lib/memda-ctm-history.js and server.js because BOTH are at their file-size
// ceiling (lint/file-size-baseline.json) — this file starts fresh under
// maxNewFileLines instead of growing either frozen file.

const { boolFlag } = require('./env-flags');

// Default ON in source, never set in plist/.env — flip only for a local repro.
const CTM_MEMDA_TURN_ID_STAMP = boolFlag('CTM_MEMDA_TURN_ID_STAMP', true);

// The single push seam for every message the memda-ctm-history fold produces.
// Stamps metadata.turnId (the owning prompt's uuid) at fold time so every
// Web-view wire row can carry its turn identity without a second read-time
// derivation. Precedence: an already-stamped metadata.turnId wins outright
// (never overwritten); then metadata.ownerMessageUuid (activity/boundary rows);
// then metadata.terminal.turnId (turn_terminal-carrying rows); then the row's
// own uuid when it's a user row (the prompt IS its own turn); then an assistant
// `answer-` uuid's suffix (the answer's owning prompt uuid); then the fold's own
// open-turn prompt uuid (covers rows pushed after openTurnPromptUuid is cleared
// at a turn boundary, e.g. completed-turn activity/answer rows, and system rows
// pushed while a turn is still open, e.g. context-snapshot/[Memda error] rows).
function pushFoldMessage(ctx, message) {
  if (CTM_MEMDA_TURN_ID_STAMP) {
    const turnId = (message.metadata && message.metadata.turnId)
      || (message.metadata && message.metadata.ownerMessageUuid)
      || (message.metadata && message.metadata.terminal && message.metadata.terminal.turnId)
      || (message.role === 'user' ? message.uuid : '')
      || (typeof message.uuid === 'string' && message.uuid.startsWith('answer-') ? message.uuid.slice('answer-'.length) : '')
      || ctx.openTurnPromptUuid
      || '';
    if (turnId) message.metadata = Object.assign({}, message.metadata, { turnId });
  }
  ctx.messages.push(message);
}

// _attachMemdaTurnTerminal helper (lib/memda-ctm-history.js): among the last 3
// messages, prefer the one this exact terminal record owns
// (metadata.turnId === terminal.turnId) over the plain last-message guess -- a
// narration/permission row can land between the turn's real close and this
// terminal part without terminal.turnId being set, in which case the
// last-message fallback still applies unchanged.
function turnTerminalAttachTarget(messages, terminal) {
  const lastIndex = messages.length - 1;
  if (terminal && terminal.turnId) {
    for (let i = lastIndex, seen = 0; i >= 0 && seen < 3; i -= 1, seen += 1) {
      const candidate = messages[i];
      if (candidate && candidate.metadata && candidate.metadata.turnId === terminal.turnId) return candidate;
    }
  }
  return messages[lastIndex];
}

// Second half: server.js's _memdaLiveFrameOrderStamp calls this
// instead of writing the diagnostic itself (server.js is also at its file-size
// ceiling). Dedupes the 'memda-live-frame-without-turn' diagnostic to at most
// once per session per process.
const _liveFrameWithoutTurnSeenSessions = new Set();
function memdaRecordLiveFrameWithoutTurn(recordDiagnostic, sessionId, seq) {
  const key = String(sessionId || '');
  if (!key || _liveFrameWithoutTurnSeenSessions.has(key)) return false;
  _liveFrameWithoutTurnSeenSessions.add(key);
  if (typeof recordDiagnostic === 'function') recordDiagnostic(key, 'memda-live-frame-without-turn', { seq });
  return true;
}

module.exports = {
  CTM_MEMDA_TURN_ID_STAMP,
  pushFoldMessage,
  turnTerminalAttachTarget,
  memdaRecordLiveFrameWithoutTurn,
};
