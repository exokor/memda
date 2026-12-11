// Split entry loader for packages/ctm/tests/native-subagent-tree.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-ctm-tests-native-subagent-tree.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-ctm-tests-native-subagent-tree.test.json
// Do not edit by hand; edit the part or init file the code moved to.
'use strict';
const S = require('./native-subagent-tree.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./native-subagent-tree.test/parts/01-mk-fixture');
require('./native-subagent-tree.test/init/01');
require('./native-subagent-tree.test/init/02');
