// @test-inputs: ../**/*.js
// Two scanners inside this split tree read production JS *text* recursively: init/02.js walks the
// packages/ctm component (`const root = path.join(S.__dirname, '..')`) collecting every `.js`
// match, and init/07.js walks `lib/**` reading every `.js` except `lib/model-id-rule.js`. Under the
// state-dir handoff those reads are no longer statically resolvable, so the logical entry declares the
// component root JS envelope as a READ input (a real terminal source-text surface, not an executable
// dependency). Conservative by construction: the canonical @test-inputs parser has no exclusion
// syntax, so the envelope also covers the trees the component walker skips (tests, tests-integration,
// tests-e2e, docs, test-results, playwright-report and dot names).
// Split entry loader for packages/ctm/tests/native-agent-model-args.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-native-agent-model-args.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-native-agent-model-args.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./native-agent-model-args.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./native-agent-model-args.test/parts/01-run-lead');
require('./native-agent-model-args.test/init/01');
require('./native-agent-model-args.test/init/02');
require('./native-agent-model-args.test/init/03');
require('./native-agent-model-args.test/init/04');
require('./native-agent-model-args.test/init/05');
require('./native-agent-model-args.test/init/06');
require('./native-agent-model-args.test/init/07');
