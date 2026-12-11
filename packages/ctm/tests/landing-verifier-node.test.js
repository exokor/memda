'use strict';
// The base/verifier rerun spawns
// `/bin/sh -c "node bin/run-test-suite.js …"` (train.baseReplayCommand). A landing runner launched on
// a node BELOW this repo's pin (`/usr/bin/node`, v18 / ABI 109) used to put its OWN directory first
// through `git.childEnv` → `git.withRunnerNode`, so that bare `node` resolved to v18 and
// `tools/lib-engines-preflight.js` refused every sqlite-touching test — the whole phase then read as a
// fresh red (`gate_failed`).
//
// The gate phases do not have this problem because `tools/test-gate.sh` PREPENDS the pinned runtime's
// directory (`dirname "$(bash tools/node-bin.sh)"`). `git.withRunnerNode` now does the same: the repo's
// PINNED runtime comes first (resolved through the repo's own `tools/node-bin.sh`, the single source of
// truth), the runner's own directory is kept right after it (the exit-127 fix), and
// the result never depends on which node launched the runner.
//
// This file stays in the UNIT tier: the ordering contract is exercised entirely through the injectable
// `pinnedDir`/`runnerDir` seam, so it spawns no runner, no host slot and (bar the one default-wiring
// assertion) no child process. Its static signals carry no `child_process` require or spawn call, which
// is what `tools/classify-test-tier.js` reads.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const git = require('../lib/landing/git');

const D = path.delimiter;
const RUNNER = '/usr/bin';
const PIN = '/opt/pinned-node/bin';
const join = (parts) => parts.join(D);

describe('git.withRunnerNode: the pinned runtime wins the child PATH', () => {
  test('a runner on a different node prepends the PINNED directory first, the runner directory second', () => {
    assert.equal(
      git.withRunnerNode(join(['/a', '/b']), { pinnedDir: PIN, runnerDir: RUNNER }),
      join([PIN, RUNNER, '/a', '/b']),
    );
  });

  test('an inherited PATH that already names the pinned dir later is reordered so PINNED is first', () => {
    assert.equal(
      git.withRunnerNode(join(['/a', PIN, RUNNER]), { pinnedDir: PIN, runnerDir: RUNNER }),
      join([PIN, RUNNER, '/a']),
    );
  });

  test('no directory is duplicated when the pinned dir is already first', () => {
    assert.equal(
      git.withRunnerNode(join([PIN, RUNNER, '/a']), { pinnedDir: PIN, runnerDir: RUNNER }),
      join([PIN, RUNNER, '/a']),
    );
  });

  // FAILURE PATH of the resolver this change added: when tools/node-bin.sh cannot be resolved,
  // pinnedNodeDir() answers null and the child PATH keeps the historical 2026-11-14 contract exactly.
  test('an unresolvable pin (null) falls back to the runner directory alone', () => {
    assert.equal(
      git.withRunnerNode(join(['/a', '/b']), { pinnedDir: null, runnerDir: RUNNER }),
      join([RUNNER, '/a', '/b']),
    );
    assert.equal(
      git.withRunnerNode(join([RUNNER, '/a']), { pinnedDir: null, runnerDir: RUNNER }),
      join([RUNNER, '/a']),
    );
    assert.equal(git.withRunnerNode(undefined, { pinnedDir: null, runnerDir: RUNNER }), RUNNER);
  });

  test('a pin equal to the runner node keeps the byte-for-byte historical behaviour', () => {
    const already = join(['/x', RUNNER]);
    assert.equal(git.withRunnerNode(already, { pinnedDir: RUNNER, runnerDir: RUNNER }), already);
    assert.equal(
      git.withRunnerNode(join(['/x']), { pinnedDir: RUNNER, runnerDir: RUNNER }),
      join([RUNNER, '/x']),
    );
  });
});

describe('git.childEnv: a child of the verifier resolves `node` to the pinned runtime', () => {
  test('PATH begins with the pinned directory, then the runner directory', () => {
    const env = git.childEnv(undefined, { pinnedDir: PIN, runnerDir: RUNNER });
    const parts = env.PATH.split(D);
    assert.equal(parts[0], PIN);
    assert.equal(parts[1], RUNNER);
  });

  test('the runner directory still reaches the child PATH (the exit-127 fix holds)', () => {
    const env = git.childEnv(undefined, { pinnedDir: PIN, runnerDir: RUNNER });
    assert.ok(env.PATH.split(D).includes(RUNNER), 'runner directory must remain on the child PATH');
  });

  test('an explicit extra.PATH still wins over both', () => {
    const env = git.childEnv({ PATH: '/only/this' }, { pinnedDir: PIN, runnerDir: RUNNER });
    assert.equal(env.PATH, '/only/this');
  });

  // WIRING: with no injected seam the child PATH always carries the runner's own node directory (the
  // 2026-11-14 127 invariant), and a pin that resolves to a DIFFERENT directory is FIRST. Both halves
  // hold whatever node launched the test, and on any tree where node-bin.sh resolves differently.
  test('with no injection the child PATH carries the runner directory, and a distinct pin is first', () => {
    const runnerDir = path.dirname(process.execPath);
    const parts = git.childEnv().PATH.split(D);
    assert.ok(parts.includes(runnerDir), 'runner node directory must be on the child PATH');
    const pin = git.pinnedNodeDir();
    if (pin && pin !== runnerDir) {
      assert.equal(parts[0], pin, 'a distinct pinned runtime must come first');
    }
  });
});
