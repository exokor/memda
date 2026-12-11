'use strict';
// Pin a fixture-spawned CTM server's PROJECT ROOT to the fixture's own temporary repository.
//
// Why this file exists. The live `?machine=` cases in
// tests-integration/remote-machine-proxy.test.js boot TWO REAL servers through
// tests/helpers/server-fixture.js, and `GET /api/worktrees?cwd=<non-git>`
// (server/parts/51-compute-worktree.js:161-166) re-roots a non-git cwd onto the SERVER's project
// root — `S._projectRoot = path.resolve(S.__dirname, '..')`, server/init/12.js:381, no env knob —
// and then pays the rich-worktree fan-out over it (server/parts/39-handle-kill.js:610,
// `runCtm._runWorktreeWorkerOp('listRichWorktrees', { cwd: root }, { timeoutMs: 60_000 })`). That
// root is the checkout the server code lives in: this host's shared tools checkout, whose
// `git worktree list` held 1057 entries when this pin was written. One probe therefore cost ~60 s
// (the worker's whole budget, spent listing other people's worktrees) instead of the ~100 ms a
// handful of worktrees costs, and the file's runtime measured the HOST's worktree count rather
// than what it asserts.
//
// The pin reuses the seam the in-process tests already use — `S._projectRoot = mkRepo()` in
// tests-integration/worktree-cwd.test.js:480-541 — because a spawned child cannot be assigned to
// directly. Loaded through NODE_OPTIONS (the same channel the run's own env-guard/shield preloads
// ride), this runs before server.js requires its state module, so the pin is in place before
// server/init/12.js:381 assigns the module-relative root. The no-op setter is deliberate: that
// assignment must stay silent under 'use strict' (an accessor with no setter throws on assignment).
//
// NODE_OPTIONS reaches EVERY node process the fixture spawns (workers, session hosts, the run's own
// preloads), so the guard keeps this module inert everywhere but the server entry itself: only
// `node .../server.js` patches anything.
function pinProjectRoot() {
  const pin = String(process.env.CTM_TEST_PROJECT_ROOT_PIN || '').trim();
  if (!pin) return;
  if (!/(^|[\\/])server\.js$/.test(String(process.argv[1] || ''))) return;
  const state = require('../../server/state');
  Object.defineProperty(state, '_projectRoot', {
    configurable: true,
    enumerable: true,
    get: () => pin,
    // server/init/12.js assigns the module-relative root; the fixture's pin wins, silently.
    set() {},
  });
}

pinProjectRoot();
