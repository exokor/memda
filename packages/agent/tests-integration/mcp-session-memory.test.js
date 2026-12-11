// Split entry loader for packages/agent/tests-integration/mcp-session-memory.test.js -- the entry itself keeps no statements.
// Load order: state, every function part in plan order, then every init file in original order.
// Plan: lint/split-plans/packages-agent-tests-integration-mcp-session-memory.test.json
// Design: file-size cap (docs/contributing/split-files.md).
// Regenerate with: node tools/split-file.js apply --plan lint/split-plans/packages-agent-tests-integration-mcp-session-memory.test.json
// Do not edit by hand; edit the part or init file the code moved to.
const S = require('./mcp-session-memory.test/state');
S.__module = module; S.__require = require; S.__dirname = __dirname; S.__filename = __filename;
require('./mcp-session-memory.test/parts/01-write-jsonl');
require('./mcp-session-memory.test/init/01');
require('./mcp-session-memory.test/init/02');
