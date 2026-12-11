'use strict';

// One image must
// yield one card, however many ways the same prompt mentions it.
//
// The phone composer writes the token WITH the host path (`[Image #N: "<path>"]`, app.js:11690) and
// the manifest joins a structured ref (`{label, url:'/api/sessions/<sid>/images/<name>'}`) onto the
// same row. Both spellings describe the SAME stored file but produced different de-dup keys —
// '/api/images/file/abc.png' vs '/api/sessions/s1/images/abc.png' — so the renderer drew two cards
// and the second one (the host-relative fallback) can never load on a hub. The key is now the
// SERVED FILE NAME, not the URL spelling.

const { test } = require('node:test');
const assert = require('node:assert/strict');

if (typeof globalThis.escHtml !== 'function') {
  globalThis.escHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

delete require.cache[require.resolve('../public/js/message-renderer.js')];
const MR = require('../public/js/message-renderer.js');

test('a path token and its structured ref collapse to exactly one attachment', () => {
  const attachments = MR.extractImageAttachments({
    text: '[Image #1: "/U/.memda/data/images/abc.png"]',
    image_refs: [{ label: '[Image #1]', url: '/api/sessions/s1/images/abc.png' }],
  });
  assert.equal(attachments.length, 1, 'one file, one card');
  assert.equal(attachments[0].src, '/api/sessions/s1/images/abc.png',
    'the surviving card is the session-scoped one (the host-relative fallback cannot load on a hub)');
});

test('the token form and the served name agree through the other URL spellings too', () => {
  const cases = [
    ['/api/images/file/abc.png', '/api/images/file/abc.png'],
    ['/api/sessions/s9/images/abc.png', '/api/sessions/s9/images/abc.png'],
    ['http://host:3456/api/sessions/s9/images/abc.png', '/api/sessions/s9/images/abc.png'],
  ];
  for (const [url, expectedSrc] of cases) {
    const attachments = MR.extractImageAttachments({
      text: '[Image #1: "/U/.memda/data/images/abc.png"]',
      image_refs: [{ label: '[Image #1]', url }],
    });
    assert.equal(attachments.length, 1, `one card for ${url}`);
    assert.equal(attachments[0].src, expectedSrc);
  }
});

test('a structured ref plus a DIFFERENT text-token file stays two attachments', () => {
  const attachments = MR.extractImageAttachments({
    text: '[Image #2: "/U/.memda/data/images/def.png"]',
    image_refs: [{ label: '[Image #1]', url: '/api/sessions/s1/images/abc.png' }],
  });
  assert.equal(attachments.length, 2, 'two distinct files keep two cards');
  assert.deepEqual(attachments.map((item) => item.src), [
    '/api/sessions/s1/images/abc.png',
    '/api/images/file/def.png',
  ]);
});

test('de-dup is by served name, not by case (the store is case-insensitive on macOS)', () => {
  const attachments = MR.extractImageAttachments({
    text: '[Image #1: "/U/.memda/data/images/ABC.png"]',
    image_refs: [{ label: '[Image #1]', url: '/api/sessions/s1/images/abc.png' }],
  });
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].src, '/api/sessions/s1/images/abc.png');
});

test('two text tokens for the same file collapse, in the first token’s spelling', () => {
  const attachments = MR.extractImageAttachments({
    text: '[Image #1: "/U/.memda/data/images/abc.png"]\n\n[Image #1: "/api/sessions/s1/images/abc.png"]',
  });
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].src, '/api/images/file/abc.png');
});

test('a malformed percent-escape in the served name still de-dups (never throws)', () => {
  const attachments = MR.extractImageAttachments({
    text: '[Image #1: "/U/.memda/data/images/a%zzb.png"]',
    image_refs: [{ label: '[Image #1]', url: '/api/sessions/s1/images/a%zzb.png' }],
  });
  assert.equal(attachments.length, 1, 'the raw name is the fallback key');
  assert.equal(attachments[0].src, '/api/sessions/s1/images/a%zzb.png');
});
