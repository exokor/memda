'use strict';

// Protocol completeness.
//
// The runtime-reset merge introduced protocol/message-table.json as the
// single source of truth for every WS wire type, but the curated s2c inventory
// it shipped with was never claimed exhaustive (see its own header comment).
// This dropped at least two types the server still sends and the client still
// handled at the time -- `terminal-reactivate-required` (ack-stall heal) and
// `terminal-protocol-incompatible` (build-skew guard) -- silently: nothing
// failed, the client just never got the message a live incident needed.
// Later re-verified
// `terminal-reactivate-required` as genuinely dead (zero senders in
// server.js/lib/) and deleted its client dispatch case; only
// `terminal-protocol-incompatible` still needs this test's coverage.
//
// This test scans the two real emission surfaces mechanically instead of
// trusting the curated list:
//   1. the client's live dispatcher (`_dispatchWebSocketMessage`'s switch,
//      reusing the same extraction bin/generate-ws-client-live-golden.js uses
//      for lint/ws-client-live-golden.json) -- every case label is a real s2c
//      type by construction, since the client only reaches it via msg.type.
//   2. a best-effort scan of server.js + lib/** for `type: '...'` literals
//      passed directly to the send primitives (_wsSend, _sendWsJsonBounded,
//      broadcastToAll, broadcastToSession) -- this cannot see every indirect
//      payload-builder (many messages are assembled in a variable well before
//      the send call), so it is a floor, not a ceiling; the dispatcher scan
//      above is what actually proves completeness.
//
// RED on base name `terminal-protocol-incompatible`.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { buildLiveGolden } = require('../bin/generate-ws-client-live-golden');

const ROOT = path.resolve(__dirname, '..');
const TABLE_PATH = path.join(ROOT, 'protocol', 'message-table.json');

function walkJsFiles(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsFiles(full, out);
    else if (full.endsWith('.js')) out.push(full);
  }
  return out;
}

// Anchors on the send primitives every message ultimately routes through
// (server.js's own _wsSend choke point, and the three thin wrappers that
// forward straight into it: _sendWsJsonBounded, broadcastToAll,
// broadcastToSession). A literal `type: '...'` found right after the call is
// almost always that call's own payload (the convention in this codebase
// puts `type` first in the object).
const SEND_ANCHOR_RE = /\b(?:_wsSend\(\s*[\w.]+\s*,\s*|_sendWsJsonBounded\(\s*[\w.]+\s*,\s*|broadcastToAll\(\s*|broadcastToSession\(\s*[\w.]+\s*,\s*[\w.]+\s*,\s*)/g;
// Message types are commonly kebab-case ('terminal-cursor-normalized') -- the
// hyphen must be in the allowed set, or every hyphenated type literal silently fails this
// filter and both scans below quietly stop finding the overwhelming majority of real types.
const TYPE_LITERAL_RE = /^[a-zA-Z][\w.-]*$/;
const WINDOW = 1200;
// Every call shape this file anchors on, in one place -- used both as the
// send-primitive/worker-IPC anchor itself AND as the "another call started" boundary that
// stops a window scan from crossing into an unrelated NEXT call's payload (the bug that
// misattributed 'serialize-bootstrap', a headlessWorker.postMessage payload two statements
// after an anchored `_wsSend(ws, gate.result, ...)` whose own payload was a variable, not an
// inline object -- the naive flat-window scan happily walked past it into the next call).
const ANY_CALL_BOUNDARY_RE = /\b(?:_wsSend|_sendWsJsonBounded|broadcastToAll|broadcastToSession|postMessage|postTransport)\(/g;

// Finds, for each anchor match, the first `type: '...'` literal that appears before either
// the window closes OR another one of the recognized call shapes starts -- whichever is
// sooner. This keeps a call whose payload is a bare variable (no inline `type:` of its own)
// from silently absorbing the NEXT unrelated call's type literal.
function scanTypeLiteralsAfterAnchors(text, anchorRe) {
  const found = new Set();
  let match;
  anchorRe.lastIndex = 0;
  while ((match = anchorRe.exec(text))) {
    const searchStart = match.index + match[0].length;
    ANY_CALL_BOUNDARY_RE.lastIndex = searchStart;
    const nextCall = ANY_CALL_BOUNDARY_RE.exec(text);
    const boundary = nextCall ? nextCall.index : text.length;
    const windowEnd = Math.min(match.index + WINDOW, boundary);
    if (windowEnd <= searchStart) continue;
    const window = text.slice(searchStart, windowEnd);
    const typeMatch = window.match(/type:\s*'([^']+)'/);
    if (typeMatch && TYPE_LITERAL_RE.test(typeMatch[1])) found.add(typeMatch[1]);
  }
  return found;
}

function scanServerSentTypes() {
  const files = [path.join(ROOT, 'server.js'), ...walkJsFiles(path.join(ROOT, 'lib'))];
  const found = new Set();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const type of scanTypeLiteralsAfterAnchors(text, SEND_ANCHOR_RE)) found.add(type);
  }
  return found;
}

function scanClientDispatchedTypes() {
  const indexSource = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  return new Set(buildLiveGolden(indexSource).union);
}

// A `msg.type === '...'` check inside server.js's `headlessWorker.on(
// 'message', ...)` listener is NOT a WS client message -- it discriminates worker->main
// thread IPC (postMessage/postTransport payloads from lib/**/workers/**), a completely
// different channel that reuses the same `{ type, ... }` shape by convention. The message
// table only governs the browser<->server WS wire; a type that is only ever posted from a
// worker must never be flagged "dead" for lacking a WS sender/listener.
const WORKER_IPC_ANCHOR_RE = /\bpost(?:Message|Transport)\(\s*\{?\s*/g;

function scanWorkerIpcTypes() {
  const files = [...walkJsFiles(path.join(ROOT, 'lib')), ...walkJsFiles(path.join(ROOT, 'workers'))];
  const found = new Set();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const type of scanTypeLiteralsAfterAnchors(text, WORKER_IPC_ANCHOR_RE)) found.add(type);
  }
  return found;
}

test('every server-sent WS type reachable via the send primitives is registered in the message table', () => {
  const table = JSON.parse(fs.readFileSync(TABLE_PATH, 'utf8')).types;
  const tableKeys = new Set(Object.keys(table));
  const sent = scanServerSentTypes();
  const missing = [...sent].filter((type) => !tableKeys.has(type)).sort();
  assert.deepEqual(missing, [], `unregistered server-sent WS type(s): ${missing.join(', ')}`);
});

test('every type the client dispatcher (or its Memda live module) handles is registered in the message table', () => {
  const table = JSON.parse(fs.readFileSync(TABLE_PATH, 'utf8')).types;
  const tableKeys = new Set(Object.keys(table));
  const dispatched = scanClientDispatchedTypes();
  const missing = [...dispatched].filter((type) => !tableKeys.has(type)).sort();
  assert.deepEqual(missing, [], `unregistered client-dispatched WS type(s): ${missing.join(', ')}`);
  // 'terminal-protocol-incompatible' (the build-skew guard) is the surviving type the
  // runtime-reset merge silently dropped; must be caught here. 'terminal-reactivate-required'
  // (ack-stall heal) was re-verified dead by the delivery-path reset --
  // zero senders anywhere in server.js/lib/ -- and its dispatch case is deleted, so it is no
  // longer expected to appear in the live dispatcher.
  assert.ok(dispatched.has('terminal-protocol-incompatible'));
});

test('terminal-cursor-normalized is worker IPC, not a WS type -- its handler must stay, not be registered', () => {
  // lib/headless-term-service.js:~2441 still does
  // `postTransport({ type: 'terminal-cursor-normalized', ... })` -- a live worker->main
  // postMessage, asserted by tests/state-sync-grid-extract.test.js. server.js's
  // `headlessWorker.on('message', ...)` listener consumes it into recordSessionDiagnostic.
  // Neither side of that is the browser<->server WS wire, so this type belongs in NEITHER
  // protocol/message-table.json NOR the client dispatcher -- it must simply keep working.
  const workerIpcTypes = scanWorkerIpcTypes();
  assert.ok(workerIpcTypes.has('terminal-cursor-normalized'),
    'terminal-cursor-normalized must be found as a worker postMessage/postTransport payload');
  const table = JSON.parse(fs.readFileSync(TABLE_PATH, 'utf8')).types;
  assert.equal(Object.prototype.hasOwnProperty.call(table, 'terminal-cursor-normalized'), false,
    'a worker-IPC-only type does not belong in the WS message table');
  const dispatched = scanClientDispatchedTypes();
  assert.equal(dispatched.has('terminal-cursor-normalized'), false,
    'a worker-IPC-only type has no browser-side dispatcher case');
  const serverText = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(serverText, /if \(msg\.type === 'terminal-cursor-normalized'\) \{\s*\n\s*recordSessionDiagnostic\(msg\.sessionId, 'terminal-cursor-normalized'/,
    'the worker-message handler must stay live, not be deleted as if it were a dead WS type');
});

test('worker-IPC scan finds real payloads beyond the one case under review', () => {
  // Guards against WORKER_IPC_ANCHOR_RE silently regressing to zero matches (e.g. a future
  // refactor renaming postTransport/postMessage call sites) -- that would make the previous
  // test pass for the wrong reason (an empty set trivially "has" nothing to misclassify).
  const workerIpcTypes = scanWorkerIpcTypes();
  assert.ok(workerIpcTypes.size >= 5,
    `expected several distinct worker-IPC payload types, found ${workerIpcTypes.size}`);
});

// Moved here from the old server-wiring test file (the delivery-path reset deleted that file's
// other tests along with the ack-stall heal ladder's reactivate rung -- this one is unrelated,
// just co-located with the same dispatcher this file already scans).
test('an unknown ws message type is silently ignored by the client dispatcher (safe to send before a handler is added)', () => {
  const indexSrc = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const start = indexSrc.indexOf('function _dispatchWebSocketMessage(msg) {');
  assert.ok(start >= 0, 'the ws dispatcher must still exist under this name');
  const switchIdx = indexSrc.indexOf('switch (msg.type) {', start);
  // The dispatcher now runs envelope decode/validation (warn-mode
  // for every type) before the switch -- widened from 200 to bound that addition without
  // letting the preamble grow unboundedly.
  assert.ok(switchIdx >= 0 && switchIdx - start < 1200);
  // Find the switch's matching close by brace-depth walk from its opening brace.
  const openIdx = indexSrc.indexOf('{', switchIdx);
  let depth = 0;
  let closeIdx = -1;
  for (let i = openIdx; i < indexSrc.length; i += 1) {
    if (indexSrc[i] === '{') depth += 1;
    else if (indexSrc[i] === '}') {
      depth -= 1;
      if (depth === 0) { closeIdx = i; break; }
    }
  }
  assert.ok(closeIdx > openIdx, 'must be able to locate the switch body');
  const switchBody = indexSrc.slice(openIdx, closeIdx + 1);
  assert.doesNotMatch(switchBody, /^\s*default:/m, 'the dispatcher must have no default case -- an unknown type is a silent no-op, not a throw/warn');
});
