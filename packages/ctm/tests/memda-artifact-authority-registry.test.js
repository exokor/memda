'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { ArtifactAuthority } = require('@memda/agent/lib/artifact-authority');
const { ArtifactAuthorityRegistry } = require('../lib/memda-artifact-authority-registry');

test('CTM pairs only the authenticated supervised Memda generation and clears on exit', () => {
  const authority = new ArtifactAuthority();
  const registry = new ArtifactAuthorityRegistry();
  const descriptor = authority.publicDescriptor({ instanceTag: 'dev', pid: 123 });

  assert.deepEqual(registry.pair(descriptor, {
    expectedPid: 123,
    expectedInstanceTag: 'dev',
    supervisorGeneration: 7,
  }), { ok: true, reason: '' });
  assert.equal(registry.snapshot().paired, true);
  assert.equal(registry.snapshot().supervisorGeneration, 7);
  assert.equal(registry.pair(descriptor, { expectedPid: 124, expectedInstanceTag: 'dev' }).reason, 'pid_mismatch');
  registry.clear('memda_exit');
  assert.equal(registry.verify({}).reason, 'authority_not_ready');
});

test('CTM rejects descriptors without a bounded authority epoch', () => {
  const authority = new ArtifactAuthority();
  const descriptor = authority.publicDescriptor({ instanceTag: 'dev', pid: 123 });

  for (const authorityEpoch of ['', 'x'.repeat(129)]) {
    const registry = new ArtifactAuthorityRegistry();
    assert.equal(registry.pair({ ...descriptor, authorityEpoch }, {
      expectedPid: 123,
      expectedInstanceTag: 'dev',
    }).reason, 'invalid_descriptor');
    assert.equal(registry.snapshot().paired, false);
  }
});
