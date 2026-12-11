'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  draftRequestIdentity,
  resolveDraftImageFallbackPath,
} = require('../lib/draft-image-serve-fallback');

test('draft image fallback recognizes only managed revision basenames', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  assert.deepEqual(draftRequestIdentity(`${id}-r12.webp`), { attachmentId: id, revision: 12 });
  assert.equal(draftRequestIdentity(`${id}.webp`), null);
  assert.equal(draftRequestIdentity('../garbage.svg'), null);
});

test('draft image fallback prefers the durable copy and contains both candidates', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const requestedFilename = `${id}-r1.webp`;
  const imagesDir = '/data/images';
  const draftsDir = '/data/terminal-drafts';
  const usable = new Set(['/data/images/hash.webp', `/data/terminal-drafts/${requestedFilename}`]);
  const isUsable = async value => usable.has(path.resolve(value));
  const draft = {
    revision: 1,
    current_filename: 'hash.webp',
    image_file_path: '/data/images/hash.webp',
    working_path: `/data/terminal-drafts/${requestedFilename}`,
  };

  assert.equal(await resolveDraftImageFallbackPath({
    requestedFilename, draft, imagesDir, draftsDir, isUsable,
  }), '/data/images/hash.webp');

  usable.delete('/data/images/hash.webp');
  assert.equal(await resolveDraftImageFallbackPath({
    requestedFilename, draft, imagesDir, draftsDir, isUsable,
  }), `/data/terminal-drafts/${requestedFilename}`);

  assert.equal(await resolveDraftImageFallbackPath({
    requestedFilename,
    draft: {
      ...draft,
      image_file_path: '/tmp/hash.webp',
      working_path: `/tmp/${requestedFilename}`,
    },
    imagesDir,
    draftsDir,
    isUsable: async value => path.resolve(value).startsWith('/tmp/'),
  }), '');
});

test('draft image fallback never serves a newer durable revision for an older URL', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const requestedFilename = `${id}-r1.webp`;
  assert.equal(await resolveDraftImageFallbackPath({
    requestedFilename,
    draft: {
      revision: 2,
      current_filename: 'newer-hash.webp',
      image_file_path: '/data/images/newer-hash.webp',
      working_path: `/data/terminal-drafts/${id}-r2.webp`,
    },
    imagesDir: '/data/images',
    draftsDir: '/data/terminal-drafts',
    isUsable: async () => true,
  }), '');
});

test('image endpoint keeps fallback reads off-thread and marks 200 placeholders', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'api-prompts.js'), 'utf8');
  assert.match(source, /CTM_IMAGE_SERVE_DRAFT_FALLBACK !== '0'/);
  assert.match(source, /_readRequestControl\('terminalDraftImageByAttachment'/);
  assert.match(source, /'X-CTM-Image': 'placeholder'/);
  assert.match(source, /req\.method === 'HEAD'/);
});
