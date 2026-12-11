'use strict';

// @test-inputs: ../server/parts/44-session-payload.js ../server/init/07.js
//
// No `require()` runs inside the per-row / per-session functions `_ownerQuestionsSpread`,
// `_pendingGrantsSpread` (server/parts/44-session-payload.js) and `ownerQuestionOpenCount`
// (server/init/07.js). The programs API used to be re-resolved on every call (927 ms of
// `internalModuleStat`); a later change resolves it once (cached on the shared server state `S`) and reads
// that cache on every later call.
//
//   Building 40 payloads triggers 0 require() calls of lib/api/programs after the first
//         (spy on `Module._load`, the function `require()` dispatches to on every call).
//
// The sources under test are the SHIPPED ones, compiled into a vm against a real `require` rooted at
// the owning file and a mock `S`. No port, no process, no timer, no wall-clock decision, and nothing
// written inside the tree.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

const { extractFunctionSource } = require('./helpers/source-slice');

const PART_44 = path.join(__dirname, '..', 'server', 'parts', '44-session-payload.js');
const INIT_07 = path.join(__dirname, '..', 'server', 'init', '07.js');
const PROGRAMS_SPEC = 'lib/api/programs';

const PAYLOAD_SOURCE = fs.readFileSync(PART_44, 'utf8');
const OWNER_Q_SPREAD = extractFunctionSource(PAYLOAD_SOURCE, '_ownerQuestionsSpread').text;
const GRANTS_SPREAD = extractFunctionSource(PAYLOAD_SOURCE, '_pendingGrantsSpread').text;
const INIT_SOURCE = fs.readFileSync(INIT_07, 'utf8');

// Count every `require('../../../tools/lib/api/programs')` the source under test makes, running `fn` under the
// counter. `Module._load` is what `require()` dispatches to on EVERY call (cache hit or miss), so a
// per-row require shows up here as one per row — exactly the waste this removes. (`Module._resolveFilename`
// would NOT: Node caches a repeated resolution of the same specifier, so it fires once regardless.)
function countProgramsRequires(fn) {
  const original = Module._load;
  let count = 0;
  Module._load = function (request) {
    if (String(request).endsWith(PROGRAMS_SPEC)) count += 1;
    return original.apply(this, arguments);
  };
  try {
    fn();
  } finally {
    Module._load = original;
  }
  return count;
}

// Compile the two shipped spreads into one vm context rooted at their owning file, so the `require`
// they call is a genuine module resolution for lib/api/programs.js.
function compileSpreads() {
  const sandbox = {
    S: {},
    require: Module.createRequire(PART_44),
    console: { error: () => {}, warn: () => {} },
  };
  return vm.runInNewContext(
    `${OWNER_Q_SPREAD}\n${GRANTS_SPREAD}\n({ owner: _ownerQuestionsSpread, grants: _pendingGrantsSpread })`,
    sandbox,
  );
}

describe('lib/api/programs is resolved once', () => {
  test('building 40 payload rows calls require(lib/api/programs) exactly once', () => {
    const spreads = compileSpreads();
    const count = countProgramsRequires(() => {
      for (let i = 0; i < 40; i += 1) {
        spreads.owner({ id: `s-${i}` });
        spreads.grants({ id: `s-${i}` });
      }
    });
    assert.equal(count, 1, '40 payload rows must resolve lib/api/programs once, not 40 times');
  });

  test('rows 2..40 add zero requires after the first', () => {
    const spreads = compileSpreads();
    const first = countProgramsRequires(() => spreads.owner({ id: 'first' }));
    const rest = countProgramsRequires(() => {
      for (let i = 0; i < 39; i += 1) spreads.owner({ id: `s-${i}` });
    });
    assert.equal(first, 1, 'the cold first call is the one require');
    assert.equal(rest, 0, 'and every later call is a cache hit');
  });

  test('a primed cache (S._programsApi already set) never calls require at all', () => {
    const sandbox = {
      S: { _programsApi: Module.createRequire(PART_44)('../../lib/api/programs') },
      require: () => { throw new Error('require must not run when the cache is warm'); },
      console: { error: () => {}, warn: () => {} },
    };
    const spreads = vm.runInNewContext(
      `${OWNER_Q_SPREAD}\n${GRANTS_SPREAD}\n({ owner: _ownerQuestionsSpread, grants: _pendingGrantsSpread })`,
      sandbox,
    );
    assert.doesNotThrow(() => {
      for (let i = 0; i < 40; i += 1) { spreads.owner({ id: `s-${i}` }); spreads.grants({ id: `s-${i}` }); }
    }, 'a warm cache takes the S branch and never reaches require');
  });
});

describe('the ownerQuestionOpenCount binding reads the same cache', () => {
  test('40 ownerQuestionOpenCount calls require lib/api/programs once', () => {
    const match = /ownerQuestionOpenCount:\s*(\(id\)\s*=>\s*\{[^}]*\})/.exec(INIT_SOURCE);
    assert.ok(match, 'the shipped binding is present in server/init/07.js');

    const sandbox = {
      S: {},
      require: Module.createRequire(INIT_07),
      console: { error: () => {}, warn: () => {} },
    };
    const binding = vm.runInNewContext(`(${match[1]})`, sandbox);
    const count = countProgramsRequires(() => {
      for (let i = 0; i < 40; i += 1) binding(`s-${i}`);
    });
    assert.equal(count, 1, '40 live-status reads must require lib/api/programs once, not 40 times');
  });

  test('neither source keeps a bare per-call require on these three sites', () => {
    assert.match(OWNER_Q_SPREAD, /S\._programsApi \|\| \(S\._programsApi = require\('\.\.\/\.\.\/lib\/api\/programs'\)\)/,
      '_ownerQuestionsSpread reads the S cache');
    assert.match(GRANTS_SPREAD, /S\._programsApi \|\| \(S\._programsApi = require\('\.\.\/\.\.\/lib\/api\/programs'\)\)/,
      '_pendingGrantsSpread reads the S cache');
    assert.match(INIT_SOURCE, /ownerQuestionOpenCount:[^\n]*S\._programsApi/,
      'ownerQuestionOpenCount reads the S cache');
  });
});

after(() => { /* the Module._load spy is restored inside countProgramsRequires */ });
