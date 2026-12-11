'use strict';

// Test fixture: allocates + touches `FAT_MB` (env, default 64) MB on
// startup so its real RSS is measurably over a tiny `maxRssMb` budget — used
// by the RSS-watchdog test. One fast `echo` tool so a call can be
// in flight when the watchdog would otherwise recycle it.

const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const fatMb = Number(process.env.FAT_MB || 64);
// Touch every page (Buffer.alloc without fill is zero-filled but may still
// be backed by the zero page until written) so RSS actually reflects it.
const ballast = Buffer.alloc(fatMb * 1024 * 1024, 7);
globalThis.__fixtureBallast = ballast; // keep reachable

const server = new Server({ name: 'fixture-fat', version: '1.0.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: 'echo', description: 'echoes; process is deliberately fat', inputSchema: { type: 'object', properties: {} } }],
}));

server.setRequestHandler(CallToolRequestSchema, async () => {
  const delayMs = Number(process.env.FAT_CALL_DELAY_MS || 0);
  if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
  return { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid }) }] };
});

server.connect(new StdioServerTransport());
