'use strict';
//
// Phase 2 unit tests for provider-specific content-block construction.
// Verifies that the right LLM-shaped blocks come out of buildAttachmentBlocks
// and that messagesToOpenAI rewrites image content correctly.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { messagesToOpenAI } = require('../llm/tool-adapter');
const { messagesToGemini } = require('../llm/google');
const { buildAttachmentBlocks } = require('../chat/attachment-blocks');

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

describe('messagesToOpenAI: image block conversion', () => {
  it('rewrites a user message with text + image blocks into OpenAI image_url shape', () => {
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is in this picture?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 } },
        ],
      },
    ];
    const out = messagesToOpenAI(messages);
    assert.equal(out.length, 1);
    assert.equal(out[0].role, 'user');
    assert.ok(Array.isArray(out[0].content), `expected array content, got ${typeof out[0].content}`);
    assert.equal(out[0].content.length, 2);
    assert.deepEqual(out[0].content[0], { type: 'text', text: 'What is in this picture?' });
    assert.equal(out[0].content[1].type, 'image_url');
    assert.equal(out[0].content[1].image_url.url, `data:image/png;base64,${TINY_PNG_B64}`);
  });

  it('handles multiple images interleaved with text', () => {
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'compare these' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBB' } },
        ],
      },
    ];
    const out = messagesToOpenAI(messages);
    assert.equal(out[0].content.length, 3);
    assert.equal(out[0].content[1].image_url.url, 'data:image/png;base64,AAA');
    assert.equal(out[0].content[2].image_url.url, 'data:image/jpeg;base64,BBB');
  });

  it('passes through URL-source images unchanged', () => {
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'see this' },
          { type: 'image', source: { type: 'url', url: 'https://example.com/x.png' } },
        ],
      },
    ];
    const out = messagesToOpenAI(messages);
    assert.equal(out[0].content[1].image_url.url, 'https://example.com/x.png');
  });

  it('still flattens to string when message has only text blocks (no images)', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    ];
    const out = messagesToOpenAI(messages);
    assert.equal(typeof out[0].content, 'string');
    assert.equal(out[0].content, 'hello');
  });

  it('skips images on assistant messages (assistants do not produce images today)', () => {
    const messages = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'here you go' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'X' } },
        ],
      },
    ];
    const out = messagesToOpenAI(messages);
    // Assistant messages keep the legacy string-flatten path; images get
    // dropped since OpenAI assistants don't emit images in chat content.
    assert.equal(typeof out[0].content, 'string');
    assert.equal(out[0].content, 'here you go');
  });
});

describe('messagesToOpenAI: audio block conversion (Phase 4)', () => {
  it('rewrites a user message with audio block into OpenAI input_audio shape', () => {
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'transcribe this' },
          { type: 'audio', source: { type: 'base64', media_type: 'audio/mp3', data: 'AAAA' }, format: 'mp3' },
        ],
      },
    ];
    const out = messagesToOpenAI(messages);
    assert.ok(Array.isArray(out[0].content));
    assert.equal(out[0].content.length, 2);
    assert.deepEqual(out[0].content[0], { type: 'text', text: 'transcribe this' });
    assert.equal(out[0].content[1].type, 'input_audio');
    assert.equal(out[0].content[1].input_audio.data, 'AAAA');
    assert.equal(out[0].content[1].input_audio.format, 'mp3');
  });

  it('normalizes mpeg → mp3 for OpenAI format field', () => {
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'audio', source: { type: 'base64', media_type: 'audio/mpeg', data: 'BBB' } },
        ],
      },
    ];
    const out = messagesToOpenAI(messages);
    assert.equal(out[0].content[0].input_audio.format, 'mp3');
  });

  it('mixes image + audio + text in one user message', () => {
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'see and hear' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'X' } },
          { type: 'audio', source: { type: 'base64', media_type: 'audio/wav', data: 'Y' }, format: 'wav' },
        ],
      },
    ];
    const out = messagesToOpenAI(messages);
    assert.equal(out[0].content.length, 3);
    assert.equal(out[0].content[0].type, 'text');
    assert.equal(out[0].content[1].type, 'image_url');
    assert.equal(out[0].content[2].type, 'input_audio');
    assert.equal(out[0].content[2].input_audio.format, 'wav');
  });
});

describe('messagesToGemini: attachment block conversion', () => {
  it('rewrites a user message with text + image blocks into Gemini inlineData parts', () => {
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is cut off in this image?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 } },
        ],
      },
    ];
    const out = messagesToGemini(messages);
    assert.equal(out.length, 1);
    assert.equal(out[0].role, 'user');
    assert.deepEqual(out[0].parts[0], { text: 'What is cut off in this image?' });
    assert.deepEqual(out[0].parts[1], {
      inlineData: {
        mimeType: 'image/png',
        data: TINY_PNG_B64,
      },
    });
  });
});

describe('buildAttachmentBlocks (via chat.js)', () => {
  it('allows Moonshot/Kimi image attachments through the OpenAI-compatible block shape', () => {
    const blocks = buildAttachmentBlocks('moonshot', [{
      type: 'image',
      mediaType: 'image/png',
      base64: TINY_PNG_B64,
    }]);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'image');
    assert.deepEqual(blocks[0].source, {
      type: 'base64',
      media_type: 'image/png',
      data: TINY_PNG_B64,
    });
  });

  it('keeps Moonshot/Kimi PDF and audio attachments gated to capable providers', () => {
    assert.throws(() => buildAttachmentBlocks('moonshot', [{
      type: 'pdf',
      mediaType: 'application/pdf',
      base64: 'AAA',
    }]), /does not natively support PDF/);
    assert.throws(() => buildAttachmentBlocks('moonshot', [{
      type: 'audio',
      mediaType: 'audio/mp3',
      base64: 'AAA',
    }]), /does not natively support audio/);
  });
});
