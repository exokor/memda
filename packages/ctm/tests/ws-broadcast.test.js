'use strict';

// Task-7 review round 2: broadcastWsFrameToSession was extracted out of
// lib/memda/turn.js's broadcastToSession closure so the hot WS-broadcast
// path is a single call (one JSON.stringify, one causal record) instead of
// an inline require and multiple statements repeated per broadcast.

const test = require('node:test');
const assert = require('node:assert/strict');

const { resetCausalTraceForTests, causalTraceDiagnostics } = require('@memda/shared/causal-trace');
const { runWithRequestContext, currentRequestContext } = require('@memda/shared/request-context');
const { broadcastWsFrameToSession } = require('../lib/memda/ws-broadcast');

test('broadcastWsFrameToSession serializes the frame exactly once and sends the same payload to every open client', () => {
  const sent = [];
  const session = {
    clients: [
      { readyState: 1, id: 'open-1' },
      { readyState: 3, id: 'closed' },
      { readyState: 1, id: 'open-2' },
    ],
  };
  const wsSend = (client, payload) => sent.push({ client: client.id, payload });

  broadcastWsFrameToSession(session, { type: 'memda-response', id: 'session-1' }, wsSend);

  assert.equal(sent.length, 2, 'only readyState 1 (OPEN) clients receive the frame');
  assert.deepEqual(sent.map((row) => row.client), ['open-1', 'open-2']);
  assert.equal(sent[0].payload, sent[1].payload, 'every client receives the identical serialized string');
  assert.deepEqual(JSON.parse(sent[0].payload), { type: 'memda-response', id: 'session-1' });
});

test('broadcastWsFrameToSession records the ctm.ws.outbound causal boundary', () => {
  resetCausalTraceForTests();
  const session = { clients: [] };
  runWithRequestContext({ traceId: 'a'.repeat(32) }, () => {
    const traceId = currentRequestContext().traceId;
    broadcastWsFrameToSession(session, { type: 'probe-frame' }, () => {});
    const rows = causalTraceDiagnostics(traceId).rows;
    assert.ok(rows.some((row) => row.event === 'ctm.ws.outbound' && row.reason === 'probe-frame'));
  });
});
