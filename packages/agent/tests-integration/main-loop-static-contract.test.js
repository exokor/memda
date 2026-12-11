'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const checker = path.resolve(__dirname, '..', 'scripts', 'check-main-loop-contract.js');
const ledger = path.resolve(__dirname, '..', 'config', 'main-loop-exemptions.json');

test('main-loop static contract passes the reviewed production zones', () => {
  const result = spawnSync(process.execPath, [checker], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('main-loop static contract rejects a new synchronous fixture', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-main-zone-'));
  const fixture = path.join(dir, 'new-handler.js');
  fs.writeFileSync(fixture, "require('node:fs').readFileSync('/tmp/value', 'utf8');\n");
  try {
    const result = spawnSync(process.execPath, [checker, '--ledger', ledger, '--files', fixture], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /sync_io count 1 exceeds reviewed baseline 0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main-loop static contract rejects an api-memda raw brain list fixture', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-main-zone-provider-read-'));
  const fixture = path.join(dir, 'api-memda.js');
  fs.writeFileSync(fixture, 'brain.listFixtureRows();\n');
  try {
    const result = spawnSync(process.execPath, [checker, '--ledger', ledger, '--files', fixture], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /unbounded_brain_read count 1 exceeds reviewed baseline 0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
