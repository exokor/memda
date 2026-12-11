'use strict';

const test = require('node:test');
const assert = require('node:assert');

// Hermetic: db-async.js only requires db.js at module load; it never calls
// initDb(). The parity assertions below use resolveTitleText (the title resolver's
// db-module face), a pure function that touches no database, so this suite needs
// no DB connection.
const dbModule = require('../db');
const dbAsync = require('../db-async');

test('every db.js function export has an async wrapper returning a Promise', async () => {
  const fnExports = Object.keys(dbModule).filter((k) => typeof dbModule[k] === 'function');
  assert.ok(fnExports.length > 100, `expected many function exports, got ${fnExports.length}`);
  for (const name of fnExports) {
    const wrapper = dbAsync[name];
    assert.strictEqual(typeof wrapper, 'function', `missing async wrapper for ${name}`);
    // Assert async-ness structurally rather than invoking the wrapper — calling
    // live db functions here would trigger a real DB init (side effects). An
    // `async (...) =>` always reports constructor name 'AsyncFunction', which
    // guarantees it returns a Promise without us calling it.
    assert.strictEqual(
      wrapper.constructor.name, 'AsyncFunction',
      `${name} wrapper must be an async function`,
    );
  }
});

test('non-function exports are mirrored as live getters', () => {
  const constExports = Object.keys(dbModule).filter((k) => typeof dbModule[k] !== 'function');
  for (const name of constExports) {
    assert.strictEqual(dbAsync[name], dbModule[name], `mirror mismatch for ${name}`);
  }
});

test('async wrapper preserves return value of a pure function (parity)', async () => {
  const row = { user_renamed: 1, title: 'Hello', first_message: 'ignored' };
  const sync = dbModule.resolveTitleText(row);
  const asyncVal = await dbAsync.resolveTitleText(row);
  assert.strictEqual(asyncVal, sync);
  assert.strictEqual(asyncVal, 'Hello');
});

test('configure() override is used, then clearable', async () => {
  const sentinel = '<<overridden>>';
  dbAsync.configure({ overrides: { resolveTitleText: () => sentinel } });
  assert.strictEqual(await dbAsync.resolveTitleText({ user_renamed: 1, title: 'x' }), sentinel);

  // Passing a non-function clears the override → back to passthrough.
  dbAsync.configure({ overrides: { resolveTitleText: null } });
  assert.strictEqual(await dbAsync.resolveTitleText({ user_renamed: 1, title: 'x' }), 'x');
});

test('reserved seam keys are not shadowed by db.js exports', () => {
  assert.strictEqual(typeof dbAsync.configure, 'function');
  assert.ok(dbAsync._overrides instanceof Map);
});
