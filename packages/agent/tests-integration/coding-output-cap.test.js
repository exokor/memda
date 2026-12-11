'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runAgentLoop } = require('../coding-orchestrator');
const {
  codingMaxTokens,
  outputCapRetryLimit,
  isOutputCapTruncation,
  buildOutputCapNudge,
  stopReasonIsHandled,
} = require('../coding/output-cap-policy');

test('coding output cap defaults to 16384 and remains configurable', () => {
  assert.equal(codingMaxTokens({}), 16384);
  assert.equal(codingMaxTokens({ MEMDA_CODING_MAX_TOKENS: '4096' }), 4096);
  assert.equal(outputCapRetryLimit({}), 3);
});

test('max_tokens with incomplete tool input is a named recoverable condition', () => {
  const turn = { stopReason: 'max_tokens', toolCalls: [{ name: 'write_file', status: 'input_incomplete' }] };
  assert.equal(isOutputCapTruncation(turn), true);
  assert.match(buildOutputCapNudge(turn, 1), /write_file.*response-size limit.*smaller pieces/i);
  assert.match(buildOutputCapNudge(turn, 2), /chunked-write strategy/i);
});

test('every provider stop reason has an explicit policy', () => {
  for (const reason of ['end_turn', 'tool_use', 'max_tokens', 'cancelled', 'refusal']) {
    assert.equal(stopReasonIsHandled(reason), true, reason);
  }
});

test('orchestrator retries truncated tool input independently and stops as output_cap', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-output-cap-'));
  const requests = [];
  const provider = {
    type: 'fake',
    capabilities: { tools: true },
    async *chatStream(request) {
      requests.push(request);
      if (Array.isArray(request.tools) && request.tools.length === 0) {
        yield { type: 'text_delta', data: { text: 'I could not finish the oversized write.' } };
        yield { type: 'finish', data: { stopReason: 'end_turn', usage: { input: 1, output: 1 } } };
        return;
      }
      yield { type: 'tool_input_delta', toolCallId: `cut-${requests.length}`, name: 'write_file', data: { delta: '{"file_path":"large.txt"' } };
      yield { type: 'finish', data: { stopReason: 'max_tokens', usage: { input: 1, output: 1 } } };
    },
  };
  try {
    const result = await runAgentLoop('Write large.txt.', {
      cwd,
      provider,
      model: 'fake',
      maxTurns: 8,
      headless: true,
    });
    assert.equal(requests.length, 5, 'four capped work turns plus one tool-free wrap-up');
    assert.equal(result.status, 'stopped_early');
    assert.equal(result.stoppedEarly.reason, 'output_cap');
    assert.match(result.output, /could not finish the oversized write/i);
    assert.match(result.output, /response-size limit/);
    const requestText = requests.slice(1, 4).map((request) => JSON.stringify(request.messages)).join('\n');
    assert.match(requestText, /cut off by the response-size limit/);
    assert.match(requestText, /chunked-write strategy/);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
