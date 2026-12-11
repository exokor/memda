'use strict';

// The ONE loopback synthetic model upstream, extracted
// verbatim from tests/rendering/helpers/claude-routed-provider.js so that the render harness's
// routed-provider fixture and scripts/dev-route-fixture.js serve the same bytes from the same code.
//
// It is a synthetic upstream, never a provider: no credentials, no real vendor, no private source.
//   GET  /v1/models           (or /models)            -> the reachability answer a route probe reads
//   POST /v1/chat/completions (or /chat/completions)  -> a canned assistant turn (SSE when the
//                                                        request body says stream: true)
//   anything else                                     -> a bounded JSON 404
// `requests` records every request it answers (`{ method, url, body, model }`) so a caller can
// assert what a routed target actually sent. The canned turn is the constant SYNTHETIC_ROUTED_TURN
// under both the streaming and the non-streaming shape, so a routed turn can never hang here.

const http = require('node:http');

/** The one canned assistant turn; both the SSE delta and the JSON message carry it verbatim. */
const SYNTHETIC_ROUTED_TURN = 'SYNTHETIC_ROUTED_TURN';

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

/**
 * Start the synthetic upstream on 127.0.0.1 (an OS-assigned port, never a fixed one -- a fixture
 * that pinned a port would need a probe-close-rebind, which H-8 forbids).
 *
 * @param {{ wireModelId?: string }} [options] the model id this upstream lists and answers as.
 * @returns {Promise<{ server: import('node:http').Server, port: number,
 *   requests: Array<{ method: string|undefined, url: string|undefined, body: string, model: string|null }>,
 *   close: () => Promise<void> }>}
 */
async function startSyntheticUpstream(options = {}) {
  // Every caller names its wire model (the render fixture its WIRE_MODEL_ID, the dev fixture --model);
  // shipped scripts carry no model id literal (model-roles lint R-4).
  const wireModelId = String(options.wireModelId || '').trim();
  if (!wireModelId) throw new TypeError('startSyntheticUpstream: wireModelId required');
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed = {};
      // expected: a body that is not JSON (an empty GET body, a probe) is recorded raw and still
      // served the canned reply -- this upstream never fails on shape.
      try { parsed = JSON.parse(raw); } catch { parsed = {}; }
      requests.push({ method: req.method, url: req.url, body: raw, model: parsed?.model ?? null });
      if (req.url === '/v1/models' || req.url === '/models') {
        return sendJson(res, 200, { object: 'list', data: [{ id: wireModelId, object: 'model' }] });
      }
      if (req.url === '/v1/chat/completions' || req.url === '/chat/completions') {
        if (parsed.stream) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-synthetic', object: 'chat.completion.chunk',
            model: wireModelId, choices: [{ index: 0, delta: { role: 'assistant', content: SYNTHETIC_ROUTED_TURN } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-synthetic', object: 'chat.completion.chunk',
            model: wireModelId, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
          return res.end('data: [DONE]\n\n');
        }
        return sendJson(res, 200, { id: 'chatcmpl-synthetic', object: 'chat.completion', model: wireModelId,
          choices: [{ index: 0, message: { role: 'assistant', content: SYNTHETIC_ROUTED_TURN }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      }
      return sendJson(res, 404, { error: 'not_found', path: req.url });
    });
  });

  function close() {
    return new Promise((resolve, reject) => {
      // Idempotent: a caller may close explicitly and again from its own finally (or after a
      // signal handler already ran).
      if (!server.listening) {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        resolve();
        return;
      }
      // A keep-alive socket from a routed turn would otherwise hold close() open forever.
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  const port = await listen(server);
  return { server, port, requests, close };
}

module.exports = {
  startSyntheticUpstream,
  sendJson,
  listen,
  SYNTHETIC_ROUTED_TURN,
};
