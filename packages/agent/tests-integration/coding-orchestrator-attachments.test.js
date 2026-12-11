'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runAgentLoop } = require('../coding-orchestrator');
const { useTempMemdaSessionsDir } = require('../tests/helpers/temp-memda-sessions');

useTempMemdaSessionsDir();

const TINY_PNG_B64 = 'iVBORw0KGgo=';

// The orchestrator appends a "[System: <budget>...]" narration text block
// to the current turn's structured content (a turn-budget nudge, unrelated
// to image handling — see the coding-orchestrator.js turn-budget code).
// That block is real, expected content, not duplication of the prompt —
// so matching must look at the prompt's own text block, not the whole
// concatenation of every text block in the message.
function firstTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const block = content.find((entry) => entry && entry.type === 'text');
  return block ? (block.text || '') : '';
}

test('runAgentLoop preserves current-turn image attachments through the provider call', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-coding-image-turn-'));
  const prompt = '[Image #1] fix the cut-off image';
  let capturedMessages = null;
  const provider = {
    type: 'openai',
    async chat(params) {
      capturedMessages = params.messages;
      return {
        content: 'I can see the image.',
        toolCalls: [],
        stopReason: 'end_turn',
        provider: 'openai',
        model: 'gpt-test',
        usage: { input: 1, output: 1 },
      };
    },
  };

  try {
    const result = await runAgentLoop(prompt, {
      cwd,
      provider,
      model: 'gpt-test',
      maxTurns: 2,
      contextMessages: [
        { role: 'user', content: 'earlier' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: prompt },
      ],
      attachments: [{
        type: 'image',
        name: 'shot.png',
        mediaType: 'image/png',
        base64: TINY_PNG_B64,
        byteSize: 8,
      }],
    });

    assert.equal(result.success, true);
    const matchingUsers = capturedMessages.filter((msg) => msg.role === 'user' && firstTextOf(msg.content) === prompt);
    assert.equal(matchingUsers.length, 1, 'current prompt should be upgraded, not duplicated');
    assert.ok(Array.isArray(matchingUsers[0].content), 'current prompt should be structured content');
    assert.deepEqual(matchingUsers[0].content[0], { type: 'text', text: prompt });
    assert.deepEqual(matchingUsers[0].content[1], {
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: TINY_PNG_B64,
      },
    });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
