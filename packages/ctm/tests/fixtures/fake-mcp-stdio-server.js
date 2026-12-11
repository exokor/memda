#!/usr/bin/env node
'use strict';
// Minimal fake MCP stdio server for tests: speaks newline-delimited JSON-RPC,
// answers `initialize` and `tools/list`. Tool set + annotations are configurable
// via argv[2] = JSON string of the tools array. Ignores everything else.
const tools = (() => {
  try { return JSON.parse(process.argv[2] || '[]'); } catch { return []; }
})();
let buf = '';
process.stdin.on('data', (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.method === 'initialize') {
      reply(msg.id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '0' } });
    } else if (msg.method === 'tools/list') {
      reply(msg.id, { tools });
    } // notifications (no id) ignored
  }
});
function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'); }
