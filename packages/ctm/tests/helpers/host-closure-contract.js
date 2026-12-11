'use strict';

// Host-closure contract assertions for the PARENT test process.
//
// Extracted verbatim from tests-integration/host-socket-protocol.test.js, which is frozen by
// lint/file-size-freeze.json, so that file can stay under its ceiling while the assertions keep
// their full strength. Nothing here is loaded by a session host: only the parent test process
// requires this module, so the host's own loaded set -- and therefore the closure hash under test --
// is untouched by anything in it.
//
// The GitHub growth this contract allows is EXPLICIT and NARROW: exactly the two PURE GitHub
// environment helpers this host's own startup closure actually loads, through one edge --
//   packages/shared/sandbox-cli-env.js -> packages/shared/github-session-env.js -> packages/shared/github-account-selection.js
// -- each pure at import time (node: builtins only, or the pure error-vocabulary sibling), so
// neither can drag the DB chain, approvals, credentials or account/provider state into the host.
// The base budget below is NOT raised for them: it keeps main's value -- the pre-feature 123 plus
// main's +1 for spawn-fork-stall (lib/process-launch.js) -- and is applied to the closure with
// only those two removed BY NAME, so any other growth (or a third GitHub module) fails here.

const assert = require('node:assert/strict');
const path = require('node:path');

// Repo root by marker walk (packages/shared/repo-root.js), never a hand-counted `__dirname` depth: the walk
// works in the tools layout and in the oss export, where this file moves to packages/ctm/tests/.
const { resolveRepoRoot } = require('@memda/shared/repo-root');
const { hashClosureFiles } = require('../../lib/host-closure-hash');
const { FLOOR_VERSION } = require('../../lib/host-control-protocol');
const { countLogicalModules } = require('./logical-module-count');

const REPO_ROOT = resolveRepoRoot(__dirname);

// Each identity comes from a LITERAL CJS specifier: the oss export rewrites module specifiers and
// tools/test-impact-graph.js resolves a literal `require.resolve(<static>)` exactly like
// `require(<static>)`, so the site is portable and planner-visible. `require.resolve` only resolves
// -- it never executes or initializes the module -- and no repository-layout string is spelled here.
const repoRelative = (absolutePath) => path.relative(REPO_ROOT, absolutePath).split(path.sep).join('/');

// The ONLY closure growth this feature is allowed, named exactly. packages/shared/github-paths.js reaches the
// host only through packages/agent/coding/agent-shell-env.js, which is not part of this host's startup
// closure (runtime evidence: subtest16 reports ONLY these two), so it is deliberately NOT named here
// -- the exact-set assertion below still refuses it if it ever turns up.
const FEATURE_PURE_GITHUB_HELPERS = Object.freeze([
  repoRelative(require.resolve('@memda/shared/github-session-env.js')),
  repoRelative(require.resolve('@memda/shared/github-account-selection.js')),
]);

// Live-data test isolation: every hermetic test child (this host included) preloads the
// live-data shield through NODE_OPTIONS (tools/lib-test-env.js). That is TEST-ENVIRONMENT code, not host
// code: a production host is spawned by the primary, whose env never carries the agent shield. Named
// here and excluded from the base budget below, exactly like the GitHub helpers above.
// The other NODE_OPTIONS preloads tools/lib-test-env.js adds to a test child (exit tripwire, A4 test-fs,
// CTM agent guard + env-guard) and the files those preloads themselves require (the guard's brand
// table, the agent launch guard, the parent-death watchdog) are the same kind of test-environment
// code: under bin/run-test-suite.js they put 7 files into this host's closure that a bare
// `node --test` child never loads (base 126 logical vs 119), so they are excluded by name too.
const TEST_ENV_PRELOADS = Object.freeze([
  repoRelative(require.resolve('@memda/shared/live-data-shield.cjs')),
  repoRelative(require.resolve('@memda/shared/live-data-guard.js')),
  repoRelative(require.resolve('create-memda/lib/brand.js')),
  repoRelative(require.resolve('../../../../tools/test-exit-tripwire.js')),
  repoRelative(require.resolve('../../../../tools/lib/a4-test-fs.js')),
  repoRelative(require.resolve('../../../../tools/lib-test-parent-watchdog.js')),
  repoRelative(require.resolve('../../lib/hermetic-agent-child-process-preload.js')),
  repoRelative(require.resolve('../../lib/hermetic-agent-launch-guard.js')),
  repoRelative(require.resolve('../env-guard.js')),
]);

// The DB chain must never come back into the host.
const BANNED_HOST_MODULES = Object.freeze([
  repoRelative(require.resolve('../../db.js')),
  repoRelative(require.resolve('../../approval-agent.js')),
  repoRelative(require.resolve('../../db-owner-client.js')),
]);

// This helper's own project directory: packages/ctm/ in tools, packages/ctm/ in the export.
const MIGRATIONS_PREFIX = `${repoRelative(path.join(__dirname, '..', '..', 'lib', 'migrations'))}/`;

// The pre-feature upper bound for the host closure (123), plus main's +1 spawn-fork-stall:
// lib/process-launch.js is a pass-through in the host (its broker parts load lazily) and pure.
// +1 native-Windows: the host's control endpoint goes through the platform seam
// (packages/shared/platform/local-endpoint.js, secure-fs.js and its fs-path.js; pure, node built-ins only).
// +1 native-Windows: packages/shared/platform/shell.js (the `windowsPty` descriptor in the host's
// `started` frame; pure, node built-ins only).
// +1 native-Windows: the host's stop path goes through packages/shared/platform/process-tree.js
// (pure, node built-ins only).
// +1 live full-screen mirror scrub: lib/host-handoff.js requires lib/restore-seed-modes.js
// (dropNormalUnderLiveAlt; pure, no requires).
// +2 typed-text freeze:
// a session host is what EMITS the state-sync frames the hub relays, so its frame emitter records
// per-delivery silence windows — lib/state-sync/delivery-silence.js, constructed unconditionally at
// lib/state-sync/frame-emitter.js:377 (reached from lib/terminal-bootstrap.js:14) — and its
// headless-term-service family tracks first-occurrence rows — lib/state-sync/drop-throttle.js, bound at
// lib/headless-term-service/init/01.js:5. Both pure; node built-ins only.
// +1 event-loop lag attribution: lib/host-loop-lag-sampler.js is how a session HOST
// reports its OWN event-loop lag; it can only live in the host process. Pure; node built-ins only.
// +1 platform seam: the host's stop path already goes through packages/shared/platform/process-tree.js
// above), which requires packages/shared/platform/proc-info.js (process-tree.js:11). Pure; node built-ins only.
// Measured baseLogicalModules at this tip is 131; the bound carries the same 1-module margin the
// previous one did.
// +5 pre-spawn launch-command wait: both host workers now require
// lib/agent-cli-update-wait.js -> lib/agent-cli-cache.js -> {lib/agent-definitions.js,
// lib/agent-upgrade-planner.js, lib/agent-cli-prefs.js}. They must be loaded before `ready` (the
// no-require-after-ready check below), so they cannot be lazy. Measured 137 at that tip; by the time of
// the pool-spawn change below the count had already reached the 138 bound, so that margin was gone.
// +2 pool spawn launch line: both host workers now also require lib/pty-launch-log.js, which
// requires lib/redact-secrets.js. Both load before `ready` (the same hoisted require line as the
// launch-path helpers above), so neither can be lazy, and neither is a split-plan family, so each
// counts one logical module. Measured 140.
// +1 restart-unreachable: both host workers now also require
// lib/session-host-preattach-input.js (the one pre-attach input queue + input-frame route), which
// requires lib/pty-input-writer.js -- already in the closure. It is hoisted on the same require line
// as pty-input-writer (workers/session-host-process.js:17, workers/session-host-pool-process.js:17)
// and constructed at module load (session-host-process.js:55), so it loads before `ready` and cannot
// be lazy without growing the loaded set after `ready` (the no-require-after-ready check below);
// it is not a split-plan family, so it counts one logical module. Measured 141.
const BASE_CLOSURE_BUDGET = 141;

function assertHostClosureContract(state) {
  assert.match(state.closureHash, /^[0-9a-f]{64}$/);
  assert.ok(state.closureFiles.length > 50, `closureFiles=${state.closureFiles.length}`);
  // The host's closure shrank from 288 files (db.js, migrations, approval-agent via wait-state) to ~90;
  // an upper bound, so a regression that re-imports the DB chain into the host fails here.
  console.log(`# host closure: 288 files before, now = ${state.closureFiles.length}`);

  // The feature's own growth, named file by file: each pure helper must be loaded ...
  for (const helper of FEATURE_PURE_GITHUB_HELPERS) {
    assert.ok(state.closureFiles.includes(helper), `${helper} (pure GitHub env helper) is missing from the host closure`);
  }
  // ... and nothing else GitHub-shaped may ride along: a third GitHub module here is a provider,
  // native, credential or account-state module (or the agent-shell-env path module this host does
  // not load), exactly what this refuses.
  const loadedGithubPaths = state.closureFiles.filter((file) => /github/i.test(file)).sort();
  assert.deepEqual(loadedGithubPaths, [...FEATURE_PURE_GITHUB_HELPERS].sort(), `GitHub modules in the host closure: ${loadedGithubPaths.join(', ')}`);

  // +1: lib/agent-capabilities.js now requires public/js/agent-command.js, the shared
  // command-word detector -- a pure module with no requires, so the DB-chain guard below is unaffected.
  // Only the two named pure helpers are accounted for; the rest of the host keeps main's bound.
  // Mechanical fragments consume one unit only under the complete current canonical CJS owner proof.
  const baseClosureFiles = state.closureFiles.filter((file) => !FEATURE_PURE_GITHUB_HELPERS.includes(file) && !TEST_ENV_PRELOADS.includes(file));
  const baseLogicalCount = countLogicalModules(baseClosureFiles, { root: REPO_ROOT });
  assert.ok(baseLogicalCount <= BASE_CLOSURE_BUDGET, `closureFiles=${state.closureFiles.length}, basePhysicalFiles=${baseClosureFiles.length}, baseLogicalModules=${baseLogicalCount}`); // +1 lockfile resolver (packages/shared/lockfiles.js), +1 surface-digest (lib/state-sync/frame-protocol.js), +1 spawn-fork-stall (lib/process-launch.js: a pass-through in the host, broker parts load lazily; all pure)
  for (const banned of BANNED_HOST_MODULES) {
    assert.ok(!state.closureFiles.includes(banned), `${banned} is in the host closure`);
  }
  assert.ok(!state.closureFiles.some((file) => file.startsWith(MIGRATIONS_PREFIX)), `${MIGRATIONS_PREFIX} is in the host closure`);
  assert.equal(state.floorVersion, FLOOR_VERSION);
  assert.equal(state.runtimeCompatibilityId, undefined);
  const t0 = process.hrtime.bigint();
  const diskHash = hashClosureFiles(state.closureFiles);
  console.log(`# real closure: ${state.closureFiles.length} files hashed in ${(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1)} ms`);
  assert.equal(diskHash, state.closureHash);
}


// Exercise the production assertion group against derived copies of the SAME real host state.
// No extra host, fabricated ownership, excluded physical hash input, or wider budget is admitted.
function assertHostClosureNegativeControls(state) {
  const withoutNamedHelper = state.closureFiles.filter((file) => file !== FEATURE_PURE_GITHUB_HELPERS[0]);
  assert.throws(() => assertHostClosureContract({ ...state, closureFiles: withoutNamedHelper }),
    /pure GitHub env helper.*missing from the host closure/);
  const withThirdGithub = [...state.closureFiles, '__unclaimed_closure_control__/github-third.js'];
  assert.throws(() => assertHostClosureContract({ ...state, closureFiles: withThirdGithub }),
    /GitHub modules in the host closure/);
  const unclaimedGrowth = Array.from({ length: 125 }, (_, index) =>
    '__unclaimed_closure_control__/entry-' + index + '.js');
  assert.throws(() => assertHostClosureContract({ ...state, closureFiles: [...state.closureFiles, ...unclaimedGrowth] }),
    /baseLogicalModules=/);
}

module.exports = { assertHostClosureContract, assertHostClosureNegativeControls };
