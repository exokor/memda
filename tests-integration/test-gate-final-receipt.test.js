'use strict';
// Own integration entry for the final gate record suite, split out of
// tests-integration/test-gate-changed-test-repeat.test.js the same way as its sibling
// tests-integration/test-gate-certification-baseline.test.js.
//
// WHY the split: these cases drive the REAL gate script inside
// tests/helpers/gate-native-counter-fixture.js's private Git world. Registering this suite, the
// certification-baseline suite and the changed-test file's own `gate plan execution:` cases into
// ONE integration entry put 13 real-gate runs under a single 300 s per-file bound
// (tools/lib-test-env.js TIER_FILE_TIMEOUT_MS.integration), so every gate that selected that entry
// reported TIER TIMEOUT under host load. Each entry now owns one suite and one budget.
const test = require('node:test');
const { registerFinalReceiptCases } = require('../tests/helpers/gate-final-receipt-suite');

registerFinalReceiptCases(test);
