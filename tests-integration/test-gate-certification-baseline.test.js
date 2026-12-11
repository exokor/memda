'use strict';
// Own integration entry for the `--certification-baseline` suite, split out of
// tests-integration/test-gate-changed-test-repeat.test.js.
//
// WHY the split: these cases drive the REAL gate script inside
// tests/helpers/gate-native-counter-fixture.js's private Git world. Registering this suite, the
// final-receipt suite and the changed-test file's own `gate plan execution:` cases into ONE
// integration entry put 13 real-gate runs under a single 300 s per-file bound
// (tools/lib-test-env.js TIER_FILE_TIMEOUT_MS.integration), so every gate that selected that entry
// reported TIER TIMEOUT on a loaded host. Each entry now owns one suite and one budget.
const test = require('node:test');
const { registerCertificationBaselineCases } = require('../tests/helpers/gate-baseline-plan-suite');

registerCertificationBaselineCases(test);
