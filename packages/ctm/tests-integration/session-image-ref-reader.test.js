'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  sanitizeSessionImageSegment,
  readSessionImageRefsFromDir,
} = require('../lib/session-image-ref-reader');

test('session image ref reader uses the writer-compatible safe directory name', () => {
  assert.equal(sanitizeSessionImageSegment(' ../session / one '), 'session-one');
  assert.equal(sanitizeSessionImageSegment('...'), '');
});

test('session image ref reader asynchronously loads valid manifests and skips corrupt files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-image-ref-reader-'));
  try {
    const dir = path.join(root, 'session-one');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, '001.json'), JSON.stringify({
      submitted_at: '20260719T120000000Z',
      links: [{ filename: 'capture.png', link: 'capture.png', mime_type: 'image/png' }],
    }));
    fs.writeFileSync(path.join(dir, '002.json'), '{bad json');

    const refs = await readSessionImageRefsFromDir(root, 'session one');
    assert.equal(refs.length, 1);
    assert.equal(refs[0].links[0].filename, 'capture.png');
    assert.deepEqual(await readSessionImageRefsFromDir(root, 'missing'), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
