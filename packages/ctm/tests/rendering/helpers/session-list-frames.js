'use strict';
/*
 * Render specs
 * observe the session list through the CLIENT'S OWN delta reconstruction.
 *
 * The desktop page declares `caps: ['sessions-delta']` (public/index.html:4439), so
 * after the first full `sessions` frame the server sends `sessions-delta` frames
 * `{type:'sessions-delta', listSeq, baseSeq, upsert, remove, order, asOf}` and the PAGE rebuilds the
 * full row set through `window.CTMSessionListDelta.resolveMessage` (public/index.html:4251).
 *
 * A spec that filters the page socket on `type === 'sessions'` therefore sees only the first frame.
 * This helper runs exactly the same reconstruction the page runs (`createState`/`resolveFrame`, the
 * pure core both consumers share — public/js/core/session-list-delta-client.js) on a cursor of its
 * own, and hands every row-reading site the same shape it saw before: the full `{...msg,
 * type:'sessions', sessions: rows}` message.
 *
 * Seeding: `resolveFrame(null, delta, send)` returns `{state: pendingResync(), message: null}`
 * — a delta with no base is a GAP (session-list-delta-client.js:343-347), and the client can only
 * wait for the next full `sessions` frame (the gap state drops the rest of the burst). The page's own
 * cursor is a module-private closure variable with no getter (`Object.freeze`d export list,
 * session-list-delta-client.js:366-372), so a late observer CANNOT seed from it. The page-side
 * observer is therefore installed at DOCUMENT START (`addInitScript`), where it sees the exact same
 * frame stream the page's own cursor starts from — the first `sessions` frame seeds it — and a site
 * that installs after the page's first list must solicit one itself (`{type:'list'}`, which the
 * server always answers with the full list: server/parts/42-active-session.js `handleList`).
 *
 * The observer NEVER sends: the page owns the resync, so `resolveFrame` gets a no-op `send` and a gap
 * is reported as `null` instead of asking the server for a list a second time.
 */

/** The delta module, as the node side of a spec loads it (`module.exports = api`, UMD). */
function loadSessionListDeltaApi() {
  // The specifier must stay a literal: this repo's dynamic-require ratchet counts a computed
  // specifier as a site the test planner cannot follow (lint/dynamic-require-baseline.json).
  return require('../../../public/js/core/session-list-delta-client.js');
}

/**
 * A session-list observer over the delta module's own pure core.
 *
 * `resolve(msg)` returns the full `sessions` message for a `sessions` or `sessions-delta` frame,
 * `null` for a gap (a delta whose base the cursor does not name — the caller must wait for the next
 * full frame), and `undefined` for any other frame type.
 *
 * @param {{resolveFrame: Function, createState: Function}} api the delta module
 */
function createSessionListObserver(api) {
  if (!api || typeof api.resolveFrame !== 'function') {
    throw new TypeError('createSessionListObserver: a CTMSessionListDelta-shaped api is required');
  }
  // The observer never sends: the page itself asks for the resync (see the file header).
  const noSend = () => {};
  let cursor = null;
  function resolve(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return undefined;
    if (msg.type !== 'sessions' && msg.type !== 'sessions-delta') return undefined;
    const resolved = api.resolveFrame(cursor, msg, noSend);
    cursor = resolved.state;
    return resolved.message === undefined ? null : resolved.message;
  }
  return {
    resolve,
    // Escape hatch for the unit check: the raw cursor the next frame will be resolved against.
    cursor: () => cursor,
  };
}

/*
 * The page-side twin, as source a spec passes to `page.addInitScript({ content })`. It installs the
 * SAME observer (createSessionListObserver, stringified below) over `window.CTMSessionListDelta`,
 * wraps `window.WebSocket` so every socket feeds it from its first frame, and exposes:
 *
 *   window.__ctmSessionListObserver.frames      every resolved message, in order
 *   window.__ctmSessionListObserver.onFrame(fn) call fn(msg) for each resolved message from now on
 *   window.__ctmSessionListObserver.resolve(msg) feed a frame by hand (rarely needed)
 *
 * The wrapper mirrors the shape already used by status-detector.spec.js and reconnect.spec.js: the
 * native constructor is preserved as the prototype (so `ws instanceof WebSocket` and `WebSocket.OPEN`
 * keep working) and the wrapper returns the native instance, so `window._ctmState.ws` identity is
 * unchanged.
 *
 * A resolved frame is DELIVERED in a microtask, not inside the wrapper's own listener. The wrapper's
 * listener is registered in the WebSocket constructor, i.e. before the page sets `ws.onmessage`
 * (public/index.html:4513), so delivering synchronously would sample `window._ctmState` a frame
 * EARLY — before the page's own `onSessionsList` had applied it. A microtask queued during the
 * message event runs after the page's handler AND after the continuation its `await` queued
 * (onSessionsList is async), which is the point a listener registered on the socket after the page's
 * handler already sampled at.
 */
const PAGE_OBSERVER_SOURCE = [
  '(function installCtmSessionListObserver() {',
  "  if (window.__ctmSessionListObserver) return;",
  '  var createSessionListObserver = ' + createSessionListObserver.toString() + ';',
  '  var frames = [];',
  '  var subscribers = [];',
  '  var inner = null;',
  '  function ensureInner() {',
  "    if (!inner) inner = createSessionListObserver(window.CTMSessionListDelta);",
  '    return inner;',
  '  }',
  '  function deliver(resolved) {',
  '    frames.push(resolved);',
  '    for (var i = 0; i < subscribers.length; i += 1) {',
  '      try { subscribers[i](resolved); } catch (error) { console.warn("[session-list-frames] subscriber threw", error); }',
  '    }',
  '  }',
  '  var api = {',
  '    frames: frames,',
  '    resolve: function (msg) {',
  '      var resolved = ensureInner().resolve(msg);',
  '      if (resolved) queueMicrotask(function () { deliver(resolved); });',
  '      return resolved;',
  '    },',
  '    onFrame: function (fn) {',
  '      subscribers.push(fn);',
  '      return function () { var i = subscribers.indexOf(fn); if (i >= 0) subscribers.splice(i, 1); };',
  '    },',
  '  };',
  '  window.__ctmSessionListObserver = api;',
  '  var NativeWebSocket = window.WebSocket;',
  '  function ObservedWebSocket() {',
  '    var ws = new NativeWebSocket(...arguments);',
  '    ws.addEventListener("message", function (event) {',
  '      var msg;',
  '      try { msg = JSON.parse(String(event.data)); } catch (error) { return; /* expected: a non-JSON frame is not a session list */ }',
  '      try { api.resolve(msg); } catch (error) { /* expected: the delta module has not loaded yet */ }',
  '    });',
  '    return ws;',
  '  }',
  '  ObservedWebSocket.prototype = NativeWebSocket.prototype;',
  '  Object.setPrototypeOf(ObservedWebSocket, NativeWebSocket);',
  '  window.WebSocket = ObservedWebSocket;',
  '})();',
].join('\n');

/**
 * Install the page-side observer BEFORE the page opens its socket. MUST be called before openCTM()
 * (Playwright's addInitScript applies to every later navigation).
 * @param {import('@playwright/test').Page} page
 */
async function installSessionListObserver(page) {
  await page.addInitScript({ content: PAGE_OBSERVER_SOURCE });
}

/**
 * The node-side twin: resolve every session-list frame the page's sockets receive through an observer
 * of its own, and hand each resolved full message to `onFrame`. Each socket gets a fresh cursor — a
 * new socket is always answered with a full list first (server/parts/42-active-session.js
 * `handleList`), exactly like the page's own cursor.
 * MUST be called before the socket is created (before openCTM).
 * @param {import('@playwright/test').Page} page
 * @param {(msg: object, socket: import('@playwright/test').WebSocket) => void} onFrame
 */
async function observeSessionListFrames(page, onFrame) {
  const api = loadSessionListDeltaApi();
  const listener = (socket) => {
    const observer = createSessionListObserver(api);
    socket.on('framereceived', (event) => {
      const raw = typeof event === 'string' ? event : event && event.payload;
      if (typeof raw !== 'string') return;
      let msg;
      try { msg = JSON.parse(raw); } catch { return; /* expected: a non-JSON frame is not a session list */ }
      const resolved = observer.resolve(msg);
      if (resolved) onFrame(resolved, socket);
    });
  };
  page.on('websocket', listener);
  // Returned so a caller that needs to stop observing can `page.off('websocket', listener)`.
  return listener;
}

module.exports = {
  loadSessionListDeltaApi,
  createSessionListObserver,
  installSessionListObserver,
  observeSessionListFrames,
  PAGE_OBSERVER_SOURCE,
};
