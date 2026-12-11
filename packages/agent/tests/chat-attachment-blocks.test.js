'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { buildAttachmentBlocks } = require('../chat/attachment-blocks');
const { messagesToOpenAI } = require('../llm/tool-adapter');

const IMAGE = {
  type: 'image',
  name: 'screen.png',
  mediaType: 'image/png',
  base64: 'iVBORw0KGgo=',
};

describe('buildAttachmentBlocks', () => {
  it('allows Moonshot/Kimi image attachments using the OpenAI-compatible image_url path', () => {
    const blocks = buildAttachmentBlocks('moonshot', [IMAGE]);

    assert.deepEqual(blocks, [{
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: 'iVBORw0KGgo=',
      },
    }]);

    const converted = messagesToOpenAI([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this image.' },
          ...blocks,
        ],
      },
    ]);

    assert.equal(converted[0].content[1].type, 'image_url');
    assert.equal(converted[0].content[1].image_url.url, 'data:image/png;base64,iVBORw0KGgo=');
  });

  it('keeps Moonshot PDF and audio failures provider-specific and actionable', () => {
    assert.throws(
      () => buildAttachmentBlocks('moonshot', [{
        type: 'pdf',
        name: 'doc.pdf',
        mediaType: 'application/pdf',
        base64: 'JVBE',
      }]),
      /Moonshot \/ Kimi chat does not natively support PDF attachments/
    );

    assert.throws(
      () => buildAttachmentBlocks('moonshot', [{
        type: 'audio',
        name: 'note.mp3',
        mediaType: 'audio/mp3',
        base64: 'AAAA',
      }]),
      /Moonshot \/ Kimi chat does not natively support audio attachments/
    );
  });
});
