'use strict';
// @test-inputs: ../server.js ../server/
// On every hub reconnect the browser sends ONE `session-inventory` frame listing every session it
// holds -- box mirror ids included (public/index.html _sendSessionTransportInventory walks every
// state.sessions entry with a terminal). `handleSessionInventory` answered every row itself, so a
// box-owned id was told `session-not-found` by a machine that does not own it (hub telemetry burst
// 18:55:54Z: 8 box ids in one same-second fan-out). The hub never answers for a box
// session -- each row is offered to the relay pre-dispatch hook chain first, and only a row the
// relay did NOT claim is answered by the hub's own local handler, byte for byte as before.
//
// The hook chain is the REAL lib/ws-router.js chain (register + run), not a stub, so this test
// also pins the export added (`module.exports = { ..., runWsPreDispatchHooks, ... }`).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const wsRouter = require('../lib/ws-router');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { readLogicalSource } = require('./helpers/source-slice');

// The layout, never a spelling of it (tools/layout-literal-lint.js): the project directory comes
// from the one layout table -- the tools checkout's spelling here, `packages/ctm` in the OSS export.
const CTM_DIR = projectDirs(path.resolve(__dirname, '..', '..', '..')).ctm;

const INVENTORY_SIGNATURE = 'function handleSessionInventory(ws, msg, ctx) {';
// The part file is concatenated into server.js by the split manifest; the logical source is the
// same text the deferred-revive test extracts from, with the rewrites undone
// (`S.attachGeometry.handleTerminalBootstrap` -> `attachGeometry.handleTerminalBootstrap`).
const server = readLogicalSource(path.join(CTM_DIR, 'server.js'));

const unregisters = [];
function registerHook(name, hook) {
  unregisters.push(wsRouter.registerWsPreDispatchHook(name, hook));
}

test.after(() => {
  while (unregisters.length) unregisters.pop()();
  assert.deepEqual(wsRouter.listWsPreDispatchHooks().filter((name) => name.startsWith('wp2-inventory-')), [],
    'every hook this file registered must be unregistered');
});

function loadHandleSessionInventory() {
  const start = server.indexOf(INVENTORY_SIGNATURE);
  assert.ok(start >= 0, `could not find ${INVENTORY_SIGNATURE} in the logical server source`);
  const source = server.slice(start, server.indexOf('\nfunction _rebootstrapRoute', start));
  const localCalls = [];
  const context = {
    module: { exports: null },
    // The hub's own local answer for a row the relay did not claim.
    attachGeometry: {
      handleTerminalBootstrap: (ws, msg) => localCalls.push({ ws, msg }),
    },
    // The real chain dispatchWs() consults, so a hook registered here is the one the fan-out hits.
    runWsPreDispatchHooks: wsRouter.runWsPreDispatchHooks,
  };
  vm.createContext(context);
  vm.runInContext(`${source}\nmodule.exports = handleSessionInventory;`, context);
  return { handleSessionInventory: context.module.exports, localCalls };
}

test('a row the relay claims reaches the hook as a terminal-bootstrap and is NOT answered locally', () => {
  const offered = [];
  const ctx = { ws: { clientId: 'hub-socket-1' }, machineInstanceId: 'hub' };
  registerHook('wp2-inventory-claim-box-1', (hookCtx, msg) => {
    offered.push({ ctx: hookCtx, msg });
    return msg?.type === 'terminal-bootstrap' && msg.id === 'box-1';
  });
  const { handleSessionInventory, localCalls } = loadHandleSessionInventory();
  const ws = { readyState: 1, clientId: 'hub-socket-1' };

  handleSessionInventory(ws, {
    type: 'session-inventory',
    sessions: [{ id: 'box-1', lastAppliedSeq: 9 }, { id: 'local-1', lastAppliedSeq: 3 }],
  }, ctx);

  const claimed = offered.filter((entry) => entry.msg.id === 'box-1');
  // The incident assertion first: the hub-local handler must not see the box row at all.
  assert.deepEqual(localCalls.map((call) => call.msg.id), ['local-1'],
    'a claimed (box-owned) row must never reach the hub-local handleTerminalBootstrap');
  assert.equal(claimed.length, 1, 'the box row is offered to the relay hook exactly once');
  assert.equal(claimed[0].ctx, ctx, 'the hook sees the same ctx the dispatcher handed the fan-out');
  // The frame is built inside the vm realm, so compare its own enumerable fields (not its prototype).
  assert.deepEqual({ ...claimed[0].msg }, {
    type: 'terminal-bootstrap', id: 'box-1', lastAppliedSeq: 9, knownProcessGeneration: 0,
  });
});

test('an unclaimed row still reaches handleTerminalBootstrap with today\'s object', () => {
  registerHook('wp2-inventory-claim-nothing', () => false);
  const { handleSessionInventory, localCalls } = loadHandleSessionInventory();
  const ws = { readyState: 1 };
  const ctx = { ws };

  handleSessionInventory(ws, {
    type: 'session-inventory',
    sessions: [{ id: 'local-1', lastAppliedSeq: 3 }],
  }, ctx);

  assert.deepEqual(localCalls.map((call) => ({ ws: call.ws, msg: { ...call.msg } })), [{
    ws,
    msg: { type: 'terminal-bootstrap', id: 'local-1', lastAppliedSeq: 3, knownProcessGeneration: 0 },
  }]);
});

test('without ctx the fan-out is today\'s local-only path; invalid rows stay skipped', () => {
  // Claims everything: if the ctx gate were dropped, no row could reach the local handler.
  const offered = [];
  registerHook('wp2-inventory-claim-all', (_hookCtx, msg) => { offered.push(msg); return true; });
  const { handleSessionInventory, localCalls } = loadHandleSessionInventory();
  const ws = { readyState: 1 };

  handleSessionInventory(ws, {
    type: 'session-inventory',
    sessions: [
      { id: 'valid-1', lastAppliedSeq: 1 },
      { id: 'three-keys', lastAppliedSeq: 2, focused: true }, // Object.keys().length !== 2
      { id: 7, lastAppliedSeq: 2 },                          // non-string id
      { id: 'negative', lastAppliedSeq: -1 },                // negative seq
      { id: 'not-an-int', lastAppliedSeq: 1.5 },             // non-integer seq
      null,
      { id: 'valid-2', lastAppliedSeq: 0 },
    ],
  });

  assert.deepEqual(offered, [], 'no ctx: the pre-dispatch chain is not consulted at all');
  assert.deepEqual(localCalls.map((call) => ({ ...call.msg })), [
    { type: 'terminal-bootstrap', id: 'valid-1', lastAppliedSeq: 1, knownProcessGeneration: 0 },
    { type: 'terminal-bootstrap', id: 'valid-2', lastAppliedSeq: 0, knownProcessGeneration: 0 },
  ], 'every valid row keeps today\'s local fan-out; invalid rows are skipped');

  // Even with a ctx, a malformed frame and an over-long frame do nothing at all.
  const ctx = { ws };
  handleSessionInventory(ws, { type: 'session-inventory', sessions: 'nope' }, ctx);
  handleSessionInventory(ws, {
    type: 'session-inventory',
    sessions: Array.from({ length: 129 }, (_unused, index) => ({ id: `bulk-${index}`, lastAppliedSeq: 0 })),
  }, ctx);
  assert.deepEqual(localCalls.length, 2, 'no extra local fan-out for a malformed or over-long frame');
  assert.deepEqual(offered, [], 'no extra hook offers for a malformed or over-long frame');
});

test('wiring: the terminal-attach dispatcher hands ctx to the inventory fan-out', () => {
  // The fan-out can only route a mirror row if the registration passes its ctx through; this is
  // the line changed (lib/ws/terminal-attach.js:346).
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ws', 'terminal-attach.js'), 'utf8');
  assert.match(source,
    /'session-inventory': async \(ctx, msg\) => _deps\.handleSessionInventory\(ctx\.ws, msg, ctx\),/);
});
