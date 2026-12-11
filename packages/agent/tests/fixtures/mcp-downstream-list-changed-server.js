'use strict';

// Test fixture: starts with one `echo` tool; calling `bump` appends a
// second tool (`bonus`) and fires `notifications/tools/list_changed` — used
// to prove the downstream manager refreshes its cache and re-fires the hub
// callback on a real SDK notification, not a synthetic stub.

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

let tools = [{ name: 'echo', description: 'echoes', inputSchema: { type: 'object', properties: {} } }];

const server = new Server(
  { name: 'fixture-list-changed', version: '1.0.0' },
  { capabilities: { tools: { listChanged: true } } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name === 'bump') {
    tools = [...tools, { name: 'bonus', description: 'appeared after bump', inputSchema: { type: 'object', properties: {} } }];
    await server.sendToolListChanged();
    return { content: [{ type: 'text', text: 'bumped' }] };
  }
  return { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid }) }] };
});

server.connect(new StdioServerTransport());
