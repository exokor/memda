'use strict';

// Test fixture: the "normal" downstream stdio MCP server. Exposes one
// `echo` tool. Used by the lazy/inventory/idle-reap tests in
// packages/agent/tests/mcp-gateway-downstream.test.js as the well-behaved baseline —
// never spawned directly by production code, only referenced by test config.

const fs = require('node:fs');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const server = new Server(
  { name: 'fixture-echo', version: '1.0.0' },
  { capabilities: { tools: { listChanged: true } } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{
    name: 'echo',
    description: 'Echoes back pid + arguments, plus this child\'s controlled execution facts',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
  }],
}));

// A controlled execution-fact report. `cwd` and the COMPLETE
// argv are reported verbatim; env is reported ONLY for the names listed in
// FIXTURE_REPORT_ENV (comma-separated), so this fixture can prove a declared
// value was forwarded and an undeclared/inherited variable was NOT — without
// ever echoing the whole process environment or any user value.
function executionFacts() {
  const names = String(process.env.FIXTURE_REPORT_ENV || '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);
  const env = {};
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(process.env, name)) env[name] = process.env[name];
  }
  return {
    cwd: process.cwd(),
    argv: process.argv.slice(1),
    env,
    envNamesReported: names,
  };
}

server.setRequestHandler(CallToolRequestSchema, async (request) => ({
  content: [{
    type: 'text',
    text: JSON.stringify({
      pid: process.pid,
      arguments: request.params.arguments || {},
      ...executionFacts(),
    }),
  }],
}));

// Test hook: record this instance's pid so a test can assert a fresh spawn
// got a different pid than a prior one, without scraping stdout.
if (process.env.FIXTURE_PID_FILE) {
  fs.writeFileSync(process.env.FIXTURE_PID_FILE, String(process.pid));
}

server.connect(new StdioServerTransport());
