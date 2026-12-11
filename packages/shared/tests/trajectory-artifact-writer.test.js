'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const {
  pruneExpiredTrajectoryArtifacts,
  writeTrajectoryArtifact,
} = require('../trajectory-artifact-writer');

test('trajectory artifacts are default-off and physically separate', (t) => {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trajectory-disabled-')), 'artifacts');
  t.after(() => fs.rmSync(path.dirname(root), { recursive: true, force: true }));
  assert.deepEqual(writeTrajectoryArtifact({ root, events: [{ tool: 'never-written' }] }), { result: 'disabled' });
  assert.equal(fs.existsSync(root), false);
});

test('opt-in artifact retains trajectory but redacts secrets and keeps manifest payload-free', (t) => {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'trajectory-enabled-')), 'artifacts');
  t.after(() => fs.rmSync(path.dirname(root), { recursive: true, force: true }));
  const result = writeTrajectoryArtifact({
    enabled: true,
    root,
    provider: 'claude',
    runId: 'eval-1',
    nowMs: 1_000,
    retentionDays: 1,
    events: [{ type: 'tool_call', name: 'TOOL_CANARY', input: { query: 'useful', apiKey: 'sk-secret-canary' } },
      { type: 'reasoning_summary', text: 'REASONING_CANARY', authorization: 'Bearer secret-token-value' }],
  });
  const data = zlib.gunzipSync(fs.readFileSync(result.dataPath)).toString('utf8');
  const manifest = fs.readFileSync(result.manifestPath, 'utf8');
  assert.match(data, /TOOL_CANARY/);
  assert.match(data, /REASONING_CANARY/);
  assert.doesNotMatch(data, /sk-secret-canary|secret-token-value/);
  assert.doesNotMatch(manifest, /TOOL_CANARY|REASONING_CANARY|useful/);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  assert.equal(fs.statSync(result.dataPath).mode & 0o777, 0o600);

  assert.deepEqual(pruneExpiredTrajectoryArtifacts(root, { nowMs: 86_401_001 }), {
    manifestsRemoved: 1,
    dataFilesRemoved: 1,
  });
});
