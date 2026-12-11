'use strict';

// The replay harness
// over a real stdio pipe — initialize and tools/list only, so no Slack call happens.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { SUPPORTED_PROTOCOL_VERSIONS } = require('../mcp-contract');
const { SERVER_INSTRUCTIONS } = require('../mcp-protocol-contract');
const { waitFor } = require('../../../tools/wait-for');

const EXPECTED_TOOL_NAMES = ['memda_slack_read_permalink', 'memda_slack_read_thread', 'memda_slack_search'];

test('the script serves initialize and tools/list over stdio', async (t) => {
  const scriptPath = path.join(__dirname, '..', 'scripts', 'linked-context-replay-mcp.js');
  const child = spawn(process.execPath, [scriptPath], { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => {
    child.kill('SIGKILL');
  });

  const responses = [];
  let buffered = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    const lines = buffered.split('\n');
    buffered = lines.pop() || '';
    for (const line of lines) {
      if (line.trim()) responses.push(JSON.parse(line));
    }
  });

  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0] } });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });

  // waitFor's default deadline is this file's hang guard; the test needs no clock of its own.
  await waitFor(() => responses.length >= 2, { label: 'two stdio responses' });
  child.stdin.end();

  const byId = new Map(responses.map((response) => [response.id, response]));
  assert.equal(byId.get(1).result.protocolVersion, SUPPORTED_PROTOCOL_VERSIONS[0]);
  assert.equal(byId.get(1).result.instructions, SERVER_INSTRUCTIONS);
  assert.deepEqual(byId.get(2).result.tools.map((tool) => tool.name), EXPECTED_TOOL_NAMES);
});
