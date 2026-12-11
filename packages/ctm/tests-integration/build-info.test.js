'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readBuildInfo, resetBuildInfoCache, writeBuildInfo } = require('../lib/build-info');

test('build info reads durable artifact before env fallbacks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-build-info-'));
  try {
    const file = path.join(dir, 'build-info.json');
    writeBuildInfo(file, {
      version: '1.2.3',
      sha: 'abc123def456',
      builtAt: '2026-07-08T00:00:00Z',
      release: 'rel-1',
    });
    const info = readBuildInfo({
      env: { CTM_BUILD_INFO_FILE: file, CTM_BUILD_SHA: 'env-sha' },
      gitFallback: false,
    });
    assert.equal(info.version, '1.2.3');
    assert.equal(info.sha, 'abc123def456');
    assert.equal(info.builtAt, '2026-07-08T00:00:00Z');
    assert.equal(info.release, 'rel-1');
    assert.equal(info.source, 'build-info.json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('build info memoizes default process reads until reset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-build-info-cache-'));
  const previous = process.env.CTM_BUILD_INFO_FILE;
  try {
    const file = path.join(dir, 'build-info.json');
    process.env.CTM_BUILD_INFO_FILE = file;
    resetBuildInfoCache();
    writeBuildInfo(file, { version: '1.0.0', sha: 'first-sha', release: 'rel-first' });
    const first = readBuildInfo();
    writeBuildInfo(file, { version: '1.0.0', sha: 'second-sha', release: 'rel-second' });
    const cached = readBuildInfo();
    assert.equal(cached.sha, 'first-sha');

    resetBuildInfoCache();
    const uncached = readBuildInfo();
    assert.equal(uncached.sha, 'second-sha');
    assert.equal(first.source, 'build-info.json');
  } finally {
    resetBuildInfoCache();
    if (previous == null) delete process.env.CTM_BUILD_INFO_FILE; else process.env.CTM_BUILD_INFO_FILE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
