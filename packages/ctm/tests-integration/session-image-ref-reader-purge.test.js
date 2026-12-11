'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { submittedAttachmentReference } = require('../lib/session-image-ref-reader');

test('submitted attachment reference lookup is exact and fail-closed', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-image-ref-purge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionDir = path.join(root, 'session-a');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'one.json'), JSON.stringify({
    links: [{ attachment_id: 'att-referenced' }],
    skipped: [{ attachment_id: 'att-skipped' }],
  }));

  assert.deepEqual(await submittedAttachmentReference(root, 'session-a', 'att-referenced'), {
    referenced: true, reason: 'submitted_reference',
  });
  assert.deepEqual(await submittedAttachmentReference(root, 'session-a', 'att-skipped'), {
    referenced: true, reason: 'submitted_reference',
  });
  assert.deepEqual(await submittedAttachmentReference(root, 'session-a', 'att-free'), {
    referenced: false, reason: 'unreferenced',
  });

  fs.writeFileSync(path.join(sessionDir, 'corrupt.json'), '{');
  assert.deepEqual(await submittedAttachmentReference(root, 'session-a', 'att-free'), {
    referenced: true, reason: 'manifest_unreadable',
  });
});
