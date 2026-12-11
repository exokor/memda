'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

// _unconfirmedPatternWait was moved VERBATIM out of server.js into lib/idle-notify.js,
// where it reads server.js bindings as `_deps.<name>`; append the module with that seam prefix
// stripped (the same convention as the other extracted modules) so the function slice below still resolves.
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'idle-notify.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '');


function loadPreserveDecision() {
  const context = {};
  vm.runInNewContext(`${extractFunctionSource(server, '_unconfirmedPatternWait', { kind: 'function' }).text}\nthis.preserve = _unconfirmedPatternWait;`, context);
  return context.preserve;
}

test('only an unconfirmed pattern wait preserves turn and busy evidence', () => {
  const preserve = loadPreserveDecision();
  assert.equal(preserve('pattern', false), true);
  assert.equal(preserve('pattern', true), false);
  assert.equal(preserve('terminal-choice', true), false);
  assert.equal(preserve('provider', true), false);
});

// The other 3 tests in this file (live-confirmation hoisting, open-turn protection,
// dims-reassert capitulation) were pure text-only (no execution) and migrated to source
// pins lint/source-pins.json#b2-waiting-latch-* -- the liveConfirmed-hoisted-above-the-latch
// ordering assertion was dropped (indexOf ordering not pin-expressible).
