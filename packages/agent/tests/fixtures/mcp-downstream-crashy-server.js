'use strict';

// Test fixture: replies to `CRASH_AFTER_CALLS` (env, default 1) tool
// calls normally, then self-exits shortly AFTER replying to the last one —
// simulating a downstream crash while idle, distinct from a crash
// mid-call (which the slow-server fixture + an external kill covers).

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const crashAfterCalls = Number(process.env.CRASH_AFTER_CALLS || 1);
let calls = 0;

const server = new Server({ name: 'fixture-crashy', version: '1.0.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: 'echo', description: 'echoes, then crashes after N calls', inputSchema: { type: 'object', properties: {} } }],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  calls += 1;
  if (calls >= crashAfterCalls) {
    setTimeout(() => process.exit(1), 30);
  }
  return { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, call: calls, arguments: request.params.arguments || {} }) }] };
});

server.connect(new StdioServerTransport());
