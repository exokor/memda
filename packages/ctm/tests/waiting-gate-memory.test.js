'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

// Shard S11 moved checkIdleNotify (owner of the `heldByRecentEvidence` consumer loop) and the
// four private helpers VERBATIM out of server.js into lib/idle-notify.js, where they read
// server.js bindings as `_deps.<name>`; append the module with that seam prefix stripped (same
// convention as shards S6/S10) so the slices below still resolve against the moved bodies.
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'idle-notify.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '');


function loadGate() {
  let activelyGenerating = false;
  const context = {
    _providerActivelyGenerating: () => activelyGenerating,
    _providerRunningHoldMsForSession: () => 15_000,
  };
  vm.runInNewContext(`${extractFunctionSource(server, '_providerGenerationGateState', { kind: 'function' }).text}\nthis.gate = _providerGenerationGateState;`, context);
  return {
    gate: context.gate,
    setGenerating(value) { activelyGenerating = value; },
  };
}

test('recent Claude busy evidence holds the generating gate across a footer-less frame', () => {
  const harness = loadGate();
  const session = { _lastActivelyGeneratingAt: 1_000, _lastBusyStatusAt: 15_500 };
  assert.deepEqual({ ...harness.gate(session, '', 30_000) }, {
    activelyGenerating: false,
    heldByRecentEvidence: true,
  });
});

test('the memory gate expires after the provider hold', () => {
  const harness = loadGate();
  const session = { _lastBusyStatusAt: 14_000 };
  assert.deepEqual({ ...harness.gate(session, '', 30_001) }, {
    activelyGenerating: false,
    heldByRecentEvidence: false,
  });
});

test('live generation remains distinct from memory so blocking prompts are not suppressed by the hold', () => {
  const harness = loadGate();
  harness.setGenerating(true);
  assert.deepEqual({ ...harness.gate({}, 'live footer', 30_000) }, {
    activelyGenerating: true,
    heldByRecentEvidence: false,
  });

  const start = server.indexOf('function _idlePromptDetections(');
  const end = server.indexOf('function _providerTurnFinishedDetection', start);
  const body = server.slice(start, end);
  assert.match(body, /heldByRecentEvidence/);
  assert.match(body, /d\.reason === 'input'/,
    'the held-memory branch may suppress input only, never approval or choice');
});
