'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { rotateBoundedLog } = require('../lib/memda-supervisor');

test('rotates an oversized child crash log and retains a fixed file count', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-crash-rotation-'));
  const filePath = path.join(directory, 'crash.log');
  try {
    const current = 'x'.repeat(2048);
    fs.writeFileSync(filePath, current);
    fs.writeFileSync(`${filePath}.1`, 'previous-generation');
    assert.equal(rotateBoundedLog(filePath, { maxBytes: 1024, maxFiles: 3 }), true);
    assert.equal(fs.existsSync(filePath), false);
    assert.equal(fs.readFileSync(`${filePath}.1`, 'utf8'), current);
    assert.equal(fs.readFileSync(`${filePath}.2`, 'utf8'), 'previous-generation');
    assert.equal(fs.existsSync(`${filePath}.3`), false);

    fs.writeFileSync(filePath, 'small');
    assert.equal(rotateBoundedLog(filePath, { maxBytes: 1024, maxFiles: 3 }), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
