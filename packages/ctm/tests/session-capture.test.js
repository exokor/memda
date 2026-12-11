'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SessionStream } = require('../lib/session-stream');
const { SessionCapture, normalizeStatus, statusFromServerMessage } = require('../lib/session-capture');

function makeUserEntry(text, timestamp = new Date().toISOString()) {
  return {
    type: 'user',
    timestamp,
    uuid: `u-${Date.now()}`,
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
    },
  };
}

test('normalizeStatus maps existing state-bus names to capture vocabulary', () => {
  assert.equal(normalizeStatus('busy'), 'running');
  assert.equal(normalizeStatus('resuming'), 'resuming');
  assert.equal(normalizeStatus('restore-starting'), 'resuming');
  assert.equal(normalizeStatus('waiting_input'), 'waiting');
  assert.equal(normalizeStatus('idle'), 'idle');
  assert.equal(normalizeStatus('bogus'), 'unknown');
});

test('statusFromServerMessage reuses existing WS lifecycle messages', () => {
  assert.deepEqual(statusFromServerMessage({
    type: 'session.status',
    id: 'ctm-1',
    working: false,
    source: 'terminal-prompt',
    timestamp: 1000,
  }), {
    sessionId: 'ctm-1',
    ctmSessionId: 'ctm-1',
    status: 'waiting',
    source: 'authoritative:terminal-prompt',
    reason: 'terminal-prompt',
    timestamp: 1000,
  });

  assert.equal(statusFromServerMessage({ type: 'approval-decision', sessionId: 'ctm-1', decision: 'approved' }).status, 'running');
  assert.equal(statusFromServerMessage({ type: 'approval-decision', sessionId: 'ctm-1', decision: 'escalated' }).status, 'waiting');
});

test('SessionCapture wraps SessionStream status without creating new storage', () => {
  const stream = new SessionStream({ ringSize: 10 });
  const capture = new SessionCapture({ sessionStream: stream });
  stream.linkSession('ctm-stream', 'agent-stream', null);
  const st = stream._state.get('agent-stream');
  st.lastActivity = Date.now() - 60000;
  st.lastPtyActivity = 0;
  st.lastJsonlActivity = 0;

  let row = capture.getAllStatuses().find((s) => s.sessionId === 'agent-stream');
  assert.ok(row);
  assert.equal(row.ctmSessionId, 'ctm-stream');
  assert.equal(row.status, 'idle');

  stream.feedPtyActivity('ctm-stream');
  row = capture.getAllStatuses().find((s) => s.sessionId === 'agent-stream');
  assert.equal(row.status, 'running');
  assert.equal(row.captureStatus, 'running');
  assert.ok(row.statusEvidence.some((e) => e.source === 'stream'));
});

test('SessionCapture projects waiting and resumes from existing server messages', () => {
  const capture = new SessionCapture();
  capture.ingestServerMessage({ type: 'session.status', id: 'ctm-wait', working: true, source: 'hook', timestamp: 1000 });
  assert.equal(capture.getStatus('ctm-wait').status, 'running');

  capture.ingestServerMessage({ type: 'waiting-for-input', id: 'ctm-wait', reason: 'approval', timestamp: 2000 });
  let status = capture.getStatus('ctm-wait');
  assert.equal(status.status, 'waiting');
  assert.ok(status.evidence.some((e) => e.source === 'waiting-for-input'));

  capture.ingestServerMessage({ type: 'session-resumed', id: 'ctm-wait', timestamp: 3000 });
  status = capture.getStatus('ctm-wait');
  assert.equal(status.status, 'running');
  assert.ok(!status.evidence.some((e) => e.source === 'waiting-for-input'));
});

test('SessionCapture does not require coding-agent hooks for terminal fallback status', () => {
  const capture = new SessionCapture();

  capture.ingestServerMessage({ type: 'session-resumed', id: 'ctm-no-hooks', timestamp: 1000 });
  let status = capture.getStatus('ctm-no-hooks');
  assert.equal(status.status, 'running');
  assert.ok(status.evidence.some((e) => e.source === 'session-resumed'));

  capture.ingestServerMessage({ type: 'waiting-for-input', id: 'ctm-no-hooks', reason: 'input', timestamp: 2000 });
  status = capture.getStatus('ctm-no-hooks');
  assert.equal(status.status, 'waiting');
  assert.ok(status.evidence.some((e) => e.source === 'waiting-for-input'));

  capture.ingestServerMessage({ type: 'session-resumed', id: 'ctm-no-hooks', timestamp: 3000 });
  status = capture.getStatus('ctm-no-hooks');
  assert.equal(status.status, 'running');
  assert.ok(!status.evidence.some((e) => e.source === 'waiting-for-input'));
});

test('SessionCapture keeps waiting projection over passive stream idle snapshots', () => {
  const capture = new SessionCapture();
  const now = Date.now();
  const priorActivity = now - 10 * 60 * 1000;
  capture.linkIdentity('ctm-passive', 'agent-passive');
  capture.ingestStatus({
    sessionId: 'ctm-passive',
    ctmSessionId: 'ctm-passive',
    status: 'running',
    source: 'pty-activity',
    reason: 'pty-activity',
    timestamp: priorActivity,
  });
  capture.ingestServerMessage({ type: 'waiting-for-input', id: 'ctm-passive', reason: 'input', timestamp: now - 1000 });
  capture.ingestStreamStatus({
    sessionId: 'agent-passive',
    ctmSessionId: 'ctm-passive',
    status: 'idle',
    reason: 'snapshot',
    timestamp: now,
  });

  const status = capture.getStatus('ctm-passive');
  assert.equal(status.status, 'waiting');
  assert.equal(status.lastActivity, priorActivity);
  assert.ok(status.evidence.some((e) => e.source === 'waiting-for-input'));
  assert.ok(status.evidence.some((e) => e.source === 'stream' && e.status === 'idle'));
});

test('SessionCapture does not treat waiting timestamps as activity', () => {
  const capture = new SessionCapture();
  const now = Date.now();
  capture.ingestStatus({
    sessionId: 'ctm-recent-fraud',
    ctmSessionId: 'ctm-recent-fraud',
    status: 'running',
    source: 'pty-activity',
    reason: 'pty-activity',
    timestamp: now - 2 * 60 * 60 * 1000,
  });

  capture.ingestServerMessage({
    type: 'waiting-for-input',
    id: 'ctm-recent-fraud',
    reason: 'input',
    timestamp: now,
  });

  const status = capture.getStatus('ctm-recent-fraud');
  assert.equal(status.status, 'waiting');
  assert.equal(status.lastActivity, now - 2 * 60 * 60 * 1000);
});

test('SessionCapture clears a transient terminal-prompt waiting once real activity follows (auto-mode)', () => {
  // Repro of the "running session stuck in Needs You" bug: an auto-mode session flashes the
  // between-turns composer prompt (terminal-prompt -> waiting), then keeps generating. Subsequent
  // snapshots only echo 'waiting' (same 'stream' key) but carry fresh pty activity. The stale
  // prompt-waiting must NOT keep the session in 'waiting'.
  const capture = new SessionCapture();
  const now = Date.now();
  capture.linkIdentity('ctm-trans', 'agent-trans');
  capture.ingestServerMessage({ type: 'session-resumed', id: 'ctm-trans', timestamp: now - 120000 }); // running
  capture.ingestServerMessage({ type: 'session.status', id: 'ctm-trans', working: false, source: 'terminal-prompt', timestamp: now - 110000 }); // transient prompt -> waiting latch
  // snapshots echo 'waiting' but real pty activity continued well after the prompt
  capture.ingestStreamStatus({ sessionId: 'agent-trans', ctmSessionId: 'ctm-trans', status: 'waiting', reason: 'snapshot', timestamp: now, lastPtyActivity: now - 1000 });

  const status = capture.getStatus('ctm-trans');
  assert.notEqual(status.status, 'waiting');
  assert.ok(status.lastActivity >= now - 1000); // real activity recorded despite the waiting echo
});

test('SessionCapture keeps waiting when a terminal-prompt has no activity after it (genuine stop)', () => {
  // Non-regression: a real prompt the agent is genuinely stopped at (no activity newer than the
  // prompt) must still project 'waiting'.
  const capture = new SessionCapture();
  const now = Date.now();
  capture.ingestServerMessage({ type: 'session-resumed', id: 'ctm-stop', timestamp: now - 120000 }); // running
  capture.ingestServerMessage({ type: 'session.status', id: 'ctm-stop', working: false, source: 'terminal-prompt', timestamp: now - 4000 }); // prompt, agent stops
  // snapshots echo waiting but carry NO newer activity than the prompt render itself
  capture.ingestStreamStatus({ sessionId: 'ctm-stop', ctmSessionId: 'ctm-stop', status: 'waiting', reason: 'snapshot', timestamp: now, lastPtyActivity: now - 4000 });

  assert.equal(capture.getStatus('ctm-stop').status, 'waiting');
});

test('SessionCapture: repeated waiting snapshots alone never sustain waiting after the agent moves on', () => {
  const capture = new SessionCapture();
  const now = Date.now();
  capture.linkIdentity('ctm-echo', 'agent-echo');
  capture.ingestServerMessage({ type: 'session.status', id: 'ctm-echo', working: false, source: 'terminal-prompt', timestamp: now - 200000 });
  // many snapshot echoes, each fresher, but real activity is newer than the prompt throughout
  for (let i = 5; i >= 1; i--) {
    capture.ingestStreamStatus({ sessionId: 'agent-echo', ctmSessionId: 'ctm-echo', status: 'waiting', reason: 'snapshot', timestamp: now - i * 1000, lastPtyActivity: now - 150000 });
  }
  assert.notEqual(capture.getStatus('ctm-echo').status, 'waiting');
});

test('SessionCapture links CTM IDs to agent transcript IDs', () => {
  const capture = new SessionCapture();
  capture.ingestServerMessage({ type: 'session.status', id: 'ctm-link', working: true, source: 'hook', timestamp: 1000 });
  capture.linkIdentity('ctm-link', 'agent-link');

  assert.equal(capture.resolveAgentSessionId('ctm-link'), 'agent-link');
  assert.equal(capture.getStatus('agent-link').ctmSessionId, 'ctm-link');
  assert.equal(capture.getStatus('agent-link').status, 'running');
});

test('SessionCapture merges agent-first evidence when CTM identity arrives later', () => {
  const capture = new SessionCapture();
  capture.ingestStreamStatus({ sessionId: 'agent-late', status: 'running', timestamp: 1000 });
  capture.linkIdentity('ctm-late', 'agent-late');

  assert.equal(capture.getStatus('ctm-late').status, 'running');
  assert.equal(capture.getStatus('agent-late').ctmSessionId, 'ctm-late');
  assert.equal(capture.getStatus('agent-late').agentSessionId, 'agent-late');
});

// The four status-bus verdict objects session-capture.js builds inline
// (session-resumed, stream unlink, removeSession, feedPtyActivity) must keep their exact keys AND key
// order once they are built through lib/session-status-ledger.js's sessionVerdict() constructor. These
// pins assert the objects the production code produced BEFORE the refactor, so the refactor is provably
// behaviour-preserving: an extra/missing/reordered key fails here.
test('T2-23 pin: session-resumed verdict object keys and order are pinned', () => {
  const verdict = statusFromServerMessage({ type: 'session-resumed', id: 'ctm-pin', timestamp: 4242 });
  const expected = {
    sessionId: 'ctm-pin',
    ctmSessionId: 'ctm-pin',
    status: 'running',
    source: 'session-resumed',
    reason: 'terminal-output',
    timestamp: 4242,
  };
  assert.deepStrictEqual(verdict, expected);
  assert.equal(JSON.stringify(verdict), JSON.stringify(expected));
});

test('T2-23 pin: stream unlink / removeSession / feedPtyActivity build their verdict objects with pinned keys and order', () => {
  // Capture the exact object each site hands to ingestStatus({...}) (its output), not the projected
  // record (a different, downstream shape).
  const unlink = [];
  const stream = new SessionStream({ ringSize: 10 });
  const fromStream = new SessionCapture();
  fromStream.ingestStatus = (input) => { unlink.push(input); return null; };
  fromStream.attachSessionStream(stream);
  stream.emit('unlink', { ctmSessionId: 'ctm-u', agentSessionId: 'agent-u' });
  assert.equal(unlink.length, 1, 'the unlink handler built exactly one verdict object');

  const removed = [];
  const fromRemove = new SessionCapture();
  fromRemove.ingestStatus = (input) => { removed.push(input); return null; };
  fromRemove.linkIdentity('ctm-r', 'agent-r');
  fromRemove.removeSession('agent-r');

  const pty = [];
  const fromPty = new SessionCapture();
  fromPty.ingestStatus = (input) => { pty.push(input); return null; };
  fromPty.feedPtyActivity('ctm-p');

  const unlinkExpected = {
    sessionId: 'agent-u', ctmSessionId: 'ctm-u', agentSessionId: 'agent-u', status: 'exited', source: 'stream', reason: 'session-exit', timestamp: unlink[0].timestamp,
  };
  const removedExpected = {
    sessionId: 'agent-r', ctmSessionId: 'ctm-r', agentSessionId: 'agent-r', status: 'exited', source: 'capture', reason: 'session-exit', timestamp: removed[0].timestamp,
  };
  const ptyExpected = {
    sessionId: 'ctm-p', ctmSessionId: 'ctm-p', status: 'running', source: 'pty-activity', reason: 'pty-activity', timestamp: pty[0].timestamp,
  };
  assert.deepStrictEqual(unlink[0], unlinkExpected);
  assert.deepStrictEqual(removed[0], removedExpected);
  assert.deepStrictEqual(pty[0], ptyExpected);
  // JSON.stringify equality pins key ORDER (deepStrictEqual does not).
  assert.equal(JSON.stringify(unlink[0]), JSON.stringify(unlinkExpected));
  assert.equal(JSON.stringify(removed[0]), JSON.stringify(removedExpected));
  assert.equal(JSON.stringify(pty[0]), JSON.stringify(ptyExpected));
  for (const object of [unlink[0], removed[0], pty[0]]) assert.equal(typeof object.timestamp, 'number');
});

test('SessionStream emits backwards-compatible events with normalized capture fields', (t) => {
  const stream = new SessionStream({ ringSize: 10 });
  const capture = new SessionCapture({ sessionStream: stream });
  t.after(() => stream.stop());
  const events = [];
  capture.on('capture-event', (evt) => events.push(evt));

  stream.linkSession('ctm-event', 'agent-event', null);
  const st = stream._state.get('agent-event');
  stream._processEntry('agent-event', st, makeUserEntry('Implement the capture adapter'));

  const evt = events.find((e) => e.type === 'user');
  assert.ok(evt);
  assert.equal(evt.schemaVersion, 1);
  assert.equal(evt.eventId, 'agent-event:0:user');
  assert.equal(evt.captureKind, 'message');
  assert.equal(evt.role, 'user');
  assert.equal(evt.source, 'claude-jsonl');
  assert.equal(evt.agentSessionId, 'agent-event');
  assert.equal(evt.ctmSessionId, 'ctm-event');
  assert.equal(evt.text, 'Implement the capture adapter');
  assert.equal(evt.data.text, 'Implement the capture adapter');
});
