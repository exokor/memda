'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPromptPurgeMediaAdapter } = require('../lib/prompt-purge-media-adapter');

function mediaBackend() {
  const references = new Map([
    ['shared-object', 2],
    ['private-object', 1],
  ]);
  const calls = [];
  return {
    calls,
    async deleteReference(item) {
      calls.push(`reference:${item.id}`);
      references.set(item.objectId, Math.max(0, Number(references.get(item.objectId) || 0) - 1));
    },
    async deleteRevision(item) { calls.push(`revision:${item.revisionId}`); },
    async deleteThumbnail(item) { calls.push(`thumbnail:${item.id}`); },
    async revokeAccess(item) { calls.push(`revoke:${item.id}`); },
    async countObjectReferences(objectId) { return Number(references.get(objectId) || 0); },
    async deleteObject(objectId) { calls.push(`object:${objectId}`); references.delete(objectId); },
    async verifyAttachmentAbsent(item) {
      return { absent: calls.includes(`reference:${item.id}`) && calls.includes(`revoke:${item.id}`) };
    },
  };
}

test('media adapter removes exact refs and deletes only unshared content blobs', async () => {
  const backend = mediaBackend();
  const adapter = createPromptPurgeMediaAdapter({ backend });
  const closure = { attachments: [
    { id: 'shared-ref', revisionId: 'shared-rev', objectId: 'shared-object' },
    { id: 'private-ref', revisionId: 'private-rev', objectId: 'private-object' },
  ] };
  assert.deepEqual(await adapter.capabilities({ closure }), {
    supported: true,
    provenanceComplete: true,
  });
  assert.equal((await adapter.purge({ closure, jobId: 'job-media' })).verified, true);
  assert.equal(backend.calls.includes('object:shared-object'), false);
  assert.equal(backend.calls.includes('object:private-object'), true);
  assert.deepEqual(await adapter.verify({ closure, jobId: 'job-media' }), { absent: true });
});

test('attachments without exact refs or a qualified backend fail closed', async () => {
  const adapter = createPromptPurgeMediaAdapter();
  assert.deepEqual(await adapter.capabilities({ closure: { attachments: [{ id: 'a' }] } }), {
    supported: false,
    provenanceComplete: false,
  });
  await assert.rejects(adapter.purge({ closure: { attachments: [{ id: 'a' }] } }), (error) => (
    error.code === 'media_purge_unavailable'
  ));

  const qualified = createPromptPurgeMediaAdapter({ backend: mediaBackend() });
  assert.equal((await qualified.capabilities({
    closure: { attachments: [{ id: 'a', revisionId: '', objectId: '' }] },
  })).provenanceComplete, false);
});
