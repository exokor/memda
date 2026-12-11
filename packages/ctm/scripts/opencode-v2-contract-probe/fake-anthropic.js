'use strict';

// In-process fake Anthropic `/v1/messages` listener for scripts/opencode-v2-contract-probe.js.
//
// It binds 127.0.0.1:0,
// records `body.model` plus the last user text of every request, and answers `/v1/messages` with a
// minimal valid SSE stream so a 2.x turn completes. It never authenticates and never talks to
// anything but the loopback socket the probe's inline provider points it at (`apiKey: 'x'`).
//
// Scripted mode:
// `startFakeAnthropic({ script })` / `listener.setScript(steps)` lets a probe answer a turn with a
// `tool_use` block and then a final text turn, so a permission ask or a subagent child can be driven
// with no human present. A step is `{ when?, text }` or `{ when?, toolUse: { name, input } }`; steps
// are consumed in order, and a step whose `when` is absent matches any non-title request. When no
// step matches, the response is the original fixed `probe-ok` text stream.

const http = require('node:http');

// 2.x asks the model to name the session on the first turn. That request carries the prompt text
// too, so it must be excluded or every probe would read the title call as the turn.
const TITLE_MARKER = 'Reply with only the title';

function isTitleGeneration(entry) {
  return typeof entry.lastUser === 'string' && entry.lastUser.includes(TITLE_MARKER);
}

// Entries the probe's `--prompt <text>` turn produced (title generation and history-inclusive
// requests are not it: only the final user message is recorded as `lastUser`).
function requestsForPrompt(entries, prompt) {
  return entries.filter(
    (entry) => !isTitleGeneration(entry) && typeof entry.lastUser === 'string' && entry.lastUser.includes(prompt),
  );
}

function lastModelForPrompt(entries, prompt) {
  const hits = requestsForPrompt(entries, prompt);
  return hits.length ? hits[hits.length - 1].model : null;
}

// Tool names the 2.x agent offered on a request (recorded so the probe can log them with --verbose).
function toolNamesOf(body) {
  const tools = Array.isArray(body && body.tools) ? body.tools : [];
  return tools.map((tool) => (tool && (tool.name || (tool.function && tool.function.name))) || '?').filter(Boolean);
}

function textStream(res, model) {
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  send('message_start', { type: 'message_start', message: { id: 'msg_probe', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'probe-ok' } });
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

// One `tool_use` block, streamed as Anthropic's input_json_delta. The probe drives
// `shell {command:"true"}` and `subagent {…}` this way.
function toolUseStream(res, model, toolUse) {
  const id = toolUse.id || 'toolu_probe';
  const input = JSON.stringify(toolUse.input === undefined ? {} : toolUse.input);
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  send('message_start', { type: 'message_start', message: { id: 'msg_probe', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: toolUse.name, input: {} } });
  send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: input } });
  send('content_block_stop', { type: 'content_block_stop', index: 0 });
  send('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

function startFakeAnthropic(options = {}) {
  const entries = [];
  const script = [];
  const used = new Set();

  const setScript = (steps) => {
    script.length = 0;
    used.clear();
    for (const step of steps || []) script.push(step);
  };
  setScript(options.script);

  // First unused step that matches this request, or null for the default fixed text answer.
  const pickStep = (lastUser) => {
    for (let i = 0; i < script.length; i += 1) {
      if (used.has(i)) continue;
      const step = script[i];
      if (step.when && !(typeof lastUser === 'string' && lastUser.includes(step.when))) continue;
      used.add(i);
      return step;
    }
    return null;
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { body = {}; /* expected: non-JSON body is not a model request */ }
      let lastUser = null;
      const messages = Array.isArray(body.messages) ? body.messages : [];
      for (const message of messages) {
        if (message && message.role === 'user') {
          lastUser = typeof message.content === 'string' ? message.content : JSON.stringify(message.content).slice(0, 400);
        }
      }
      entries.push({
        method: req.method,
        url: req.url,
        model: body.model === undefined ? null : body.model,
        stream: body.stream,
        messageCount: messages.length,
        lastUser,
        tools: toolNamesOf(body),
      });

      if (!/\/v1\/messages/.test(req.url || '')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }

      const model = body.model || 'unknown';
      const isTitle = lastUser !== null && lastUser.includes(TITLE_MARKER);
      const step = isTitle ? null : pickStep(lastUser);

      if (body.stream === false) {
        const content = step && step.toolUse
          ? [{ type: 'tool_use', id: step.toolUse.id || 'toolu_probe', name: step.toolUse.name, input: step.toolUse.input === undefined ? {} : step.toolUse.input }]
          : [{ type: 'text', text: 'probe-ok' }];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_probe',
          type: 'message',
          role: 'assistant',
          model,
          content,
          stop_reason: step && step.toolUse ? 'tool_use' : 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }));
        return;
      }

      if (step && step.toolUse) { toolUseStream(res, model, step.toolUse); return; }
      textStream(res, model);
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        entries,
        setScript,
        stop: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

module.exports = { startFakeAnthropic, isTitleGeneration, requestsForPrompt, lastModelForPrompt, toolNamesOf };
