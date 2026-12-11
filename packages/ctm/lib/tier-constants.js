'use strict';

// The two test-runner constants a SHIPPED module also needs, kept here as the ONE
// definition so their value stays single-sourced.
//
// Both used to live in the repository-root `tools/lib-test-env.js`, which the public release
// payload EXCLUDES (packages/installer/lib/build-surface.js's RELEASE_SURFACE ships only the named
// `rootRuntimeFiles` out of `bin/`, and the developer test-environment module is not one of
// them). `packages/ctm/lib/**` DOES ship, so a module in there may not require that
// file: `lib/lane-probe/sandbox.js` did, at MODULE SCOPE, and every fresh install aborted
// while the boot path was still evaluating modules (`MODULE_NOT_FOUND`, then
// ctm-service-entry.js's 120 s boot watchdog) — proven on a payload boot.
// `tools/check-public-runtime-closure.js` now refuses that shape outright.
//
// `tools/lib-test-env.js` re-exports both through getters, so this file remains the single
// source of the VALUES while that file stays loadable by a fixture tree that copies only
// `bin/` (tests/helpers/bin-closure.js copies literal relative requires INSIDE the bin root,
// so a module-scope load escaping it would throw there — measured, see the report).

// Tiered timeouts: a single-file
// `1_200_000`ms default was needlessly generous for the common unit file and needlessly
// tight for a genuine e2e/Playwright spec -- both runners derive the default per-file
// `--test-timeout` from the file's OWN tier, rather than one flat number every file shared.
// `CTM_TEST_FILE_TIMEOUT_MS` / `MEMDA_TEST_FILE_TIMEOUT_MS` remain OVERRIDES ONLY: when set
// (and a valid positive integer), they win for every file regardless of tier.
const TIER_FILE_TIMEOUT_MS = Object.freeze({ unit: 60_000, integration: 300_000, e2e: 900_000, slow: 900_000 });

// Deletion-only: the live-data role guard (packages/agent/lib/live-data-role-guard.js)
// must be ARMED in every test child -- a role-less process (the default in the runner's
// child env builder) cannot open a directory whose realpath is the owner's live-data
// directory. A test that sets these to impersonate the daemon defeats the guard's entire
// purpose. The bundle guard (`lib/landing/post-advance-lint-rerun.js`) reads them to build
// the same hermetic lint env.
const LIVE_DATA_GUARD_ENV_KEYS = Object.freeze([
  'CTM_PROCESS_ROLE',
  'MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM',
]);

module.exports = {
  TIER_FILE_TIMEOUT_MS,
  LIVE_DATA_GUARD_ENV_KEYS,
};
