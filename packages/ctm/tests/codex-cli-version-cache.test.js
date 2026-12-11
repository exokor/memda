'use strict';

//
// The version probe spawns the CLI, so it is cached per BINARY IDENTITY — (realpath, mtimeMs,
// size). Two launches of the same installed binary probe once; an upgraded/reinstalled binary is a
// cache miss (the answer is never stale); and a probe that fails is remembered as "unknown" ('')
// for that identity rather than retried on every launch, and never throws into the launch path.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { codexCliVersionCached, _clearCodexCliVersionCache } = require('../lib/codex-cli-version-cache');

let root;
let counter = 0;

function exe(name, body = '#!/bin/sh\necho "codex-cli 0.167.0"\n') {
  const file = path.join(root, name);
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return file;
}

// An injected probe that counts its calls and answers with the next queued version.
function countingProbe(results) {
  return async () => { counter += 1; return results; };
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-version-cache-'));
  _clearCodexCliVersionCache();
});

after(() => {
  _clearCodexCliVersionCache();
  fs.rmSync(root, { recursive: true, force: true });
});

test('two calls for one unchanged binary probe once; a changed mtime re-probes', async () => {
  const bin = exe('codex-a');
  _clearCodexCliVersionCache();
  counter = 0;
  const probe = countingProbe('0.167.0');

  assert.equal(await codexCliVersionCached(bin, { probe }), '0.167.0');
  assert.equal(await codexCliVersionCached(bin, { probe }), '0.167.0');
  assert.equal(counter, 1, 'the second call must be served from the cache');

  // Same file, new mtime: a different identity, so the probe runs again (an upgrade/reinstall must
  // never keep yesterday's answer).
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(bin, later, later);
  assert.equal(await codexCliVersionCached(bin, { probe }), '0.167.0');
  assert.equal(counter, 2, 'a new mtime is a new identity');

  // …and the new answer is cached in turn.
  assert.equal(await codexCliVersionCached(bin, { probe }), '0.167.0');
  assert.equal(counter, 2);
});

test('a throwing probe resolves to unknown (""), is cached, and never throws', async () => {
  const bin = exe('codex-boom');
  _clearCodexCliVersionCache();
  counter = 0;
  const probe = async () => { counter += 1; throw new Error('spawn failed'); };

  assert.equal(await codexCliVersionCached(bin, { probe }), '');
  assert.equal(await codexCliVersionCached(bin, { probe }), '');
  assert.equal(counter, 1, 'a failed probe is remembered, not retried per launch');
});

test('an empty/undefined probe answer is unknown and is cached as such', async () => {
  const bin = exe('codex-empty');
  _clearCodexCliVersionCache();
  counter = 0;
  assert.equal(await codexCliVersionCached(bin, { probe: countingProbe('') }), '');
  assert.equal(await codexCliVersionCached(bin, { probe: countingProbe(undefined) }), '');
  assert.equal(counter, 1);
});

test('the probe is asked about the command it was handed, and its answer is trimmed', async () => {
  const bin = exe('codex-args');
  _clearCodexCliVersionCache();
  const seen = [];
  const probe = async (binary, signal) => { seen.push([binary, signal]); return '  codex-cli 0.999.0\n'; };

  assert.equal(await codexCliVersionCached(bin, { probe }), 'codex-cli 0.999.0');
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], bin);
});

test('a command that resolves to nothing is cached under the command string, not re-probed per call', async () => {
  _clearCodexCliVersionCache();
  counter = 0;
  const probe = countingProbe('0.167.0');
  const missing = path.join(root, 'definitely-not-here', 'codex');

  assert.equal(await codexCliVersionCached(missing, { probe }), '0.167.0');
  assert.equal(await codexCliVersionCached(missing, { probe }), '0.167.0');
  assert.equal(counter, 1);
});

test('the default probe reads the binary\'s real --version output', async () => {
  const bin = exe('codex-real');
  _clearCodexCliVersionCache();
  assert.equal(await codexCliVersionCached(bin), '0.167.0');

  // An executable that exits 0 without a version is UNKNOWN, not a crash.
  const silent = exe('codex-silent', '#!/bin/sh\nexit 0\n');
  _clearCodexCliVersionCache();
  assert.equal(await codexCliVersionCached(silent), '');

  // A binary that cannot be executed at all is UNKNOWN too — the launch must not depend on it.
  _clearCodexCliVersionCache();
  assert.equal(await codexCliVersionCached(path.join(root, 'no-such-binary')), '');
});

test('two concurrent calls share one probe', async () => {
  const bin = exe('codex-concurrent');
  _clearCodexCliVersionCache();
  counter = 0;
  const probe = async () => { counter += 1; await new Promise((resolve) => setTimeout(resolve, 5)); return '0.167.0'; };

  const [first, second] = await Promise.all([
    codexCliVersionCached(bin, { probe }),
    codexCliVersionCached(bin, { probe }),
  ]);
  assert.equal(first, '0.167.0');
  assert.equal(second, '0.167.0');
  assert.equal(counter, 1);
});
