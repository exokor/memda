'use strict';

// The hub-bridge hello on a CONTROL link,
// and its re-send when this machine's registry changes — so a box hears about a new pool member (the
// hello's `members` roster) long before its next reconnect. Kept out of lib/remote-machine-link.js,
// which sits at its file-size cap; that module hands in its own link list and send/report primitives
// (`io`), so this one owns no socket and no link state.
//
// io = { send(link, frame), report(message), isReach(link) → boolean, links() → Array<link> }

let _unsubscribe = null;
let _io = null;

/**
 * Put ONE hub-bridge hello on the link. Returns whether a frame went out (pre-boot this process has no
 * identity to name — `controlHelloFrame()` answers null — so a hello is a no-op, never a frame keyed to '').
 */
function sendHello(link, io) {
  try {
    const frame = require('./hub-bridge').controlHelloFrame();
    if (!frame) return false;
    io.send(link, frame);
    return true;
  } catch (error) {
    io.report(`link ${link && link.machineInstanceId}: hub-bridge hello failed: ${error?.message || error}`);
    return false;
  }
}

/**
 * Re-send the hello on every OPEN CONTROL link. The box's record is idempotent per socket
 * (lib/hub-bridge-box.js `noteHello`), so a duplicate is free. A viewer link carries one hub socket's
 * session traffic and a REACH link carries the session plane only, so neither is a hello target.
 * @param {Array<object>} links
 * @param {object} io
 * @returns {number} how many hello frames went out
 */
function refreshHellos(links, io) {
  let sent = 0;
  for (const link of (Array.isArray(links) ? links : [])) {
    if (!link || link.closed || !link.ready || !link.socket) continue;
    if (link.kind !== 'control' || io.isReach(link)) continue;
    if (sendHello(link, io)) sent += 1;
  }
  return sent;
}

/**
 * The hello for a CONTROL link that just completed its handshake, plus — on the FIRST such link — the
 * one registry subscription (lazy, so a process with no control link never loads the registry here).
 */
function onControlHello(link, io) {
  sendHello(link, io);
  _io = io;
  if (_unsubscribe) return;
  try {
    _unsubscribe = require('./registry-change-listeners').onRegistryChanged(() => {
      if (_io) refreshHellos(_io.links(), _io);
    });
  } catch (error) {
    // REPORT: without the hook a box still hears the roster on its next reconnect — nothing else changes.
    io.report(`registry hello refresh unavailable: ${error?.message || error}`);
  }
}

/** Test seam: drop the subscription so a test that armed it leaks no listener. */
function _resetForTests() {
  if (_unsubscribe) _unsubscribe();
  _unsubscribe = null;
  _io = null;
}

module.exports = { sendHello, refreshHellos, onControlHello, _resetForTests };
