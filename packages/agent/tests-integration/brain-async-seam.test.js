'use strict';

const test = require('node:test');
const assert = require('node:assert');

// Hermetic: brain-async.js only requires brain.js at module load; it never
// calls initDb(). We must NOT invoke any wrapper for a real data op (that would
// trigger getDb() and require a live DB), so every assertion below is either
// structural or routed through a sentinel override that bypasses brain.js.
const brainModule = require('../brain');
const brainAsync = require('../brain-async');

// Pick a real function export to drive the override tests without touching a DB.
const SAMPLE_FN = Object.keys(brainModule).find((k) => typeof brainModule[k] === 'function');

test('every brain.js function export has an async wrapper (Promise-returning)', () => {
  const fnExports = Object.keys(brainModule).filter((k) => typeof brainModule[k] === 'function');
  assert.ok(fnExports.length > 100, `expected many function exports, got ${fnExports.length}`);
  for (const name of fnExports) {
    const wrapper = brainAsync[name];
    assert.strictEqual(typeof wrapper, 'function', `missing async wrapper for ${name}`);
    // Assert async-ness structurally rather than invoking (calling would init a DB).
    assert.strictEqual(
      wrapper.constructor.name, 'AsyncFunction',
      `${name} wrapper must be an async function`,
    );
  }
});

test('non-function exports are mirrored as live getters', () => {
  const constExports = Object.keys(brainModule).filter((k) => typeof brainModule[k] !== 'function');
  for (const name of constExports) {
    assert.strictEqual(brainAsync[name], brainModule[name], `mirror mismatch for ${name}`);
  }
});

test('configure() override is used (bypasses brain.js), then clearable', async () => {
  assert.ok(SAMPLE_FN, 'brain.js exposes at least one function export');
  const sentinel = '<<overridden>>';
  brainAsync.configure({ overrides: { [SAMPLE_FN]: () => sentinel } });
  assert.strictEqual(await brainAsync[SAMPLE_FN](), sentinel);
  assert.ok(brainAsync._overrides.has(SAMPLE_FN));

  // Passing a non-function clears the override → back to passthrough. We verify
  // structurally (the Map no longer holds it) rather than calling the wrapper,
  // which would now reach the real DB-backed brain.js function.
  brainAsync.configure({ overrides: { [SAMPLE_FN]: null } });
  assert.strictEqual(brainAsync._overrides.has(SAMPLE_FN), false);
});

test('reserved seam keys are not shadowed by brain.js exports', () => {
  assert.strictEqual(typeof brainAsync.configure, 'function');
  assert.ok(brainAsync._overrides instanceof Map);
});
