'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateImageFile } = require('../lib/image-file-validation');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=', 'base64');

test('image validation verifies magic bytes and bounded decoded dimensions', () => {
  assert.deepEqual(validateImageFile(PNG, 'image/png').width, 1);
  assert.throws(() => validateImageFile(Buffer.from('not an image'), 'image/png'), { code: 'CTM_DRAFT_IMAGE_INVALID' });
  const oversized = Buffer.from(PNG);
  oversized.writeUInt32BE(100000, 16);
  oversized.writeUInt32BE(100000, 20);
  assert.throws(() => validateImageFile(oversized, 'image/png'), { code: 'CTM_DRAFT_IMAGE_INVALID' });
});
