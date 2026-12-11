'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  expandHostPath,
  normalizeCandidatePaths,
  inspectHostPaths,
} = require('../lib/host-path-status');

test('expands only leading home shorthand on the connected host', () => {
  assert.equal(expandHostPath('~', '/srv/ctm'), '/srv/ctm');
  assert.equal(expandHostPath('~/ws/project', '/srv/ctm'), '/srv/ctm/ws/project');
  assert.equal(expandHostPath('/Users/example-tester/ws/project', '/srv/ctm'), '/Users/example-tester/ws/project');
});

test('normalizes candidate paths with stable deduplication and a hard limit', () => {
  assert.deepEqual(
    normalizeCandidatePaths([' /one ', '/two', '/one', '', null, '/three'], 2),
    ['/one', '/two']
  );
});

test('reports directory truth from the connected host without following missing paths', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-path-'));
  const directory = path.join(root, 'project');
  const file = path.join(root, 'README.md');
  const missing = path.join(root, 'missing');
  fs.mkdirSync(directory);
  fs.writeFileSync(file, 'test\n');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const rows = await inspectHostPaths([directory, file, missing, directory]);
  assert.deepEqual(rows, [
    { path: directory, exists: true, directory: true },
    { path: file, exists: true, directory: false },
    { path: missing, exists: false, directory: false },
  ]);
});
