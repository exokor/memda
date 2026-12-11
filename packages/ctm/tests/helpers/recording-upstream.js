'use strict';

// Recording stub used to capture real Responses/chat-completions wire traffic for
// fixture building. Logs each request body+path to a JSONL file. Two reply modes:
//
//   - non-streaming: replies with a minimal valid JSON body (Responses-shaped by
//     default, or a caller-supplied `reply(parsedBody, req)` object).
//   - streaming (`parsedBody.stream === true`, the shape the proxy's chat-translate
//     path always sends to its upstream): replies with a REAL chat/completions SSE
//     stream, so a real `codex exec` (or `claude -p`) driven through the proxy can
//     complete a full turn -- including a tool call on request N and a plain final
//     answer after, via `toolCallOnRequest` / `toolCallArgs` (this
//     is what let the capture reach a real `function_call` + `function_call_output`
//     turn instead of a hand-built synthetic one).
//
// Usage:
//   const { startRecordingUpstream } = require('./recording-upstream');
//   const rec = await startRecordingUpstream({
//     jsonlPath: '/abs/path/out.jsonl',
//     toolCallOnRequest: 1,                          // 1-based request index
//     toolCallName: 'exec_command',
//     toolCallArgs: '{"cmd":"ls"}',
//   });
//   // rec.port, rec.url
//   await rec.stop();
const http = require('node:http');
const fs = require('node:fs');

function _minimalResponsesBody(reqBody) {
  return {
    id: 'resp_stub_1',
    object: 'response',
    status: 'completed',
    model: (reqBody && reqBody.model) || 'stub-model',
    output: [
      {
        type: 'message',
        id: 'msg_stub_1',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'stub response', annotations: [] }],
      },
    ],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
}

function _sseFrame(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function _writeToolCallSse(res, { model, name, args, callId }) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(_sseFrame({ id: 'chatcmpl-stub-tool', model, choices: [{ index: 0, delta: { role: 'assistant' } }] }));
  res.write(
    _sseFrame({
      id: 'chatcmpl-stub-tool',
      model,
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: '' } }] } }],
    }),
  );
  res.write(
    _sseFrame({
      id: 'chatcmpl-stub-tool',
      model,
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args } }] } }],
    }),
  );
  res.write(_sseFrame({ id: 'chatcmpl-stub-tool', model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }));
  res.write('data: [DONE]\n\n');
  res.end();
}

function _writeFinalTextSse(res, { model, text }) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(_sseFrame({ id: 'chatcmpl-stub-final', model, choices: [{ index: 0, delta: { role: 'assistant' } }] }));
  res.write(_sseFrame({ id: 'chatcmpl-stub-final', model, choices: [{ index: 0, delta: { content: text } }] }));
  res.write(_sseFrame({ id: 'chatcmpl-stub-final', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
  res.write('data: [DONE]\n\n');
  res.end();
}

function startRecordingUpstream({
  jsonlPath,
  reply,
  toolCallOnRequest = 0, // 1-based streaming-request index that gets the tool call; 0 = never
  toolCallName = 'exec_command',
  toolCallArgs = '{"cmd":"ls"}',
  toolCallId = 'call_stub_1',
  finalText = 'Done.',
} = {}) {
  const replyFn = typeof reply === 'function' ? reply : _minimalResponsesBody;
  let streamingRequestCount = 0;
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = null; }
        if (jsonlPath) {
          const record = {
            ts: new Date().toISOString(),
            method: req.method,
            path: req.url,
            headers: req.headers,
            body: parsed !== null ? parsed : raw,
          };
          try {
            fs.appendFileSync(jsonlPath, JSON.stringify(record) + '\n');
          } catch (err) {
            // best-effort capture only; never fail the stub response on a
            // logging error (expected: capture tool, not production code)
          }
        }

        if (parsed && parsed.stream === true) {
          streamingRequestCount += 1;
          const model = parsed.model;
          if (toolCallOnRequest > 0 && streamingRequestCount === toolCallOnRequest) {
            _writeToolCallSse(res, { model, name: toolCallName, args: toolCallArgs, callId: toolCallId });
          } else {
            _writeFinalTextSse(res, { model, text: finalText });
          }
          return;
        }

        const body = JSON.stringify(replyFn(parsed, req));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        url: `http://127.0.0.1:${port}`,
        server,
        stop: () => new Promise((res2) => server.close(() => res2())),
      });
    });
  });
}

module.exports = { startRecordingUpstream };
