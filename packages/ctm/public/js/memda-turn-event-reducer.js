(function(root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.MemdaTurnEventReducer = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function() {
  'use strict';

  function TurnProjectionError(code, message) {
    this.name = 'TurnProjectionError';
    this.code = code;
    this.message = message;
    if (Error.captureStackTrace) Error.captureStackTrace(this, TurnProjectionError);
  }
  TurnProjectionError.prototype = Object.create(Error.prototype);
  TurnProjectionError.prototype.constructor = TurnProjectionError;

  function fail(condition, code, message) {
    if (!condition) throw new TurnProjectionError(code, message);
  }

  function projectTurnSnapshot(snapshot) {
    fail(snapshot && typeof snapshot === 'object', 'TURN_PROJECTION_SNAPSHOT_REQUIRED', 'turn snapshot is required');
    var terminal = snapshot.terminal && typeof snapshot.terminal === 'object' ? snapshot.terminal : null;
    var answer = null;
    if (terminal && terminal.answerMessageId) {
      var row = snapshot.messages && snapshot.messages[terminal.answerMessageId];
      if (row && typeof row === 'object') {
        answer = {
          messageId: String(terminal.answerMessageId),
          role: String(row.role || ''),
          author: String(row.author || ''),
          text: String(row.text || ''),
        };
      }
    }
    var completedMissingAnswer = terminal && terminal.status === 'completed' && (!answer || !answer.text.trim());
    return {
      sessionId: String(snapshot.sessionId || ''),
      turnId: String(snapshot.turnId || ''),
      lastSeq: Number(snapshot.lastSeq || 0),
      state: String(snapshot.state || 'new'),
      terminal: terminal,
      answer: answer,
      generating: !terminal,
      syncing: !!completedMissingAnswer,
    };
  }

  function adoptTurnEvent(current, frame) {
    var event = frame && frame.event;
    var snapshot = frame && frame.snapshot;
    fail(event && snapshot, 'TURN_PROJECTION_FRAME_INVALID', 'turn event frame requires event and snapshot');
    fail(String(event.sessionId || '') === String(snapshot.sessionId || '')
      && String(event.turnId || '') === String(snapshot.turnId || ''),
    'TURN_PROJECTION_ID_MISMATCH', 'turn event and snapshot identities differ');
    fail(Number(snapshot.lastSeq || 0) >= Number(event.seq || 0),
      'TURN_PROJECTION_SEQUENCE_BEHIND', 'turn snapshot is behind the delivered event');
    if (current && current.turnId === snapshot.turnId) {
      fail(Number(snapshot.lastSeq || 0) >= Number(current.lastSeq || 0),
        'TURN_PROJECTION_SEQUENCE_STALE', 'turn snapshot is older than the current projection');
    }
    var projected = projectTurnSnapshot(snapshot);
    projected.lastEventId = String(event.eventId || '');
    projected.lastEventType = String(event.type || '');
    return projected;
  }

  return {
    TurnProjectionError: TurnProjectionError,
    adoptTurnEvent: adoptTurnEvent,
    projectTurnSnapshot: projectTurnSnapshot,
  };
});
