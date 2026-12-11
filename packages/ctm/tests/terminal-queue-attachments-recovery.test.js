'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const QueueAttachments = require('../public/js/terminal-queue-attachments');

test('an interrupted persisted queue upload becomes a visible failed attachment', () => {
  const images = [{ clientId: 'img-1', filename: 'paste.png', status: 'uploading' }];
  QueueAttachments.hydrate(images);
  assert.equal(images.length, 1);
  assert.equal(images[0].status, 'failed');
  assert.match(images[0].error, /interrupted/i);
});
