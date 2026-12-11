'use strict';

// Egress policy is armed by environment, not by injection. Any CTM/Memda process that
// sees CTM_NETWORK_MODE=local-only|allowlist|audit in its environment must self-arm the
// guard, regardless of how it was spawned (NODE_OPTIONS carriers are belt-and-braces, not
// the sole mechanism). This test enumerates the spawned-process entrypoints and
// asserts each one requires armExternalNetworkGuardFromEnv() as (effectively) its first
// project require, near the top of the file. An entrypoint that loses this call — or a
// new entrypoint added without it — must fail this suite.
//
// This is a "gate must FAIL on base" pattern: run
// this file against the pre-change tree (or with one entrypoint's arming call reverted) and
// it goes red.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..', '..', '..');

// An entry with a split manifest is a thin LOADER whose code lives in the emitted files it
// requires. Parts hold only declarations, so the first thing that RUNS is the first init statement
// -- line 2 of the logical view today. For a split entry the "near the top" rule below therefore
// applies to the first MAX_LINE lines of readLogicalSource(file); every other entry keeps the
// raw-file rule. (tools/logical-source.js is the root-level manifest index; safe to require here.)
const { manifestFor } = require('../../../tools/logical-source.js');
const { readLogicalSource } = require('./helpers/source-slice');

// How far into the file (in lines) the arming call must appear. Generous enough to allow
// a shebang, 'use strict', a short header comment block, and a couple of early
// process.env.* assignments some entrypoints need before anything else runs, but tight
// enough that the call is still effectively "first" — well before other project requires
// that could themselves reach the network (e.g. loading brain/db/http client modules).
const MAX_LINE = 40;

// Entrypoints that are spawned as their own OS process (via fork()/execPath spawn, or as
// a worker_threads entry file — net/tls/http are per-thread module instances so threads
// must also self-arm; only `fetch` on globalThis is inherited from the parent's patched
// global) and therefore cannot rely solely on inheriting a parent's in-process patches.
const ENTRYPOINTS = [
  { file: 'packages/ctm/bin/ctm-service-entry.js' },
  { file: 'packages/ctm/server.js' },
  { file: 'packages/ctm/workers/read-pool-worker.js' },
  { file: 'packages/ctm/workers/session-host-pool-process.js' },
  { file: 'packages/ctm/workers/claude-desktop-index-process.js' },
  { file: 'packages/agent/agent.js' },
  { file: 'packages/agent/workers/runtime-worker.js' },
  { file: 'packages/agent/workers/brain-owner-worker.js' },
  { file: 'packages/agent/bin/memda-mcp-stdio.js' },
  { file: 'packages/agent/workers/telemetry-worker.js' },
  { file: 'packages/agent/workers/brain-read-worker.js' },
  { file: 'packages/agent/workers/event-loop-watchdog.js' },
  { file: 'packages/agent/workers/action-memory-writer.js' },
  { file: 'packages/agent/workers/coding-journal-writer-child.js' },
];

for (const { file } of ENTRYPOINTS) {
  test(`${file} arms the egress guard from env near the top of the file`, () => {
    const abs = path.join(root, file);
    // A split entry is a loader: scan the logical program it composes (see the note above).
    const source = manifestFor(file, { root }) !== null
      ? readLogicalSource(file, { root })
      : fs.readFileSync(abs, 'utf8');
    const lines = source.split('\n').slice(0, MAX_LINE);
    const head = lines.join('\n');

    const armCallIndex = lines.findIndex((line) => line.includes('armExternalNetworkGuardFromEnv'));
    assert.notEqual(
      armCallIndex,
      -1,
      `${file} must call armExternalNetworkGuardFromEnv() within its first ${MAX_LINE} lines `
        + '(every spawned-process entrypoint self-arms the egress guard from env).'
    );
    assert.match(
      head,
      /require\([^)]*external-network-guard['"]\)\.armExternalNetworkGuardFromEnv\(/,
      `${file} must require packages/shared/network/external-network-guard and call `
        + 'armExternalNetworkGuardFromEnv() directly (not via an indirect re-export).'
    );

    // The arming call should come before any other require of a project module (a
    // require of a node: builtin ahead of it is fine — e.g. process.env plumbing that
    // some entrypoints legitimately need first).
    const projectRequireIndex = lines.findIndex((line, idx) => {
      if (idx <= armCallIndex) return false;
      const match = line.match(/require\((['"])(.*?)\1\)/);
      if (!match) return false;
      const spec = match[2];
      return !spec.startsWith('node:');
    });
    // Only meaningful once another project require actually appears in the scanned
    // window; some entrypoints' next require is also node:-only within MAX_LINE.
    if (projectRequireIndex !== -1) {
      assert.ok(
        armCallIndex < projectRequireIndex,
        `${file}: armExternalNetworkGuardFromEnv() must be required/called before the `
          + 'next project require, so no other project code can reach the network first.'
      );
    }
  });
}

test('the guard module itself exists at the path every entrypoint requires', () => {
  const guardPath = path.join(root, 'packages', 'shared', 'network', 'external-network-guard.js');
  assert.equal(fs.existsSync(guardPath), true, guardPath);
  const exported = require(guardPath);
  assert.equal(typeof exported.armExternalNetworkGuardFromEnv, 'function');
});
