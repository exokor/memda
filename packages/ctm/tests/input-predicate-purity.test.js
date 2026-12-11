'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.join(__dirname, '..');
const POLICY_PATH = path.join(ROOT, 'public', 'js', 'terminal-input-policy.js');

const BANNED_IDENTIFIERS = [
  '_geometryClaimDispositionV2', '_terminalGeometryCorrectionPreparingV2',
  '_terminalGeometryClaimAwaitingV2', '_terminalGeometryInputLeaseCurrent',
  'measurementId', 'committed', 'geometry', 'measurement', 'render',
  'activation', 'stateSync', 'projection', 'reconnect', 'cover', 'paint', 'snapshot',
];

function policySlice() {
  const source = fs.readFileSync(POLICY_PATH, 'utf8');
  const start = source.indexOf('function decideTerminalInput(state) {');
  const end = source.indexOf('\n  return { decideTerminalInput };', start);
  assert.ok(start >= 0, 'decideTerminalInput must remain a named shared policy function');
  assert.ok(end > start, 'shared policy export boundary must remain discoverable');
  return source.slice(start, end);
}

test('shared terminal input predicate has no geometry, measurement, render, or activation dependency', () => {
  const slice = policySlice();
  assert.ok(slice.length > 250, 'policy slice unexpectedly collapsed');
  assert.match(slice, /socketReady[\s\S]*helloAccepted[\s\S]*routeLive[\s\S]*ptyAlive[\s\S]*readOnly/);
  assert.match(slice, /transport-unavailable[\s\S]*pty-unavailable[\s\S]*read-only/);
  for (const banned of BANNED_IDENTIFIERS) {
    assert.equal(slice.toLowerCase().includes(banned.toLowerCase()), false,
      `decideTerminalInput must not depend on ${banned}`);
  }
});

test('shared terminal input predicate source remains a non-trivial five-fact decision', () => {
  const slice = policySlice();
  assert.match(slice, /const \{ socketReady, helloAccepted, routeLive, ptyAlive, readOnly \} = state \|\| \{\}/);
  assert.match(slice, /if \(!socketReady \|\| !helloAccepted\)/);
  assert.match(slice, /if \(!routeLive \|\| !ptyAlive\)/);
  assert.match(slice, /if \(readOnly\)/);
  assert.match(slice, /return \{ allowed: true, reason: null \}/);
});
