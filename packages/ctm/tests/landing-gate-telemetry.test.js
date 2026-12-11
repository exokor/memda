// Split entry loader for packages/ctm/tests/landing-gate-telemetry.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-landing-gate-telemetry.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-landing-gate-telemetry.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
// @test-inputs: ../lib/landing/queue.js ../lib/landing/queue/ ../lib/landing/batch-runner.js ../lib/landing/batch-runner/
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./landing-gate-telemetry.test/state'), require.resolve('./landing-gate-telemetry.test/parts/01-skip-atom'), require.resolve('./landing-gate-telemetry.test/init/01'), require.resolve('./landing-gate-telemetry.test/init/02')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./landing-gate-telemetry.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./landing-gate-telemetry.test/parts/01-skip-atom');
require('./landing-gate-telemetry.test/init/01');
require('./landing-gate-telemetry.test/init/02');
