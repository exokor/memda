'use strict';
const S = require('../state');
const fs = require('fs');
const path = require('path');

{ const __split_t = require('node:test'); S.test = __split_t.test; S.describe = __split_t.describe; S.after = __split_t.after; S.afterEach = __split_t.afterEach; }




{ const __split_t = require('child_process'); S.spawn = __split_t.spawn; S.spawnSync = __split_t.spawnSync; }

{ const __split_t = require('../../../../../tools/git-test-env'); S.sanitizedGitEnv = __split_t.sanitizedGitEnv; }
{ const __split_t = require('../../../../../tools/wait-for'); S.waitFor = __split_t.waitFor; }
S.lease = require('../../../lib/landing/lease');
{ const __split_t = require('../../../lib/landing/git'); S.mainWorktreeOf = __split_t.mainWorktreeOf; }
{ const __split_t = require('../../../tests/helpers/detached-fixture-env'); S.detachedFixtureNodeOptions = __split_t.detachedFixtureNodeOptions; }
// Runner hygiene (parts/01-mk-tmp.js): every `land` child starts a DETACHED runner that outlives it, so
// the file-level teardown — not the child's exit — is what stops them.
{ const __split_t = require('../parts/01-mk-tmp'); S.reapScratchRunners = __split_t.reapScratchRunners; }

S.CTM_ROOT = path.join(S.__dirname, '..');
S.LAND = path.join(S.CTM_ROOT, 'bin', 'land.js');

S.IDENTITY = {
  GIT_AUTHOR_NAME: 'Landing Sync Test',
  GIT_AUTHOR_EMAIL: 'landing-sync-test@example.com',
  GIT_COMMITTER_NAME: 'Landing Sync Test',
  GIT_COMMITTER_EMAIL: 'landing-sync-test@example.com',
};

S.tmpDirs = [];
S.children = new Set();

// Runner hygiene runs PER TEST as well as at the end: a runner left behind keeps polling and taking
// CPU for the whole rest of the file, and the file-level `after` is skipped entirely when the runner's
// silent-file stall guard kills this process mid-file (measured: killed after ~150 s of
// silence, `after` never ran). Reaping after every test keeps at most one test's runners alive, so a
// later, long test is not slowed by its predecessors' leaks. Same ownership guard, same fail-by-name.
S.afterEach(async () => {
  await S.reapScratchRunners();
});

S.after(async () => {
  for (const child of S.children) {
    try {
      child.kill('SIGKILL');
    } catch (error) {
      /* expected: the child already exited; killing it again is a no-op */
    }
  }
  // Every `land` child starts its runner detached (S.children holds only the CLI child, never the
  // runner), so the runners are reaped explicitly — SIGTERM, bounded, by name — before the scratch
  // trees they run in are removed. The removal is in `finally` so a runner that will not stop still
  // reports its own name instead of leaving the tmp dirs behind too.
  try {
    await S.reapScratchRunners();
  } finally {
    for (const dir of S.tmpDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        /* expected: best-effort cleanup of a scratch world under os.tmpdir() */
      }
    }
  }
});