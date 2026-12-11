// @test-inputs: ../public/js/terminal/conv-composer.js ../public/js/terminal/conv-only-session.js ../public/js/agent-ui-primitives.js ../public/js/core/client-platform.js ../public/js/send-refusal-copy.js ../public/js/session-phase.js ../public/js/stream-view.js ../public/index.html ../public/css/app.css ../public/m/app.js ../public/m/command-outcome-policy.js ../public/m/principal-access.js ../public/m/delivery-status-copy.js
// Split entry loader for packages/ctm/tests/conv-composer.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-conv-composer.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-conv-composer.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
if (typeof require.resolve === 'function' && require.cache) {
  const __splitOwned = [require.resolve('./conv-composer.test/state'), require.resolve('./conv-composer.test/parts/01-matches-selector'), require.resolve('./conv-composer.test/init/01')];
  const __splitCached = require.cache[__splitOwned[0]];
  const __splitOwner = __splitCached ? __splitCached.exports.__module : undefined;
  if (__splitOwner && __splitOwner !== module) {
    for (const file of __splitOwned) delete require.cache[file];
  }
}
const S = require('./conv-composer.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./conv-composer.test/parts/01-matches-selector');
require('./conv-composer.test/init/01');
