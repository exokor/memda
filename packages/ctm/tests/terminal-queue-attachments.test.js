'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const QueueAttachments = require('../public/js/terminal-queue-attachments');

test('queue attachments hydrate legacy state into the shared draft lifecycle', () => {
  const images = [{ label: '[Image #4]', uploadStatus: 'failed', uploadError: 'offline' }];
  const draft = QueueAttachments.hydrate(images);

  assert.equal(draft.attachments, images);
  assert.equal(images[0].status, 'failed');
  assert.equal(images[0].error, 'offline');
  assert.equal(images[0].providerOrdinal, 4);
  assert.equal('uploadStatus' in images[0], false);
});

test('queue upload, retry, ready, and remove transitions use TerminalAttachmentDraft', () => {
  const images = [];
  const first = QueueAttachments.addUploading(images, { clientId: 'one', filename: 'one.png' });
  const second = QueueAttachments.addUploading(images, { clientId: 'two', filename: 'two.png' });

  assert.deepEqual(images.map(image => [image.label, image.status]), [
    ['[Image #1]', 'uploading'],
    ['[Image #2]', 'uploading'],
  ]);

  QueueAttachments.markFailed(images, first.clientId, 'network down');
  assert.equal(QueueAttachments.error(first), 'network down');
  QueueAttachments.retryUpload(images, first.clientId);
  assert.equal(first.status, 'uploading');
  assert.equal(first.label, '[Image #1]');
  QueueAttachments.markReady(images, first.clientId, { path: '/tmp/one.png' });
  QueueAttachments.markReady(images, second.clientId, { path: '/tmp/two.png' });
  assert.deepEqual(images.map(image => image.status), ['ready', 'ready']);

  assert.equal(QueueAttachments.remove(images, first.clientId), true);
  assert.deepEqual(images.map(image => image.label), ['[Image #2]']);
});
