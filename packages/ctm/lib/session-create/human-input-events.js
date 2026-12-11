'use strict';

// Human input is an event, not a poll. This module is the
// ONE bus a lead's human submits are published on, so memda_worker_wait can park on the
// worker-change registry and still wake the moment the lead's own user types into the
// lead's terminal ("wake when my user types").
//
// Emit sites are exactly three, each firing once per accepted human input:
//   1. raw browser WS keystrokes in server.js _handleInputPrepared (Enter byte, not
//      trustedInternal, not authenticatedRemote -- a phone/web-composer write rides
//      authenticatedRemote and emits at its own acceptance site instead, so the same
//      text never emits twice);
//   2. WS 'submit-prompt' from the browser composer (lib/ws/input.js handleSubmitPrompt,
//      after a successful submit);
//   3. a phone session.send_message accepted by the remote relay handler (server.js,
//      once per accepted message -- the relay's idempotency check returns duplicates
//      before dispatch).
// HTTP submit-prompt, queue autosend, pending-drain and every trustedInternal/internal
// write must NOT emit: a lead blocked in memda_worker_wait only cares about its USER,
// and re-drives of already-accepted text would wake it spuriously.
//
// waitForWorkers (lib/session-create/worker-observability.js) subscribes for a lead's id
// and removes its listener on every resolution path (wake, timeout, release), so a parked
// wait leaves nothing behind (a test asserts 0 listeners).

const { EventEmitter } = require('node:events');

const humanInputEvents = new EventEmitter();
humanInputEvents.setMaxListeners(0); // 50 concurrent whole-set waits each add one listener

function emitHumanSubmit(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return;
  humanInputEvents.emit('humanSubmit', id);
}

module.exports = { humanInputEvents, emitHumanSubmit };
