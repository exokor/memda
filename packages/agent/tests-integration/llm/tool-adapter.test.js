'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert');
const {
  toOpenAI,
  toGemini,
  toAnthropic,
  messagesToOpenAI,
  responseFromAnthropic,
  responseFromOpenAI,
  responseFromGemini,
} = require('../../llm/tool-adapter');

// --- Sample Anthropic tools ---
const sampleTools = [
  {
    name: 'get_weather',
    description: 'Get the current weather',
    input_schema: {
      type: 'object',
      properties: { location: { type: 'string' } },
      required: ['location'],
    },
  },
  {
    name: 'search',
    description: 'Search the web',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string' } },
    },
  },
];

// ============================================================
// Tool conversion
// ============================================================

describe('toOpenAI', () => {
  it('converts input_schema to parameters', () => {
    const result = toOpenAI(sampleTools);
    assert.strictEqual(result.length, 2);
    assert.deepStrictEqual(result[0], {
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Get the current weather',
        parameters: sampleTools[0].input_schema,
      },
    });
    assert.strictEqual(result[1].function.name, 'search');
  });

  it('handles empty array', () => {
    assert.deepStrictEqual(toOpenAI([]), []);
  });

  it('handles undefined', () => {
    assert.strictEqual(toOpenAI(undefined), undefined);
  });
});

describe('toGemini', () => {
  it('wraps tools in functionDeclarations', () => {
    const result = toGemini(sampleTools);
    assert.strictEqual(result.length, 1);
    assert.ok(result[0].functionDeclarations);
    assert.strictEqual(result[0].functionDeclarations.length, 2);
    assert.deepStrictEqual(result[0].functionDeclarations[0], {
      name: 'get_weather',
      description: 'Get the current weather',
      parameters: sampleTools[0].input_schema,
    });
  });

  it('handles empty array', () => {
    assert.deepStrictEqual(toGemini([]), []);
  });

  it('handles undefined', () => {
    assert.strictEqual(toGemini(undefined), undefined);
  });
});

describe('toAnthropic', () => {
  it('returns tools unchanged (identity)', () => {
    const result = toAnthropic(sampleTools);
    assert.strictEqual(result, sampleTools);
  });

  it('handles undefined', () => {
    assert.strictEqual(toAnthropic(undefined), undefined);
  });
});

// ============================================================
// Message conversion
// ============================================================

describe('messagesToOpenAI', () => {
  it('converts simple string messages', () => {
    const messages = [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there' },
    ];
    const result = messagesToOpenAI(messages);
    assert.deepStrictEqual(result, messages);
  });

  it('converts tool_use blocks to tool_calls', () => {
    const messages = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me check the weather.' },
          {
            type: 'tool_use',
            id: 'call_123',
            name: 'get_weather',
            input: { location: 'SF' },
          },
        ],
      },
    ];
    const result = messagesToOpenAI(messages);
    assert.strictEqual(result.length, 1);
    assert.strictEqual(result[0].role, 'assistant');
    assert.strictEqual(result[0].content, 'Let me check the weather.');
    assert.deepStrictEqual(result[0].tool_calls, [
      {
        id: 'call_123',
        type: 'function',
        function: {
          name: 'get_weather',
          arguments: JSON.stringify({ location: 'SF' }),
        },
      },
    ]);
  });

  it('preserves reasoning_content blocks for OpenAI-compatible reasoning providers', () => {
    const messages = [
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'private reasoning summary' },
          { type: 'text', text: 'I will edit the file.' },
          {
            type: 'tool_use',
            id: 'call_123',
            name: 'edit_file',
            input: { file_path: 'app.js' },
          },
        ],
      },
    ];
    const result = messagesToOpenAI(messages);
    assert.strictEqual(result[0].content, 'I will edit the file.');
    assert.strictEqual(result[0].reasoning_content, 'private reasoning summary');
    assert.equal(result[0].tool_calls.length, 1);
  });

  it('converts tool_result blocks to tool role messages', () => {
    const messages = [
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_123',
            content: 'Sunny, 72F',
          },
        ],
      },
    ];
    const result = messagesToOpenAI(messages);
    assert.strictEqual(result.length, 1);
    assert.deepStrictEqual(result[0], {
      role: 'tool',
      tool_call_id: 'call_123',
      content: 'Sunny, 72F',
    });
  });

  it('pairs missing tool_use/tool_result ids during OpenAI conversion', () => {
    const result = messagesToOpenAI([
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', name: 'read_file', input: { file_path: 'server.js' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', content: 'ok' },
        ],
      },
    ]);

    const generatedId = result[0].tool_calls[0].id;
    assert.match(generatedId, /^call_memda_\d+_0$/);
    assert.strictEqual(result[1].tool_call_id, generatedId);
  });

  it('preserves OpenAI-style tool_call_id on tool role messages', () => {
    const result = messagesToOpenAI([
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'tc_1', content: 'ok' },
    ]);

    assert.strictEqual(result[0].tool_calls[0].id, 'tc_1');
    assert.strictEqual(result[1].tool_call_id, 'tc_1');
  });
});

// ============================================================
// Response normalization
// ============================================================

describe('responseFromAnthropic', () => {
  it('normalizes a text response', () => {
    const resp = {
      content: [{ type: 'text', text: 'Hello world' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5 },
    };
    const result = responseFromAnthropic(resp);
    assert.strictEqual(result.content, 'Hello world');
    assert.deepStrictEqual(result.toolCalls, []);
    assert.strictEqual(result.stopReason, 'end_turn');
    assert.deepStrictEqual(result.usage, {
      input: 10,
      output: 5,
      inputIncludesCache: true,
      outputIncludesReasoning: true,
    });
  });

  it('normalizes a tool_use response', () => {
    const resp = {
      content: [
        { type: 'text', text: 'Calling tool' },
        {
          type: 'tool_use',
          id: 'tu_1',
          name: 'get_weather',
          input: { location: 'NYC' },
        },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 20, output_tokens: 15 },
    };
    const result = responseFromAnthropic(resp);
    assert.strictEqual(result.content, 'Calling tool');
    assert.strictEqual(result.toolCalls.length, 1);
    assert.deepStrictEqual(result.toolCalls[0], {
      id: 'tu_1',
      name: 'get_weather',
      input: { location: 'NYC' },
    });
    assert.strictEqual(result.stopReason, 'tool_use');
  });
});

describe('responseFromOpenAI', () => {
  it('normalizes choices', () => {
    const resp = {
      choices: [
        {
          message: {
            content: 'Hello',
            tool_calls: [
              {
                id: 'tc_1',
                function: {
                  name: 'search',
                  arguments: '{"query":"test"}',
                },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 10 },
    };
    const result = responseFromOpenAI(resp);
    assert.strictEqual(result.content, 'Hello');
    assert.strictEqual(result.toolCalls.length, 1);
    assert.deepStrictEqual(result.toolCalls[0], {
      id: 'tc_1',
      name: 'search',
      input: { query: 'test' },
    });
    assert.strictEqual(result.stopReason, 'tool_calls');
    assert.deepStrictEqual(result.usage, {
      input: 30,
      output: 10,
      inputIncludesCache: true,
      outputIncludesReasoning: true,
    });
  });

  it('preserves OpenAI cached prompt tokens for runtime cache metrics', () => {
    const result = responseFromOpenAI({
      choices: [{ message: { content: 'Cached' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 4,
        prompt_tokens_details: { cached_tokens: 80 },
      },
    });

    assert.deepStrictEqual(result.usage, {
      input: 100,
      output: 4,
      cacheRead: 80,
      inputIncludesCache: true,
      outputIncludesReasoning: true,
    });
  });

  it('synthesizes tool call ids when an OpenAI-compatible provider omits them', () => {
    const resp = {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [
              {
                function: {
                  name: 'list_directory',
                  arguments: '{"directory":"."}',
                },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    };
    const result = responseFromOpenAI(resp);
    assert.strictEqual(result.toolCalls.length, 1);
    assert.match(result.toolCalls[0].id, /^call_memda_\d+_0$/);
    assert.deepStrictEqual(result.toolCalls[0].input, { directory: '.' });
  });

  it('handles response with no tool_calls', () => {
    const resp = {
      choices: [{ message: { content: 'Just text' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 3 },
    };
    const result = responseFromOpenAI(resp);
    assert.strictEqual(result.content, 'Just text');
    assert.deepStrictEqual(result.toolCalls, []);
    assert.strictEqual(result.stopReason, 'stop');
  });

  it('preserves OpenAI-compatible reasoning fields separately from content', () => {
    const resp = {
      choices: [{ message: { content: 'Final answer', reasoning: 'Hidden trace' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 7 },
    };
    const result = responseFromOpenAI(resp);
    assert.strictEqual(result.content, 'Final answer');
    assert.strictEqual(result.reasoningContent, 'Hidden trace');
  });
});

describe('responseFromGemini', () => {
  it('normalizes candidates with functionCall', () => {
    const resp = {
      candidates: [
        {
          content: {
            parts: [
              { text: 'Sure' },
              {
                functionCall: {
                  name: 'get_weather',
                  args: { location: 'LA' },
                },
              },
            ],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 12,
        candidatesTokenCount: 8,
      },
    };
    const result = responseFromGemini(resp);
    assert.strictEqual(result.content, 'Sure');
    assert.strictEqual(result.toolCalls.length, 1);
    assert.match(result.toolCalls[0].id, /^gemini_call_\d+$/);
    assert.strictEqual(result.toolCalls[0].name, 'get_weather');
    assert.deepStrictEqual(result.toolCalls[0].input, { location: 'LA' });
    assert.deepStrictEqual(result.usage, { input: 12, output: 8 });
  });

  it('generates stable unique ids across Gemini responses', () => {
    const resp = {
      candidates: [{ content: { parts: [{ functionCall: { name: 'a', args: {} } }] } }],
    };
    const first = responseFromGemini(resp).toolCalls[0].id;
    const second = responseFromGemini(resp).toolCalls[0].id;
    assert.notStrictEqual(first, second);
  });

  it('handles text-only response', () => {
    const resp = {
      candidates: [{ content: { parts: [{ text: 'Just text' }] } }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 },
    };
    const result = responseFromGemini(resp);
    assert.strictEqual(result.content, 'Just text');
    assert.deepStrictEqual(result.toolCalls, []);
  });
});
