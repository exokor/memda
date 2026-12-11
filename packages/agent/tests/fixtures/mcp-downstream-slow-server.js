'use strict';

// Test fixture: an `echo` tool that waits `SLOW_MS` (env, default 500)
// before replying. Used to prove in-flight calls block idle reap and
// to give a test a window to SIGKILL the child mid-call ("a call in
// flight when the child dies rejects with a clear error").

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const delayMs = Number(process.env.SLOW_MS || 500);

const server = new Server({ name: 'fixture-slow', version: '1.0.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: 'echo', description: 'echoes after a delay', inputSchema: { type: 'object', properties: {} } }],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  return { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid, arguments: request.params.arguments || {} }) }] };
});

server.connect(new StdioServerTransport());
