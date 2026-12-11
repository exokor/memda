'use strict';

// `send()` returning
// false for an ADMITTED keystroke used to be a silent drop. It must instead be queued (cap
// 256 bytes, drop-and-count past the cap) and re-admitted/forwarded ONCE at the next
// hello-accepted flush -- the same "queue, don't drop" contract established for the
// readiness beacon, applied to the byte path itself. No wait is added to the write.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const runtime13Path = path.join(root, 'public', 'js', 'terminal', 'runtime-13.js');
const runtime13 = fs.readFileSync(runtime13Path, 'utf8');

const names = [
  '_queueTerminalInputSendRetry',
  '_reportTerminalInputSendFailedBeacon',
  '_flushTerminalInputSendRetryQueue',
  '_sendTerminalInputThroughResumeGate',
];
const combinedSource = names
  .map((name) => extractFunctionSource(runtime13, name, { kind: 'function', sourcePath: runtime13Path }).text)
  .join('\n\n');

function makeHarness({ sendResult = () => true } = {}) {
  const outbound = [];
  const sent = [];
  const session = { id: 's1', _id: 's1' };
  const sessions = new Map([[session.id, session]]);
  const wsState = { readyState: 3 }; // CLOSED by default
  const context = {
    Number, String, Math,
    state: { ws: wsState, sessions },
    send(message) {
      if (message.type === 'input') {
        const ok = sendResult(message);
        sent.push(message);
        return ok;
      }
      outbound.push(message);
      return true;
    },
    _admitTerminalProviderInput: (id) => ({ accepted: true, session: sessions.get(id), resumeState: null, resumeGeneration: 0, processGeneration: 0 }),
    _resumeStateForSession: () => null,
    _clientAgentTypeForSession: () => 'claude',
    _newTypingInteractionId: () => 'interaction-1',
    TERMINAL_INPUT_SEND_RETRY_QUEUE_MAX_BYTES: 256,
  };
  vm.createContext(context);
  vm.runInContext(combinedSource, context);
  return { context, outbound, sent, session, wsState };
}

test('an admitted keystroke whose send() fails is queued, not dropped', () => {
  const { context, sent, session } = makeHarness({ sendResult: () => false });
  const result = context._sendTerminalInputThroughResumeGate('s1', 'x', {});
  assert.equal(result, false);
  assert.equal(sent.length, 1, 'the write was attempted');
  assert.equal(session._terminalInputSendRetryQueue, 'x');
});

test('the queue caps at 256 bytes; overflow is dropped and counted, and beacons once on drop', () => {
  const { context, outbound, session } = makeHarness({ sendResult: () => false });
  context._sendTerminalInputThroughResumeGate('s1', 'a'.repeat(200), {});
  assert.equal(outbound.length, 0, 'no drop yet -- well under the cap');

  context._sendTerminalInputThroughResumeGate('s1', 'b'.repeat(100), {});
  assert.equal(session._terminalInputSendRetryQueue.length, 256, 'queue caps at 256 bytes');
  assert.equal(session._terminalInputSendRetryDropped, 44, 'the 44 bytes past the cap are dropped, not queued');

  const dropBeacons = outbound.filter((m) => m.event === 'input-send-failed' && m.details.flushed === false);
  assert.equal(dropBeacons.length, 1, 'exactly one beacon on the drop transition');
  assert.equal(dropBeacons[0].details.dropped, 44);
});

test('hello-accepted flush re-admits and forwards the queued bytes ONCE, then clears the queue, then beacons', () => {
  let ready = false;
  const { context, sent, outbound, session, wsState } = makeHarness({ sendResult: () => ready });
  context._sendTerminalInputThroughResumeGate('s1', 'ab', {});
  assert.equal(session._terminalInputSendRetryQueue, 'ab');
  const attemptsBeforeFlush = sent.length;

  // socket becomes usable
  wsState.readyState = 1;
  ready = true;
  context._flushTerminalInputSendRetryQueue();

  const forwardedAfterFlush = sent.slice(attemptsBeforeFlush).filter((m) => m.data === 'ab');
  assert.equal(forwardedAfterFlush.length, 1, 'the queued bytes are forwarded exactly once at flush');
  assert.equal(session._terminalInputSendRetryQueue, '', 'the queue is cleared after flush');
  assert.equal(session._terminalInputSendRetryDropped, 0);

  const flushBeacons = outbound.filter((m) => m.event === 'input-send-failed' && m.details.flushed === true);
  assert.equal(flushBeacons.length, 1);
  assert.equal(flushBeacons[0].details.bytes, 2);

  // flushing again with nothing queued sends nothing more
  context._flushTerminalInputSendRetryQueue();
  assert.equal(outbound.filter((m) => m.event === 'input-send-failed').length, 1);
});

test('the flush is a no-op while the socket is still not usable', () => {
  const { context, sent, session, outbound } = makeHarness({ sendResult: () => false });
  context._sendTerminalInputThroughResumeGate('s1', 'z', {});
  context._flushTerminalInputSendRetryQueue();
  assert.equal(session._terminalInputSendRetryQueue, 'z', 'still queued -- socket never opened');
  assert.equal(sent.filter((m) => m.data === 'z').length, 1, 'only the original attempt, no re-forward');
  assert.equal(outbound.filter((m) => m.details && m.details.flushed === true).length, 0);
});
