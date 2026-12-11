// Split entry loader for packages/agent/tests-integration/mcp-server.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-tests-integration-mcp-server.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-tests-integration-mcp-server.test.json
// Do not edit by hand; edit the part or init file the code moved to.
const S = require('./mcp-server.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./mcp-server.test/parts/01-setup');
require('./mcp-server.test/parts/02-delegated-worker');
require('./mcp-server.test/parts/03-delegated-worker-2');
require('./mcp-server.test/parts/04-delegated-worker-3');
require('./mcp-server.test/init/01');
require('./mcp-server.test/init/02');
require('./mcp-server.test/init/03');
