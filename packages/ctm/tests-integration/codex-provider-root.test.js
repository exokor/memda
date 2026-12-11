'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const codexPaths = require('../lib/codex-paths');

test('resolveCodexSessionsRoot enrolls a validated relocation with stable identity', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-root-')));
  try {
    const target = path.join(tmp, 'target');
    const configured = path.join(tmp, 'sessions');
    fs.mkdirSync(target, { mode: 0o700 });
    fs.symlinkSync(target, configured);

    const root = codexPaths.resolveCodexSessionsRoot({ configuredPath: configured });
    const stat = fs.statSync(target);
    assert.deepEqual(root, {
      configuredPath: configured,
      canonicalPath: fs.realpathSync(target),
      dev: Number(stat.dev),
      ino: Number(stat.ino),
      layout: 'dated',
      enrolled: true,
      allowRootSymlink: true,
      validationStatus: 'validated',
      refusalCode: '',
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveCodexSessionsRoot rejects an unsafe writable target', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-root-unsafe-')));
  try {
    const target = path.join(tmp, 'target');
    fs.mkdirSync(target, { mode: 0o777 });
    fs.chmodSync(target, 0o777);
    const root = codexPaths.resolveCodexSessionsRoot({ configuredPath: target });
    assert.equal(root.validationStatus, 'refused');
    assert.equal(root.refusalCode, 'unsafe-permissions');
    assert.equal(root.canonicalPath, fs.realpathSync(target));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
