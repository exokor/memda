'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const terminalInputAdmission = require('../lib/terminal-input-admission');
const { terminalInputAdmissionFacts, decideRawTerminalInput, shouldWakeDeferredOnRawInput } = terminalInputAdmission;

function session() {
  return { _launchPlanGeneration: 7 };
}

// Signature: drops the 3rd
// positional `gateRequired` argument and the gateRequired/terminalInput/leaseGranted fields.
test('terminal input facts preserve the exact message, session, and injected process generations', () => {
  assert.deepEqual(terminalInputAdmissionFacts(session(), {
    inputChannel: 'terminal', resumeGeneration: 7, processGeneration: 3,
  }, () => 3), {
    inputChannel: 'terminal',
    expectedResumeGeneration: 7, inputResumeGeneration: 7,
    expectedProcessGeneration: 3, inputProcessGeneration: 3,
  });
});

test('facts fail closed to process generation zero when no extractor is supplied', () => {
  assert.equal(terminalInputAdmissionFacts(session(), {
    inputChannel: 'terminal', resumeGeneration: 7, processGeneration: 3,
  }).expectedProcessGeneration, 0);
});

test('the duplicate legacy admission decision is deleted', () => {
  assert.equal(terminalInputAdmission.decideTerminalInputAdmission, undefined);
  assert.equal(typeof terminalInputAdmissionFacts, 'function');
});

test('non-terminal facts remain explicit for the aggregate authority', () => {
  assert.deepEqual(terminalInputAdmissionFacts(session(), {
    inputChannel: 'resume-prompt', resumeGeneration: 0, processGeneration: 0,
  }, () => 3), {
    inputChannel: 'resume-prompt',
    expectedResumeGeneration: 7, inputResumeGeneration: 0,
    expectedProcessGeneration: 3, inputProcessGeneration: 0,
  });
});

test('server raw terminal admission exhaustively uses only socket, hello, attached route, live PTY, and read-only facts', () => {
  const names = ['socketOpen', 'helloAccepted', 'routeAttached', 'ptyAlive', 'readOnly'];
  for (let bits = 0; bits < (1 << names.length); bits += 1) {
    const facts = Object.fromEntries(names.map((name, index) => [name, Boolean(bits & (1 << index))]));
    const expected = !facts.socketOpen || !facts.helloAccepted
      ? { allowed: false, reason: 'transport-unavailable' }
      : !facts.routeAttached || !facts.ptyAlive
        ? { allowed: false, reason: 'pty-unavailable' }
        : facts.readOnly
          ? { allowed: false, reason: 'read-only' }
          : { allowed: true, reason: null };
    assert.deepEqual(decideRawTerminalInput(facts), expected, JSON.stringify(facts));
  }
});

// A session
// whose process died under an open tab is left _restoreDeferred with ptyProcess = null, so every
// raw keystroke used to be refused terminal_input_pty_unavailable before the deferred wake ran.
// The wake rule is this ONE pure predicate -- true for exactly (raw, pty_unavailable, writable,
// deferred, not-parking), false for every single flip. decideRawTerminalInput checks ptyAlive
// BEFORE readOnly, so the read-only gate cannot come from the reason alone: a secondary viewer's
// keystroke on a deferred session is also refused pty_unavailable and must NOT wake it.
test('shouldWakeDeferredOnRawInput is true only for raw + pty_unavailable + writable + deferred + not-parking', () => {
  const base = {
    rawTerminalInput: true, rejectionReason: 'pty_unavailable', readOnly: false,
    restoreDeferred: true, parking: false,
  };
  assert.equal(shouldWakeDeferredOnRawInput(base), true);
  assert.equal(shouldWakeDeferredOnRawInput({ ...base, rawTerminalInput: false }), false,
    'non-raw (prompt-navigation/trusted-internal) input keeps its own path');
  assert.equal(shouldWakeDeferredOnRawInput({ ...base, rejectionReason: 'transport_unavailable' }), false,
    'a closed / pre-hello socket must never wake a session');
  assert.equal(shouldWakeDeferredOnRawInput({ ...base, rejectionReason: 'read_only' }), false,
    'a read-only rejection is never a wake');
  assert.equal(shouldWakeDeferredOnRawInput({ ...base, readOnly: true }), false,
    'a read-only secondary viewer must never respawn a session (the reason is pty_unavailable for it too)');
  assert.equal(shouldWakeDeferredOnRawInput({ ...base, restoreDeferred: false }), false,
    'a live-route session must never be woken by this predicate');
  assert.equal(shouldWakeDeferredOnRawInput({ ...base, parking: true }), false,
    'a parking session keeps its hold + terminal_input_pty_unavailable refusal');

  // Exhaustive over the four boolean/normalized facts the server passes.
  for (let bits = 0; bits < 32; bits += 1) {
    const facts = {
      rawTerminalInput: Boolean(bits & 1),
      rejectionReason: bits & 2 ? 'pty_unavailable' : 'transport_unavailable',
      readOnly: Boolean(bits & 4),
      restoreDeferred: Boolean(bits & 8),
      parking: Boolean(bits & 16),
    };
    assert.equal(
      shouldWakeDeferredOnRawInput(facts),
      facts.rawTerminalInput && facts.rejectionReason === 'pty_unavailable'
        && !facts.readOnly && facts.restoreDeferred && !facts.parking,
      JSON.stringify(facts),
    );
  }

  // Strict/absent facts: a truthy-but-not-true or missing fact never wakes a session, and an
  // ABSENT readOnly (the server's wrapper reports the field only when true) means "not read-only".
  assert.equal(shouldWakeDeferredOnRawInput({
    rawTerminalInput: 1, rejectionReason: 'pty_unavailable', restoreDeferred: 1, parking: 0,
  }), false);
  assert.equal(shouldWakeDeferredOnRawInput({}), false);
  assert.equal(shouldWakeDeferredOnRawInput({
    rawTerminalInput: true, rejectionReason: 'pty_unavailable', restoreDeferred: true, parking: false,
  }), true, 'an absent readOnly fact is not read-only');
});

// decideRawTerminalInput itself is untouched -- the wake is a separate predicate, and the
// extra wake facts never change a raw admission verdict (a live PTY stays allowed; the dead-PTY
// pty-unavailable verdict is what the wake branch in server.js now intercepts first).
test('decideRawTerminalInput is unchanged and ignores the wake facts', () => {
  assert.equal(typeof decideRawTerminalInput, 'function');
  assert.deepEqual(decideRawTerminalInput({
    socketOpen: true, helloAccepted: true, routeAttached: true, ptyAlive: true, readOnly: false,
    restoreDeferred: true, parking: true,
  }), { allowed: true, reason: null });
  assert.deepEqual(decideRawTerminalInput({
    socketOpen: true, helloAccepted: true, routeAttached: true, ptyAlive: false, readOnly: false,
    restoreDeferred: true, parking: false,
  }), { allowed: false, reason: 'pty-unavailable' });
});
