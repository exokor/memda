'use strict';
// Integration entry for the lint-phase-ownership cases (design: explicit lint-phase ownership for the
// CTM freeze ledger). The cases live in tests/helpers/gate-phase-obligation-suite.js. They register
// here, apart from tests-integration/test-gate-plan-base.test.js, because they alone were ~70% of that
// file's wall time (137.7 s of 196.9 s) -- split out so neither entry runs near its 300 s tier budget.
//
// This is a pure move: no test name and no assertion changed. Every dependency the suite uses is handed
// to the registration call below, exactly as plan-base handed them over before the split.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { binDirName } = require('../packages/shared/repo-root');
const { sh, gitEnvFor } = require('../tests/helpers/deflake-fixture');
const { registerPhaseObligationSuite } = require('../tests/helpers/gate-phase-obligation-suite');

// Resolved through the layout table / repo-root helper, never spelled: the OSS export moves these
// directories, so a literal would name a directory this tree does not have.
const REPO_BIN_DIR = binDirName(__dirname);
const CTM_DIR = require('../tools/lib-repo-layout').projectDirs().ctm;

registerPhaseObligationSuite({
  test, assert, fs, path, spawnSync, sh, gitEnvFor, CTM_DIR, REPO_BIN_DIR,
});
