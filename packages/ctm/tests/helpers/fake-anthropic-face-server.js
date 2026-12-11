'use strict';

// Shared test helper (not a *.test.js -- tools/classify-test-tier.js only walks
// *.test.js files, so its own real .listen() never taints the tier of the test
// file that requires it, same pattern as tests/helpers/server-fixture.js).
//
// A minimal stand-in for the Anthropic Messages face (lib/model-proxy/anthropic-face.js)
// used by tests/worker-replay.test.js: accepts POST <anything>/v1/messages, always
// streams back a fixed Anthropic Messages SSE sequence (message_start with an
// initial usage block, one tool_use content block, a message_delta carrying the
// terminal usage incl. cache_read_input_tokens, message_stop). Records every parsed
// JSON request body it receives on `.requests` for assertions.
const http = require('node:http');

function _sseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function startFakeAnthropicFaceServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        body = {}; // expected: a malformed test request body -- record it as empty
      }
      requests.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(_sseFrame('message_start', {
        type: 'message_start',
        message: { usage: { input_tokens: 42, cache_read_input_tokens: 7, output_tokens: 0 } },
      }));
      res.write(_sseFrame('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'srv1', name: 'Read', input: {} },
      }));
      res.write(_sseFrame('content_block_stop', { type: 'content_block_stop', index: 0 }));
      res.write(_sseFrame('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { input_tokens: 42, cache_read_input_tokens: 7, output_tokens: 5 },
      }));
      res.write(_sseFrame('message_stop', { type: 'message_stop' }));
      res.end();
    });
  });

  // Bind port 0 and read the number the kernel gave us: the old pickPort() probe released the port
  // before this listen, so a concurrent test process took it and this bind failed with EADDRINUSE.
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    port: server.address().port,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

module.exports = { startFakeAnthropicFaceServer };
