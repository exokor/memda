'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const fixture = path.join(__dirname, '..', 'tests', 'fixtures', 'artifact-authority-process.js');

function withoutSharedSecrets() {
  // NODE_OPTIONS rides tests/env-guard.js into this spawned child, and that guard's STRIP
  // list deliberately deletes CTM_PROCESS_ROLE (plus its own "[test-env-guard] cleared ..."
  // stdout line would corrupt the pure-JSON stdout this fixture parses) -- strip NODE_OPTIONS
  // so env-guard.js never runs in this child at all and the role set below survives.
  const { NODE_OPTIONS, ...rest } = process.env;
  const env = { ...rest, CTM_PROCESS_ROLE: 'memda-runtime' };
  delete env.MEMDA_EXEC_GRANT_SECRET;
  delete env.MEMDA_ARTIFACT_CAPABILITY_V1_SECRET;
  delete env.CTM_ARTIFACT_CAPABILITY_V1_SECRET;
  return env;
}

function issue(root) {
  const result = spawnSync(process.execPath, [fixture, 'issue', root], {
    encoding: 'utf8', env: withoutSharedSecrets(),
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

test('separate Memda and CTM processes pair and verify without a shared secret', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-authority-e2e-'));
  try {
    const payload = issue(root);
    assert.equal(payload.capability.version, 2);
    assert.equal(Object.hasOwn(payload.descriptor, 'privateKeyPkcs8Der'), false);
    const checked = spawnSync(process.execPath, [fixture, 'verify', encode(payload)], {
      encoding: 'utf8', env: { ...withoutSharedSecrets(), CTM_PROCESS_ROLE: 'ctm-server' },
    });
    assert.equal(checked.status, 0, checked.stderr);
    const result = JSON.parse(checked.stdout);
    assert.equal(result.paired.ok, true);
    assert.equal(result.verified.valid, true);
    assert.equal(result.policy.decision, 'allow');
    assert.equal(result.policy.coverage[0].source, 'artifact-capability');
    assert.equal(result.snapshot.paired, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Memda restart fails closed until re-pair and CTM adoption restores only the current generation', () => {
  const oldRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-authority-old-'));
  const newRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-authority-new-'));
  try {
    const oldPayload = issue(oldRoot);
    const newPayload = issue(newRoot);
    assert.notEqual(oldPayload.descriptor.kid, newPayload.descriptor.kid);
    assert.notEqual(oldPayload.descriptor.authorityEpoch, newPayload.descriptor.authorityEpoch);
    const checked = spawnSync(process.execPath, [fixture, 'lifecycle', encode(oldPayload), encode(newPayload)], {
      encoding: 'utf8', env: { ...withoutSharedSecrets(), CTM_PROCESS_ROLE: 'ctm-server' },
    });
    assert.equal(checked.status, 0, checked.stderr);
    const result = JSON.parse(checked.stdout);
    assert.equal(result.pairOld.ok, true);
    assert.equal(result.oldBeforeRestart.decision, 'allow');
    assert.equal(result.oldDuringGap.decision, 'ask');
    assert.equal(result.newDuringGap.decision, 'ask');
    assert.equal(result.pairNew.ok, true);
    assert.equal(result.oldAfterRepair.decision, 'ask');
    assert.equal(result.newAfterRepair.decision, 'allow');
    assert.equal(result.adopted.ok, true);
    assert.equal(result.newAfterAdoption.decision, 'allow');
  } finally {
    fs.rmSync(oldRoot, { recursive: true, force: true });
    fs.rmSync(newRoot, { recursive: true, force: true });
  }
});
