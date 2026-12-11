'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPromptPurgeReadiness } = require('../lib/prompt-purge-capabilities');

function readyInput() {
  return {
    env: {
      CTM_PROMPT_HARD_PURGE: '1',
      CTM_PROMPT_PURGE_MASTER_KEY: Buffer.alloc(32, 3).toString('base64'),
      CTM_PROMPT_PURGE_PHYSICAL_PROFILE: 'encrypted-volume',
    },
    provider: { supported: true, stable: true },
    memda: { ready: true, legacyReversibleItems: 0, provenanceIncomplete: 0 },
    ctm: { ready: true, unsupportedArtifactCount: 0 },
    peers: [],
    backup: { supported: true, allVersionsEnumerable: true, immutable: false, resetVerified: true },
    media: { supported: true, provenanceComplete: true },
    storage: { ctm: 'sqlite', memda: 'sqlite', physicalSanitizationReady: true },
  };
}

test('hard-delete readiness is the conjunction of evidence-bearing adapters', () => {
  const result = buildPromptPurgeReadiness(readyInput());
  assert.equal(result.ready, true);
  assert.equal(result.checks.every((check) => check.ready), true);
});

test('feature, backup reset, and physical assurance cannot be enabled by unverified defaults', () => {
  const input = readyInput();
  input.env = {
    CTM_PROMPT_PURGE_MASTER_KEY: input.env.CTM_PROMPT_PURGE_MASTER_KEY,
    CTM_PROMPT_PURGE_PHYSICAL_PROFILE: 'encrypted-volume',
    CTM_PROMPT_PURGE_LOCAL_BACKUP_RESET: '1',
  };
  input.backup.resetVerified = false;
  input.storage.physicalSanitizationReady = false;
  const result = buildPromptPurgeReadiness(input);
  assert.equal(result.ready, false);
  assert.ok(result.reasons.includes('hard_purge_disabled'));
  assert.ok(result.reasons.includes('backup_versions_unverified'));
  assert.ok(result.reasons.includes('physical_sanitization_unqualified'));
});

test('unknown backup, PostgreSQL, legacy data, and incapable peers fail closed', () => {
  const input = readyInput();
  input.storage.memda = 'postgres';
  input.backup = { supported: false, reason: 'object_versions_unknown' };
  input.memda = { ready: false, legacyReversibleItems: 2, provenanceIncomplete: 1 };
  input.peers = [{ id: 'peer-a', online: false, generationAware: true, purgeAck: true, revocableEncryption: false }];
  const result = buildPromptPurgeReadiness(input);
  assert.equal(result.ready, false);
  assert.deepEqual(result.reasons.sort(), [
    'backup_versions_unverified',
    'legacy_reversible_data',
    'offline_replica_not_revocable',
    'postgres_physical_deletion_unqualified',
    'provenance_incomplete',
  ]);
  assert.equal(JSON.stringify(result).includes('peer-a'), false, 'readiness must not expose peer identity');
});

test('closure-linked CTM artifacts fail readiness until an owner adapter is qualified', () => {
  const input = readyInput();
  input.ctm = { ready: false, unsupportedArtifactCount: 2, reason: 'ctm_artifact_store_unqualified' };
  const result = buildPromptPurgeReadiness(input);
  assert.equal(result.ready, false);
  assert.ok(result.reasons.includes('ctm_artifact_store_unqualified'));
  assert.equal(result.checks.find((check) => check.id === 'ctm_artifacts').ready, false);
});
