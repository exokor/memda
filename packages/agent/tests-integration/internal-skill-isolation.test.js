'use strict';
/**
 * Layer 2 regression: bundled skills run in a forked child process so a
 * `process.exit(1)` inside a bundled run.js cannot kill the parent
 * daemon. The historical bug was packages/agent/skills/_bundled/gws-workspace/
 * run.js calling `process.exit(1)` when no Google accounts were
 * configured — taking the entire daemon with it via skill-planner's
 * in-process require().
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let registry;
let tmpBundledDir;

function makeBundle(name, runJs) {
  const dir = path.join(tmpBundledDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'run.js'), runJs);
  return dir;
}

// The production factory for a bundle at <tmp>/<name>/run.js -- the exact object
// resolveInternalSkill's filesystem fallback would return for a bundle under the
// real skills/_bundled tree. Bundles live in os.tmpdir(), NOT in the repo: the
// commit gate runs lint concurrently with tests, and a transient
// skills/_bundled/_test_* dir made
// every tree-walking lint race an ENOENT (observed: ddl-outside-runner-lint FAIL).
function resolveBundle(name) {
  const modPath = path.join(tmpBundledDir, name, 'run.js');
  return { factory: registry._test.makeBundledFactory(modPath, name), source: 'bundled', modPath };
}

describe('bundled skill child-process isolation', () => {
  before(() => {
    registry = require('../skills/internal-skill-registry');
    tmpBundledDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-bundled-isolation-'));
  });

  after(() => {
    fs.rmSync(tmpBundledDir, { recursive: true, force: true });
  });

  it('isolates a bundled skill that calls process.exit(1) — daemon survives, error surfaces in result', async () => {
    makeBundle('_test_isolation_exit1', `
      module.exports = { run: () => {} }; // never reached
      console.error('about to exit 1');
      process.exit(1);
    `);
    const resolved = resolveBundle('_test_isolation_exit1');

    const logs = [];
    const result = await resolved.factory({ brain: null, log: (l) => logs.push(l) });

    // The daemon-equivalent test process is still alive (we got a result).
    // The result captures the failure as an error field — not a thrown
    // exception that would have skipped subsequent skills in the planner.
    assert.ok(result.error, 'expected error in result');
    assert.match(result.error, /exited code 1/);
    assert.strictEqual(result.exit_code, 1);
    assert.ok(logs.some((l) => l.includes('about to exit 1')), 'stderr should be forwarded to log');
  });

  it('isolates a bundled skill that throws synchronously at top level', async () => {
    makeBundle('_test_isolation_throws', `
      throw new Error('boom — top level');
    `);
    const resolved = resolveBundle('_test_isolation_throws');
    assert.ok(resolved);
    const result = await resolved.factory({ brain: null, log: () => {} });
    assert.ok(result.error, 'expected error');
    // Either non-zero exit OR signal — both indicate the child died and
    // we caught it cleanly.
    assert.ok(result.error.length > 0);
  });

  it('parses the last JSON-shaped stdout line as the result on clean exit', async () => {
    makeBundle('_test_isolation_ok', `
      console.log('some progress');
      console.log(JSON.stringify({ inserted: 5, updated: 0 }));
    `);
    const resolved = resolveBundle('_test_isolation_ok');
    const result = await resolved.factory({ brain: null, log: () => {} });
    assert.deepStrictEqual(result, { inserted: 5, updated: 0 });
  });

  // Deleted the two bundled-owner-RPC allowlist cases that used to
  // live here: the channel's only permitted operations were `listeningRead` /
  // `listeningWrite`, carried by the bundled `listening` skill, and both the
  // skill and the operations are gone. The refusal case below is the surviving
  // contract — no bundled child may reach the brain owner at all.

  it('rejects the retired training harvester operation over bundled owner IPC', async () => {
    const ownerClientModule = require('../lib/brain-owner-worker-client');
    const sent = [];
    ownerClientModule.setSharedBrainOwnerClient({ async brainCall() { throw new Error('must not be reached'); } });
    try {
      await registry._test.forwardBundledOwnerRpc({ connected: true, send(value, callback) { sent.push(value); callback?.(); } }, {
        channel: 'memda-owner-rpc', requestId: 'retired-op', operation: 'trainingHarvesterOperation', args: ['snapshot', {}],
      });
    } finally {
      ownerClientModule.setSharedBrainOwnerClient(null);
    }
    assert.equal(sent.length, 1);
    assert.equal(sent[0].ok, false);
    assert.match(sent[0].error, /not allowed/);
  });
});
