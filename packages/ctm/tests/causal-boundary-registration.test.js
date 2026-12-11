'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { END_9C_BOUNDARIES } = require('@memda/shared/causal-trace');

const ROOT = path.resolve(__dirname, '../../..');
const OWNER_BY_BOUNDARY = Object.freeze({
  'ctm.ws.ingress': 'packages/ctm/lib/ws-causal-context.js',
  'ctm.viewer.event': 'packages/ctm/lib/ws-router.js',
  'ctm.runtime.transition': 'packages/ctm/lib/runtime-causal-boundary.js',
  'ctm.runtime.obligation': 'packages/ctm/lib/memda-causal-headers.js',
  'memda.http.ingress': 'packages/agent/lib/http-causal-context.js',
  'memda.turn': 'packages/agent/coding/turn-ledger/recorder.js',
  'memda.tool': 'packages/agent/coding/turn-ledger/recorder.js',
  'memda.write': 'packages/agent/coding/turn-ledger/recorder.js',
  'memda.sse.outbound': 'packages/agent/lib/coding-turn-sse.js',
  'ctm.memda.inbound': 'packages/ctm/lib/memda-causal-headers.js',
  'ctm.ws.outbound': 'packages/ctm/lib/ws-causal-context.js',
});

test('every END-9C boundary has one explicit production registration', () => {
  assert.deepEqual(Object.keys(OWNER_BY_BOUNDARY), [...END_9C_BOUNDARIES]);
  for (const [boundary, relativePath] of Object.entries(OWNER_BY_BOUNDARY)) {
    const source = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
    assert.match(source, new RegExp(`recordCausalBoundary\\(\\s*['\"]${boundary.replaceAll('.', '\\.')}`), relativePath);
  }
});

test('both real server dispatchers and the durable-input/outbound call sites use the boundary adapters', () => {
  const ctmServer = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const memdaServer = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'packages/agent/server.js')));
  const ctmTurn = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'packages/ctm/lib/memda/turn.js')));
  const wsBroadcast = fs.readFileSync(path.join(ROOT, 'packages/ctm/lib/memda/ws-broadcast.js'), 'utf8');
  assert.match(ctmServer, /recordRuntimeTransition\([\s\S]*recordRuntimeInputAccepted/);
  assert.match(memdaServer, /runMemdaHttpRequest\(req, async \(\) =>/);
  // broadcastToSession's outbound record+serialize was extracted into
  // lib/memda/ws-broadcast.js's broadcastWsFrameToSession -- turn.js's hot
  // broadcast closure is a single call to it, not an inline recordCtmWsOutbound.
  assert.match(ctmTurn, /broadcastWsFrameToSession\(session, data, _wsSend\)/);
  assert.match(wsBroadcast, /recordCtmWsOutbound\(data\)/);
});

test('the WS causal-trace wrap is scoped OFF the input (typing-latency P0) message path', () => {
  const ctmServer = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  // `input` frames must dispatch unwrapped -- AsyncLocalStorage.run has measurable overhead and
  // this path runs on every keystroke. Every other WS message type still gets the causal wrap.
  assert.match(
    ctmServer,
    /msg\.type === 'input' \? dispatchWsMessage\(\) : runWsMessageWithTrace\(msg, dispatchWsMessage\)/,
  );
});
