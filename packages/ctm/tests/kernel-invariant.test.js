'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { invariant, InvariantViolation, isDevOrTestProcess } = require('../lib/kernel');

test('invariant: true condition is a no-op', () => {
  assert.doesNotThrow(() => invariant(true, 'never'));
});

test('invariant: isDevOrTestProcess honors CTM_DEV_INSTANCE and NODE_ENV', () => {
  assert.equal(isDevOrTestProcess({ CTM_DEV_INSTANCE: '1' }), true);
  assert.equal(isDevOrTestProcess({ NODE_ENV: 'test' }), true);
  assert.equal(isDevOrTestProcess({ NODE_ENV: 'production' }), false);
  assert.equal(isDevOrTestProcess({}), false);
});

test('invariant: throws in dev/test env (default process.env has NODE_ENV=test under the runner)', () => {
  assert.throws(
    () => invariant(false, 'boom', { x: 1 }, { env: { NODE_ENV: 'test' } }),
    (err) => err instanceof InvariantViolation && err.message === 'boom' && err.ctx.x === 1,
  );
});

test('invariant: reports (does not throw) when not dev/test, and returns false', () => {
  const reported = [];
  const errorSink = { report: (scope, err, details) => reported.push({ scope, message: err.message, details }) };
  let result;
  assert.doesNotThrow(() => {
    result = invariant(false, 'guarded condition broke', { session: 's1' }, {
      env: { NODE_ENV: 'production' },
      errorSink,
      scope: 'my-scope',
    });
  });
  assert.equal(result, false);
  assert.equal(reported.length, 1);
  assert.equal(reported[0].scope, 'my-scope');
  assert.equal(reported[0].message, 'guarded condition broke');
});
