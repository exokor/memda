// @test-inputs: ../lib/github-session-context.js ../../shared/github-account-selection.js

'use strict';

// The selector-side
// evidence change. Two contracts:
//
//   Every `context_unavailable` throw in lib/github-session-context.js names its site with a
//          `hint` drawn from the exported frozen CONTEXT_UNAVAILABLE_HINTS set (source lint-test).
//   A caught settings-read failure surfaces as {code, hint, causeType} with the ORIGINAL
//          error reachable as `error.cause` and nothing of its message enumerable (no path leaks
//          into a diagnostic payload or a wire frame).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  CONTEXT_UNAVAILABLE_HINTS,
  causeTypeOf,
  createGithubSessionService,
} = require('../lib/github-session-context');
// The selector only runs on a primary/installed host: every other role is refused BEFORE any read
// (githubRoleBlocked), so a test that wants the selector path must declare one.
const PRIMARY = { instanceRole: 'primary' };
const { githubError } = require('@memda/shared/github-account-selection');

const SOURCE_PATH = path.join(__dirname, '..', 'lib', 'github-session-context.js');
const THROW_NEEDLE = "githubError('context_unavailable'";

// The fixed set, spelled out so a rename in the source cannot silently pass this test.
const EXPECTED_HINTS = Object.freeze([
  'machine_id',
  'db_module',
  'setting_read',
  'world_reader',
  'world_snapshot',
  'world_module',
  'world_store',
  'live_session',
  'owner_row',
  'worker_row',
  'role_blocked',
  'parent_resolver',
  'active_context',
  'settings_prefix',
  'env_contract',
]);

/** Every `githubError('context_unavailable' …)` call site with its paren-balanced argument text. */
function contextUnavailableCallSites(source) {
  const sites = [];
  let index = source.indexOf(THROW_NEEDLE);
  while (index !== -1) {
    const open = source.indexOf('(', index + 'githubError'.length);
    let depth = 0;
    let end = -1;
    for (let i = open; i >= 0 && i < source.length; i += 1) {
      if (source[i] === '(') depth += 1;
      else if (source[i] === ')') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    sites.push({
      line: source.slice(0, index).split('\n').length,
      args: end === -1 ? '' : source.slice(open + 1, end),
    });
    index = source.indexOf(THROW_NEEDLE, index + THROW_NEEDLE.length);
  }
  return sites;
}

test('CONTEXT_UNAVAILABLE_HINTS is the frozen set', () => {
  assert.ok(Array.isArray(CONTEXT_UNAVAILABLE_HINTS), 'not an array');
  assert.ok(Object.isFrozen(CONTEXT_UNAVAILABLE_HINTS), 'not frozen');
  assert.deepEqual([...CONTEXT_UNAVAILABLE_HINTS], [...EXPECTED_HINTS]);
});

test('every context_unavailable throw carries a hint from CONTEXT_UNAVAILABLE_HINTS', () => {
  const source = fs.readFileSync(SOURCE_PATH, 'utf8');
  const sites = contextUnavailableCallSites(source);
  assert.ok(sites.length > 0, 'source scan found no throw sites -- the needle or the file moved');
  for (const site of sites) {
    const hint = /hint:\s*'([^']*)'/.exec(site.args);
    assert.ok(hint, `github-session-context.js:${site.line} throws context_unavailable without a hint`);
    assert.ok(
      CONTEXT_UNAVAILABLE_HINTS.includes(hint[1]),
      `github-session-context.js:${site.line} hint '${hint[1]}' is not in CONTEXT_UNAVAILABLE_HINTS`,
    );
  }
});

test('every hint in the set is reachable from at least one call site', () => {
  const source = fs.readFileSync(SOURCE_PATH, 'utf8');
  const used = new Set();
  for (const site of contextUnavailableCallSites(source)) {
    const hint = /hint:\s*'([^']*)'/.exec(site.args);
    if (hint) used.add(hint[1]);
  }
  const unused = CONTEXT_UNAVAILABLE_HINTS.filter((hint) => !used.has(hint));
  assert.deepEqual(unused, [], `hints with no call site: ${unused.join(', ')}`);
});

test('causeTypeOf: code when machine-shaped, else name, else Error', () => {
  assert.equal(causeTypeOf(Object.assign(new Error('x'), { code: 'SQLITE_BUSY' })), 'SQLITE_BUSY');
  assert.equal(causeTypeOf(Object.assign(new Error('x'), { code: 'enoent' })), 'enoent');
  assert.equal(causeTypeOf(new TypeError('x')), 'TypeError');
  assert.equal(causeTypeOf({}), 'Error');
  assert.equal(causeTypeOf(null), 'Error');
  // A non machine-shaped code falls through to the name.
  assert.equal(causeTypeOf(Object.assign(new Error('x'), { code: 'E-NO ENT' })), 'Error');
  // Bounded: a name over 64 chars is not a usable type token.
  assert.equal(causeTypeOf(Object.assign(new Error('x'), { name: 'N'.repeat(65) })), 'Error');
});

test('githubError: cause is non-enumerable, causeType is bounded, hint is kept', () => {
  const original = Object.assign(new Error('x /secret/path'), { code: 'SQLITE_BUSY' });
  const error = githubError('context_unavailable', {
    hint: 'setting_read', cause: original, causeType: 'C'.repeat(80),
  });
  assert.equal(error.cause, original, 'cause identity');
  assert.equal(error.hint, 'setting_read');
  assert.equal(error.causeType.length, 64);
  assert.equal(Object.prototype.propertyIsEnumerable.call(error, 'cause'), false);
  assert.deepEqual(
    Object.keys(error).filter((key) => key === 'cause'),
    [],
    'cause must not be an own enumerable key',
  );
  assert.equal(error.message, 'Session context is unavailable.', 'the fixed message is untouched');
});

test('a settings-read failure yields {context_unavailable, setting_read, SQLITE_BUSY} with no path leak', async () => {
  const original = Object.assign(new Error('x /secret/path'), { code: 'SQLITE_BUSY' });
  const service = createGithubSessionService({
    ...PRIMARY,
    dbModule: {
      getSetting() { throw original; },
      setSetting() {},
    },
    getMachineId: () => 'm1',
    readWorld: async () => ({ ownerMachineId: 'm1', revision: 0, accounts: [], bindings: {} }),
  });

  let caught = null;
  try {
    await service.readLaunchInputs({ sessionId: 'hints-session-1' });
  } catch (error) {
    caught = error;
  }

  assert.ok(caught, 'readLaunchInputs must reject');
  assert.equal(caught.code, 'context_unavailable');
  assert.equal(caught.hint, 'setting_read');
  assert.equal(caught.causeType, 'SQLITE_BUSY');
  assert.equal(caught.cause, original, 'the original error is reachable in-process');
  assert.equal(JSON.stringify(caught).includes('/secret/path'), false, 'JSON.stringify leaked the cause message');
  assert.equal(Object.keys(caught).includes('/secret/path'), false);
  assert.equal(JSON.stringify(Object.keys(caught)).includes('/secret/path'), false);
});
