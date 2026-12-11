'use strict';

// WS message-type registry for the incremental _wsMessageHandler extraction.
// Mirrors lib/api-router.js's shape, but for `switch (msg.type)` instead of URL routes: a module that
// owns a slice of the WS surface registers its types here via
// registerWsHandlers(); server.js calls dispatchWs() once at the TOP of the
// switch, right after `_authorizeWsMessage`/`_requireCompatibleTerminalProtocol`
// have already run (dispatched handlers do NOT re-check auth/protocol — the
// caller in server.js has already gated the message before dispatchWs runs,
// exactly as the legacy switch cases did).
//
// A type stays live in the legacy switch until the SAME commit that
// registers it here also deletes the switch case — dual presence (a type
// both registered here AND still a `case` in server.js) is a parity-test
// failure, not a runtime preference, because whichever runs first wins
// silently (the switch, since dispatchWs is called before it).
//
// Handlers are `async (ctx, msg) => any`. `ctx` is built ONCE per WS
// connection in server.js's `wss.on('connection', ...)` handler and must
// carry ONLY the explicit fields a dispatched handler actually needs — see
// the ctx shape assembled at the `_wsMessageHandler` call site in server.js
// for the field-by-field justification of what's included.

const { recordCausalBoundary } = require('@memda/shared/causal-trace');

function normalizeType(type) {
  if (typeof type !== 'string' || !type) {
    throw new TypeError('ws-router: type must be a non-empty string');
  }
  return type;
}

class WsRouter {
  constructor() {
    this._all = []; // every handler descriptor, true insertion order (for listRegisteredWsTypes())
    this._byType = new Map(); // type -> descriptor
  }

  registerOne(groupName, type, handler) {
    if (!groupName || typeof groupName !== 'string') {
      throw new TypeError('registerWsHandler: groupName must be a non-empty string');
    }
    const normalizedType = normalizeType(type);
    if (typeof handler !== 'function') {
      throw new TypeError(`registerWsHandler(${groupName}, ${normalizedType}): handler must be a function`);
    }
    if (this._byType.has(normalizedType)) {
      throw new Error(`registerWsHandler(${groupName}): duplicate WS type registration: ${normalizedType}`);
    }
    const descriptor = { group: groupName, type: normalizedType, handler };
    this._byType.set(normalizedType, descriptor);
    this._all.push(descriptor);
  }

  registerMany(groupName, handlersByType) {
    if (!handlersByType || typeof handlersByType !== 'object') {
      throw new TypeError('registerWsHandlers: handlersByType must be an object');
    }
    for (const [type, handler] of Object.entries(handlersByType)) {
      this.registerOne(groupName, type, handler);
    }
  }

  async dispatch(ctx, msg) {
    const descriptor = msg && this._byType.get(msg.type);
    if (!descriptor) return false;
    recordCausalBoundary('ctm.viewer.event', descriptor.type);
    await descriptor.handler(ctx, msg);
    return true;
  }

  list() {
    return this._all.map((d) => ({ group: d.group, type: d.type }));
  }
}

const _router = new WsRouter();

// ---------------------------------------------------------------------------------------------
// Pre-dispatch hooks
//
// The ONE seam a relay needs. A machine-hub session lives on a REMOTE box, not in this process's
// `sessions` Map, so every message that NAMES such a session must be diverted before a
// local handler dereferences it. Rather than touch each lib/ws/*.js group, a module registers a
// hook here and `dispatchWs` offers it every inbound frame first (in registration order):
//
//   hook(ctx, msg) -> true   the hook handled it; the local dispatch is SKIPPED
//   hook(ctx, msg) -> false  not mine; the next hook, then the normal handler, runs
//
// Hooks are consulted OUTSIDE `WsRouter.dispatch` on purpose: `dispatch` is the pure registry
// primitive (unit-tested directly), and a hook is a deployment-level concern of the process's
// singleton. A hook that throws is REPORTED and treated as "not handled" — one broken relay must
// never take the whole WS surface down with it.
// ---------------------------------------------------------------------------------------------
const _preDispatchHooks = [];

function registerWsPreDispatchHook(name, hook) {
  if (!name || typeof name !== 'string') {
    throw new TypeError('registerWsPreDispatchHook: name must be a non-empty string');
  }
  if (typeof hook !== 'function') {
    throw new TypeError(`registerWsPreDispatchHook(${name}): hook must be a function`);
  }
  if (_preDispatchHooks.some((entry) => entry.name === name)) {
    throw new Error(`registerWsPreDispatchHook: duplicate hook name: ${name}`);
  }
  const entry = { name, hook };
  _preDispatchHooks.push(entry);
  return () => {
    const at = _preDispatchHooks.indexOf(entry);
    if (at >= 0) _preDispatchHooks.splice(at, 1);
  };
}

// SYNCHRONOUS on purpose: hooks return a plain boolean, so a message no hook claims (every local
// keystroke) reaches its handler in the same tick it always did — no added microtask.
function runWsPreDispatchHooks(ctx, msg) {
  for (const entry of _preDispatchHooks) {
    let handled = false;
    try {
      handled = entry.hook(ctx, msg);
    } catch (error) {
      // REPORT, then fall through: the relay is a routing optimization, never a gate — a hook
      // fault must degrade to the previous behaviour (the local handler), not drop the frame.
      console.error(`[ws-router] pre-dispatch hook ${entry.name} failed:`, error?.stack || error);
      handled = false;
    }
    if (handled === true) return true;
  }
  return false;
}

function listWsPreDispatchHooks() {
  return _preDispatchHooks.map((entry) => entry.name);
}

function registerWsHandler(type, handler) {
  _router.registerOne('_default', type, handler);
}

function registerWsHandlers(groupName, handlersByType) {
  _router.registerMany(groupName, handlersByType);
}

async function dispatchWs(ctx, msg) {
  if (runWsPreDispatchHooks(ctx, msg)) return true;
  return _router.dispatch(ctx, msg);
}

function listRegisteredWsTypes() {
  return _router.list();
}

module.exports = {
  registerWsHandler,
  registerWsHandlers,
  registerWsPreDispatchHook,
  listWsPreDispatchHooks,
  // The hub's session-inventory
  // fan-out offers each row to the same pre-dispatch hooks dispatchWs() runs, so a mirror row is
  // routed to its owner instead of being answered by the hub. No behaviour change here.
  runWsPreDispatchHooks,
  dispatchWs,
  listRegisteredWsTypes,
  WsRouter,
};
