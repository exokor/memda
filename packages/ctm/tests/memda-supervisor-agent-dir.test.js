'use strict';

// memdaDir() must be `<ctmDir>/../memda` in THIS (tools) tree.
//
// lib/memda-supervisor.js derives the sibling package from two STATIC __dirname walks
// (path.relative(path.resolve(__dirname, '..'), path.resolve(__dirname, '..', '..', 'memda'))).
// A repackaging or rename can move those paths, so the same expression can resolve to
// `<ctmDir>/../agent` in an exported product — which is why the walk is derived instead of
// hard-coding the sibling name (a hard-coded `'memda'` segment can point at a
// non-existent `packages/memda`, blocking the agent boot).
//
// This test locks the tools half through the one public path that hands memdaDir() out:
// getNativeDependencyStatus() passes it to nativeDeps.check(), an injectable seam — so the test
// touches no fs path, spawns nothing and starts no server. The export half is proven by evaluating
// the expression inside an exported tree.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createMemdaSupervisor } = require('../lib/memda-supervisor');

const ctmDir = path.join(__dirname, '..'); // packages/ctm/
const agentDirInTools = path.join(ctmDir, '..', 'agent');

test('memdaDir() handed to nativeDeps.check is <ctmDir>/../memda', async () => {
  const seen = [];
  const supervisor = createMemdaSupervisor({
    ctmDir,
    configDir: '/nonexistent/memda-supervisor-agent-dir',
    memdaPort: 49992,
    mcpMonitorIntervalMs: 0,
    nativeCheckIntervalMs: 0,
    nativeDeps: {
      async check(opts) { seen.push(opts.memdaDir); return { ok: true }; },
      shouldRebuild: () => false,
      async rebuild() { throw new Error('rebuild must not be called'); },
    },
  });

  await supervisor.getNativeDependencyStatus({ force: true });

  assert.equal(seen.length, 1, 'nativeDeps.check must run exactly once');
  assert.equal(seen[0], agentDirInTools);
  // The join must land on the REAL agent package dir, not merely spell `<ctmDir>/../memda`.
  assert.equal(path.resolve(seen[0]), path.resolve(__dirname, '..', '..', 'agent'));
});
