'use strict';

// @test-inputs: ../lib/population-readthrough.js ../lib/machine-registry.js ../server/init/13.js ../lib/machine-registry/

// The PRODUCTION composition must hand the
// read-through singleton a machine registry that can answer rows. `lib/machine-registry.js`
// `listMachines()` returns no rows without a db, so an unconfigured singleton refused every peer read
// with `population_read_source_unknown` (observed live on the hub for a pool member with
// an enabled registry row). This file executes the ACTUAL authored composition from server/init/13.js
// against the real read-through and the real registry module (with a fake db), and asks the real
// caller check about a hub-bridge link caller.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const readthrough = require('../lib/population-readthrough');
const machineRegistry = require('../lib/machine-registry');

const INIT_DIR = path.join(__dirname, '..', 'server', 'init');
const BOX_ID = 'ctm-box-composition-3456';
// The statement is found by its BODY, not by its require path: the published tree rewrites relative
// require paths, so a path literal here would not match the exported file.
const ANCHOR = '.configure({\n  machineRegistry: { listMachines: () => S.machineRegistry.listMachines(';

/** The authored composition statement, verbatim, from its first line to its closing `});`. */
function compositionSlice() {
  const source = fs.readFileSync(path.join(INIT_DIR, '13.js'), 'utf8');
  const at = source.indexOf(ANCHOR);
  assert.ok(at >= 0, 'server/init/13.js configures the read-through singleton with a registry facade');
  const begin = source.lastIndexOf('\n', at) + 1;
  assert.match(source.slice(begin, at), /population-readthrough'\)$/, 'the configured module is the read-through');
  const end = source.indexOf('\n});', begin);
  assert.ok(end > begin, 'the composition statement is closed');
  return source.slice(begin, end + '\n});'.length);
}

function linkCaller(peerInstanceId) {
  const template = readthrough.LINK_CALLER_TEMPLATE;
  return { headers: {}, ctmAuth: { ...template.ctmAuth, scopes: [...template.ctmAuth.scopes], peerInstanceId } };
}

const fakeDb = {
  listMachineRows: () => [{ instance_id: BOX_ID, display_name: 'box', url: 'http://box.invalid:3456', enabled: 1, health: 'reachable' }],
};
const pool = { isMember: (id) => id === BOX_ID, isCurrent: () => false, poolId: () => 'pool-composition', hasPool: () => true };

test.beforeEach(() => {
  readthrough._resetForTests();
  readthrough.configure({ pool });
});
test.after(() => readthrough._resetForTests());

test('without the composition a pool member with an enabled row is refused source_unknown (the measured defect)', () => {
  const verdict = readthrough.classifyCaller(linkCaller(BOX_ID));
  assert.equal(verdict.ok, false);
  assert.equal(verdict.body && verdict.body.code, 'population_read_source_unknown');
});

test('the authored server/init/13.js composition makes the same link caller a known peer', () => {
  const S = { machineRegistry, dbModule: fakeDb };
  // The composition names exactly one module; hand it the instance this file already loaded, after
  // proving the authored request resolves to that same file (no dynamic require in this test).
  const READTHROUGH_FILE = require.resolve('../lib/population-readthrough');
  const localRequire = (request) => {
    assert.equal(`${path.resolve(INIT_DIR, request)}.js`, READTHROUGH_FILE, `unexpected composition require ${request}`);
    return readthrough;
  };
  vm.runInNewContext(compositionSlice(), { S, require: localRequire });

  const verdict = readthrough.classifyCaller(linkCaller(BOX_ID));
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  assert.equal(verdict.kind, 'peer');
  assert.equal(verdict.peerInstanceId, BOX_ID);

  // The registry is read through the facade on every call (never a snapshot taken at composition).
  const other = readthrough.classifyCaller(linkCaller('ctm-not-a-member-3456'));
  assert.equal(other.ok, false);
  assert.equal(other.body && other.body.code, 'population_read_source_unknown');
});
