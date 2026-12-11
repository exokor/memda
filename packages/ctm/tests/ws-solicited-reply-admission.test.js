'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ADMISSION_RESULTS,
  SOLICITED_REPLY_CHANNELS,
  classifyWsPayload,
  wsSend,
} = require('../lib/ws-send-admission');

function socket(visibility, bufferedAmount) {
  return {
    readyState: 1,
    bufferedAmount,
    clientVisibility: { state: visibility },
    sent: [],
    send(payload) { this.sent.push(JSON.parse(payload)); },
  };
}

test('solicited Memda history replies survive hidden and buffered clients', () => {
  assert.ok(SOLICITED_REPLY_CHANNELS.has('memda-history'));
  assert.equal(classifyWsPayload({ type: 'memda-history' }), 'interactive');
  for (const ws of [socket('hidden', 0), socket('visible', 300 * 1024)]) {
    const result = wsSend(ws, { type: 'memda-history', historyRequestId: 7, messages: [] }, {
      class: 'interactive',
      channel: 'memda-history',
    });
    assert.equal(result, ADMISSION_RESULTS.SENT);
    assert.equal(ws.sent.length, 1);
  }
});

test('paused-pool reply bursts produce one terminal frame per request on a hidden socket', () => {
  const ws = socket('hidden', 0);
  for (let requestId = 1; requestId <= 50; requestId += 1) {
    assert.equal(wsSend(ws, {
      type: 'memda-history', historyRequestId: requestId, messages: [],
      degraded: true, degradedReason: 'pool_paused',
    }, {
      class: 'interactive',
      channel: 'memda-history',
    }), ADMISSION_RESULTS.SENT);
  }
  assert.equal(ws.sent.length, 50);
  assert.deepEqual(ws.sent.map((frame) => frame.historyRequestId), Array.from({ length: 50 }, (_, index) => index + 1));
});
