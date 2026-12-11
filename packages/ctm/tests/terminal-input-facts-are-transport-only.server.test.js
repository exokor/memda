'use strict';

// Exactly one predicate per side decides whether terminal bytes are admitted --
// on the server, decideRawTerminalInput over the five transport facts
// {socketOpen, helloAccepted, routeAttached, ptyAlive, readOnly}. No resume-attempt field
// (terminalInput*, gateRequired, leaseGranted, _terminalProviderEvidenceRequiredGeneration)
// may leak into that decision or onto the wire. This file pins the SERVER-side half of
// that contract (the client half is terminal-input-facts-are-transport-only.client.test.js,
// split so this half can go green here without the client changes).
//
// (a) is GREEN today: _serverRawTerminalInputDecision already calls decideRawTerminalInput
// with exactly the five transport facts. (b)/(c)/(d) are RED today: the second lease
// authority (lib/terminal-input-admission.js's terminalInputAdmissionFacts, the resume wire
// projection's terminalInputReady/terminalInputReadyAt/terminalInput fields, and
// lib/terminal-live-ack.js itself) all still exist. The retirement deletes them; this test must
// go green without being edited.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource, maskStringsAndComments } = require('./helpers/source-slice');

const CTM_ROOT = path.join(__dirname, '..');
const SERVER_PATH = path.join(CTM_ROOT, 'server.js');

// The literal passed to decideRawTerminalInput({...}) has no nested `{`/`}` in any of its
// values (only ternaries and boolean expressions) -- so once string/comment content is
// masked, the first `{` after the call token through the first matching top-level `}` is
// exactly that argument object, and top-level `key:` identifiers inside it are the facts
// literal's keys.
function objectLiteralKeysAfter(maskedText, originalText, marker) {
  const markerIndex = maskedText.indexOf(marker);
  assert.ok(markerIndex >= 0, `marker ${JSON.stringify(marker)} not found in extracted source`);
  const openBrace = maskedText.indexOf('{', markerIndex + marker.length);
  assert.ok(openBrace >= 0, `no "{" found after marker ${JSON.stringify(marker)}`);
  let braceDepth = 0;
  let closeBrace = -1;
  for (let i = openBrace; i < maskedText.length; i += 1) {
    if (maskedText[i] === '{') braceDepth += 1;
    else if (maskedText[i] === '}') {
      braceDepth -= 1;
      if (braceDepth === 0) { closeBrace = i; break; }
    }
  }
  assert.ok(closeBrace >= 0, `unbalanced braces after marker ${JSON.stringify(marker)}`);
  const slice = originalText.slice(openBrace + 1, closeBrace);
  const maskedSlice = maskedText.slice(openBrace + 1, closeBrace);
  const keys = [];
  // Top-level comma split, respecting (), [], and {} nesting inside property VALUES
  // (e.g. `routeAttached: ... && Array.isArray(session.clients) && session.clients.includes(ws)`
  // has a comma inside a call's parens -- a naive split on every comma would slice that
  // call's arguments apart as if they were separate properties).
  let depth = 0;
  let segStart = 0;
  const segments = [];
  for (let i = 0; i <= maskedSlice.length; i += 1) {
    const ch = i < maskedSlice.length ? maskedSlice[i] : ',';
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    else if (ch === ',' && depth === 0) {
      segments.push(maskedSlice.slice(segStart, i));
      segStart = i + 1;
    }
  }
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    const colonMatch = seg.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*:/);
    if (colonMatch) {
      keys.push(colonMatch[1]);
      continue;
    }
    // Shorthand property (e.g. `readOnly,` standing for `readOnly: readOnly`) -- the whole
    // trimmed segment is a bare identifier.
    const shorthandMatch = seg.match(/^([A-Za-z_$][A-Za-z0-9_$]*)$/);
    if (shorthandMatch) keys.push(shorthandMatch[1]);
  }
  return { keys, slice };
}

test('(a) _serverRawTerminalInputDecision facts literal is exactly the five transport facts (GREEN today)', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const fn = extractFunctionSource(source, '_serverRawTerminalInputDecision', { sourcePath: SERVER_PATH }).text;
  const masked = maskStringsAndComments(fn);
  const { keys } = objectLiteralKeysAfter(masked, fn, 'decideRawTerminalInput(');
  assert.deepEqual(
    [...keys].sort(),
    ['helloAccepted', 'ptyAlive', 'readOnly', 'routeAttached', 'socketOpen'].sort(),
    `_serverRawTerminalInputDecision must call decideRawTerminalInput with exactly the five transport facts, got: ${JSON.stringify(keys)}`,
  );
});

test('(b) terminalInputAdmissionFacts returns no lease/gate/terminalInput key (RED today)', () => {
  const { terminalInputAdmissionFacts } = require(path.join(CTM_ROOT, 'lib', 'terminal-input-admission.js'));
  const fakeSession = {
    _launchPlanGeneration: 3,
    _resumeAttemptState: { terminalInput: { state: 'granted' } },
  };
  const result = terminalInputAdmissionFacts(fakeSession, { inputChannel: 'terminal' });
  const offending = Object.keys(result).filter((k) => /lease|gateRequired|terminalInput/.test(k));
  assert.deepEqual(
    offending,
    [],
    `terminalInputAdmissionFacts must not carry a second (lease) authority alongside the ` +
    `transport-only decision -- found offending key(s): ${JSON.stringify(offending)} in ${JSON.stringify(result)}`,
  );
});

test('(c) the resume wire projection carries no terminalInputReady/terminalInputReadyAt/terminalInput key (RED today)', () => {
  const { createResumeAttempt, serializeResumeAttempt } = require(
    path.join(CTM_ROOT, 'lib', 'resume-attempt-state.js'),
  );
  const attempt = createResumeAttempt({ sessionId: 'fake-session', generation: 1 });
  const wire = serializeResumeAttempt(attempt);
  for (const key of ['terminalInputReady', 'terminalInputReadyAt', 'terminalInput']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(wire, key),
      false,
      `the resume wire projection (serializeResumeAttempt) must not carry the retired ` +
      `lease key "${key}"`,
    );
  }
});

test('(d) lib/terminal-live-ack.js is retired (RED today)', () => {
  const liveAckPath = path.join(CTM_ROOT, 'lib', 'terminal-live-ack.js');
  assert.equal(
    fs.existsSync(liveAckPath),
    false,
    `lib/terminal-live-ack.js (the live-frame-ack lease module, all six exports including ` +
    `CTM_TERMINAL_LIVE_ACK_INPUT) must be deleted, not merely unused -- it still exists at ${liveAckPath}`,
  );
});
