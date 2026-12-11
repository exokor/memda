'use strict';

// A read-pool ADMISSION failure (the lane was full/paused, or the pool itself disabled) is a
// fact about the pool at that instant, never about the session's own data or its agent. One
// observed shape: a `deferred-restore-prepare-failed` event naming `readLaunchMetadata` --
// declared 'interactive' in lib/read-pool-op-registry.js, but _startDeferredRestoreSessionNow
// downgraded it to 'batch' for background-origin auto-resume, and the batch lane can be paused
// ENTIRELY under pressure.
//
// (1) the lane must always follow the op's own registry-declared class, regardless of launch
//     origin -- source-pinned against the real server.js text (never a re-implementation).
// (2) a prepare failure caused by pool ADMISSION must be tagged distinctly ('prepare_deferred',
//     retryable) rather than folded into the generic 'restore_prepare_failed' reason a bad
//     launch config gets -- exercised against the REAL derivation logic, not reimplemented.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function extractFunctionBody(source, marker) {
  const idx = source.indexOf(marker);
  assert.ok(idx >= 0, `expected to find ${marker} in server.js`);
  const braceStart = source.indexOf('{', source.indexOf(')', idx));
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(braceStart + 1, i);
    }
  }
  assert.fail('unbalanced braces while extracting ' + marker);
}

const startDeferredBody = extractFunctionBody(server, 'async function _startDeferredRestoreSessionNow(session, opts = {}) {');

// RED-FIRST: before this fix, the readLaunchMetadata call in this function carried
// `requestClass: RESUME_PRIORITY_LANE_ENABLED && _launchOrigin === 'background' ? 'batch' :
// undefined` -- a background-origin auto-resume was placed on the 'batch' lane, which can be
// paused entirely under pressure while the SAME op stays fully available on 'interactive'. This
// assertion is unreachable pre-fix by construction (the source used to contain that ternary).
test('RED: readLaunchMetadata inside the deferred-restore prepare never overrides requestClass to batch', () => {
  const readLaunchMetadataCallIdx = startDeferredBody.indexOf("_runReadPoolOp('readLaunchMetadata'");
  assert.ok(readLaunchMetadataCallIdx >= 0, 'expected the readLaunchMetadata call inside _startDeferredRestoreSessionNow');
  const callRegion = startDeferredBody.slice(readLaunchMetadataCallIdx, readLaunchMetadataCallIdx + 400);
  assert.doesNotMatch(callRegion, /requestClass/,
    'the lane must always follow the registry-declared class (interactive) -- no override for any launch origin');
  assert.doesNotMatch(startDeferredBody, /_launchOrigin/,
    'the now-dead background-origin lane variable must be retired along with the downgrade it fed');
});

test('the pool-admission error-code set exists and covers the queue-full/paused/disabled/breaker-open codes', () => {
  assert.match(server, /const READ_POOL_ADMISSION_ERROR_CODES = new Set\(\[/);
  const setLine = server.match(/const READ_POOL_ADMISSION_ERROR_CODES = new Set\(\[([^\]]*)\]\)/)[1];
  for (const code of ['QUEUE_FULL', 'CTM_READ_POOL_DISABLED']) {
    assert.ok(setLine.includes(code), `expected ${code} in READ_POOL_ADMISSION_ERROR_CODES`);
  }
});

// Exercises the REAL derivation logic (extracted verbatim from the catch block), not a
// reimplementation -- a fake QUEUE_FULL/CTM_READ_POOL_DISABLED error must produce code
// 'prepare_deferred', while an ordinary launch-config error keeps 'restore_prepare_failed'.
test('prepare-failure code derivation: pool-admission errors tag prepare_deferred, others stay restore_prepare_failed', () => {
  const setMatch = server.match(/const READ_POOL_ADMISSION_ERROR_CODES = new Set\(\[[^\]]*\]\);/)[0];
  const catchStart = server.indexOf('const _isReadPoolAdmissionFailure = READ_POOL_ADMISSION_ERROR_CODES.has');
  assert.ok(catchStart >= 0, 'expected the derivation logic inside the prepare-failure catch block');
  const catchEnd = server.indexOf('recordSessionDiagnostic(task.session_id,', catchStart);
  const derivation = server.slice(catchStart, catchEnd);
  assert.match(derivation, /'prepare_deferred'/);

  const fn = new Function(
    'error', 'LaunchPlanUnavailableError',
    `${setMatch}\n${derivation}\nreturn _prepareFailureCode;`,
  );
  class FakeLaunchPlanUnavailableError extends Error { constructor(code) { super(code); this.code = code; } }

  assert.equal(fn({ code: 'QUEUE_FULL' }, FakeLaunchPlanUnavailableError), 'prepare_deferred');
  assert.equal(fn({ code: 'CTM_READ_POOL_DISABLED' }, FakeLaunchPlanUnavailableError), 'prepare_deferred');
  assert.equal(fn({ code: 'CTM_READ_POOL_BREAKER_OPEN' }, FakeLaunchPlanUnavailableError), 'prepare_deferred');
  assert.equal(fn(new Error('some other failure'), FakeLaunchPlanUnavailableError), 'restore_prepare_failed');
  assert.equal(fn(new FakeLaunchPlanUnavailableError('launch_config_bad'), FakeLaunchPlanUnavailableError), 'launch_config_bad');
});

// Structural: the prepare-failure catch block must return false / never fall through to a spawn
// path -- i.e. the catch body still ends the function (return false) before reaching the code
// that commits to a live launch, for EVERY failure including the newly-tagged prepare_deferred.
test('structural: the prepare-failure catch always returns false before any spawn/outcome commit', () => {
  // Anchor updated: the catch body's first statement is _setDeferredRestoreStarting(...), not
  // the older `session._restoreStarting = false;` literal (drifted -- a later
  // change added retryable/detail computation to this same catch body).
  const catchStart = server.indexOf("} catch (error) {\n    _setDeferredRestoreStarting(session, false, 'PrepareFailed');");
  assert.ok(catchStart >= 0, 'expected the prepare-failure catch block');
  const catchBodyEnd = server.indexOf('\n  }\n  if (launchPlanResult?.status', catchStart);
  assert.ok(catchBodyEnd > catchStart, 'expected the catch block to close right before the post-Promise.all success path');
  const catchBody = server.slice(catchStart, catchBodyEnd);
  assert.match(catchBody, /return false;\s*$/, 'the catch block must terminate with return false, never proceed to spawn');
});
