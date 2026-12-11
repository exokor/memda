'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPromptPurgeRuntime } = require('../lib/prompt-purge-runtime');

test('runtime preflight uses the Memda owner and DB-owner intent path', async () => {
  const calls = [];
  const runtime = createPromptPurgeRuntime({
    env: {
      CTM_PROMPT_HARD_PURGE: '1',
      CTM_PROMPT_PURGE_MASTER_KEY: Buffer.alloc(32, 1).toString('base64'),
      CTM_PROMPT_PURGE_PHYSICAL_PROFILE: 'test-isolated',
    },
    listSessions: () => [{
      id: 'ctm-1', type: 'memda', chatSessionId: 'wall-1', jsonlPath: '/tmp/wall-1.jsonl',
    }],
    memdaRequest: async (path, options) => {
      calls.push(['memda', path, options]);
      if (path.endsWith('/purge/backup-inventory')) {
        return { status: 200, json: { data: [] } };
      }
      if (path.endsWith('/purge/media-readiness')) {
        return { status: 200, json: { data: { supported: true, provenanceComplete: true } } };
      }
      return {
        status: 200,
        json: { data: {
          closure: {
            absent: false, sessions: ['wall-1'], sourceMessageIds: ['source-1'],
            generations: { 'wall-1': 1 }, impact: { versions: 1 }, attachments: [],
          },
          readiness: { ready: true, legacyReversibleItems: 0, provenanceIncomplete: 0 },
        } },
      };
    },
    dbWorker: async (op, payload, options) => {
      calls.push(['db', op, payload, options]);
      if (op === 'getCtmPromptPurgeReadiness') {
        return { ready: true, unsupportedArtifactCount: 0 };
      }
      if (op === 'listPromptPurgeBackupVersions') return [];
      if (op === 'createPromptPurgeIntent') {
        return { intentId: 'intent', generationEtag: '"g"', expiresAt: 10, impact: { versions: 1 } };
      }
      throw new Error(`unexpected ${op}`);
    },
    transcripts: { purge: async () => {}, verify: async () => ({ absent: true }) },
  });
  const result = await runtime.preflight({ conversationSessionId: 'wall-1', sourceMessageId: 'source-1' });
  assert.equal(result.intentId, 'intent');
  assert.equal(calls[0][1], '/api/memda/conversations/wall-1/purge/preflight');
  assert.equal(calls[1][1], 'getCtmPromptPurgeReadiness');
  assert.equal(calls[2][1], 'listPromptPurgeBackupVersions');
  assert.equal(calls[3][1], '/api/memda/conversations/_backup/purge/backup-inventory');
  assert.equal(calls[4][1], '/api/memda/conversations/wall-1/purge/media-readiness');
  assert.equal(calls[5][1], 'createPromptPurgeIntent');
  assert.deepEqual(calls[5][2].closure.ctmSessionIds, ['ctm-1']);
});

test('runtime fails closed when any closure transcript or configured backup is unavailable', async () => {
  const base = {
    env: {
      CTM_PROMPT_HARD_PURGE: '1',
      CTM_PROMPT_PURGE_MASTER_KEY: Buffer.alloc(32, 1).toString('base64'),
      CTM_PROMPT_PURGE_PHYSICAL_PROFILE: 'test-isolated',
    },
    dbWorker: async (op) => {
      if (op === 'getCtmPromptPurgeReadiness') return { ready: true, unsupportedArtifactCount: 0 };
      throw new Error('DB owner must not run');
    },
    transcripts: { purge: async () => {}, verify: async () => ({ absent: true }) },
    media: {
      capabilities: async () => ({ supported: true, provenanceComplete: true }),
      purge: async () => ({ verified: true }),
      verify: async () => ({ absent: true }),
    },
    memdaRequest: async () => ({ status: 200, json: { data: {
      closure: {
        absent: false, sessions: ['wall-1'], sourceMessageIds: ['source-1'],
        generations: { 'wall-1': 1 }, impact: {}, attachments: [],
      },
      readiness: { ready: true, legacyReversibleItems: 0, provenanceIncomplete: 0 },
    } } }),
  };
  const missing = createPromptPurgeRuntime({ ...base, listSessions: () => [] });
  await assert.rejects(missing.preflight({ conversationSessionId: 'wall-1', sourceMessageId: 'source-1' }),
    (error) => error.code === 'provider_rewriter_unavailable');

  const backup = createPromptPurgeRuntime({
    ...base,
    env: { ...base.env, CTM_BACKUP_DIR: '/configured' },
    listSessions: () => [{ id: 'ctm-1', type: 'memda', chatSessionId: 'wall-1', jsonlPath: '/tmp/a' }],
  });
  await assert.rejects(backup.preflight({ conversationSessionId: 'wall-1', sourceMessageId: 'source-1' }),
    (error) => error.code === 'hard_delete_unavailable' && error.remediation.includes('backup_versions_unverified'));
});

test('runtime uses adapter probes rather than env flags for backup, media, and physical readiness', async () => {
  const calls = [];
  const runtime = createPromptPurgeRuntime({
    env: {
      CTM_PROMPT_HARD_PURGE: '1',
      CTM_PROMPT_PURGE_MASTER_KEY: Buffer.alloc(32, 2).toString('base64'),
      CTM_PROMPT_PURGE_PHYSICAL_PROFILE: 'encrypted-volume',
      CTM_BACKUP_DIR: '/configured-but-qualified',
    },
    physicalSanitization: { ready: true, profile: 'encrypted-volume' },
    listSessions: () => [{
      id: 'ctm-1', type: 'memda', chatSessionId: 'wall-1', jsonlPath: '/tmp/wall-1.jsonl',
    }],
    memdaRequest: async () => ({ status: 200, json: { data: {
      closure: {
        absent: false, sessions: ['wall-1'], sourceMessageIds: ['source-1'],
        generations: { 'wall-1': 1 }, impact: { versions: 1 }, attachments: [{
          id: 'attachment-1', objectId: 'object-1', revisionId: 'revision-1',
        }],
      },
      readiness: { ready: true, legacyReversibleItems: 0, provenanceIncomplete: 0 },
    } } }),
    dbWorker: async (op) => {
      if (op === 'getCtmPromptPurgeReadiness') return { ready: true, unsupportedArtifactCount: 0 };
      if (op === 'createPromptPurgeIntent') return { intentId: 'intent', generationEtag: '"g"' };
      throw new Error(`unexpected ${op}`);
    },
    backups: {
      capabilities: async () => ({
        supported: true, allVersionsEnumerable: true, immutable: false, resetVerified: true,
      }),
      purge: async () => ({ verified: true }),
      baseline: async () => ({ verified: true }),
      verify: async () => ({ absent: true }),
    },
    media: {
      capabilities: async () => ({ supported: true, provenanceComplete: true }),
      purge: async () => ({ verified: true }),
      verify: async () => ({ absent: true }),
    },
    peers: {
      capabilities: async () => [],
      purge: async () => ({ verified: true }),
      verify: async () => ({ absent: true }),
    },
    transcripts: { purge: async () => {}, verify: async () => ({ absent: true }) },
    sanitizer: { run: async () => ({ verified: true }) },
  });
  const result = await runtime.preflight({ conversationSessionId: 'wall-1', sourceMessageId: 'source-1' });
  assert.equal(result.intentId, 'intent');
  assert.deepEqual(calls, []);
});

test('encrypted-volume profile without independently supplied evidence fails closed', async () => {
  const runtime = createPromptPurgeRuntime({
    env: {
      CTM_PROMPT_HARD_PURGE: '1',
      CTM_PROMPT_PURGE_MASTER_KEY: Buffer.alloc(32, 2).toString('base64'),
      CTM_PROMPT_PURGE_PHYSICAL_PROFILE: 'encrypted-volume',
    },
    listSessions: () => [{ id: 'ctm-1', type: 'memda', chatSessionId: 'wall-1', jsonlPath: '/tmp/a' }],
    memdaRequest: async () => ({ status: 200, json: { data: {
      closure: { absent: false, sessions: ['wall-1'], sourceMessageIds: ['source-1'], generations: { 'wall-1': 1 }, attachments: [] },
      readiness: { ready: true, legacyReversibleItems: 0, provenanceIncomplete: 0 },
    } } }),
    dbWorker: async (op) => {
      if (op === 'getCtmPromptPurgeReadiness') return { ready: true, unsupportedArtifactCount: 0 };
      throw new Error('DB owner must not run');
    },
    transcripts: { purge: async () => {}, verify: async () => ({ absent: true }) },
    media: {
      capabilities: async () => ({ supported: true, provenanceComplete: true }),
      purge: async () => ({ verified: true }),
      verify: async () => ({ absent: true }),
    },
  });
  await assert.rejects(runtime.preflight({ conversationSessionId: 'wall-1', sourceMessageId: 'source-1' }),
    (error) => error.code === 'hard_delete_unavailable'
      && error.remediation.includes('physical_sanitization_unqualified'));
});

test('legacy migration requires an unchanged explicit inventory and uses the normal fenced coordinator', async () => {
  const env = {
    CTM_PROMPT_HARD_PURGE: '1',
    CTM_PROMPT_PURGE_MASTER_KEY: Buffer.alloc(32, 9).toString('base64'),
    CTM_PROMPT_PURGE_PHYSICAL_PROFILE: 'test-isolated',
  };
  const calls = [];
  let inventoryCalls = 0;
  let acceptedClosure = null;
  const closure = {
    absent: false,
    sessions: ['wall-legacy'],
    sourceMessageIds: ['source-legacy'],
    generations: { 'wall-legacy': 1 },
    impact: { versions: 1, responses: 1 },
    attachments: [],
  };
  const runtime = createPromptPurgeRuntime({
    env,
    listSessions: () => [{
      id: 'ctm-legacy', type: 'memda', chatSessionId: 'wall-legacy', jsonlPath: '/tmp/legacy.jsonl',
    }],
    memdaRequest: async (path) => {
      calls.push(path);
      if (path.endsWith('/purge/legacy-inventory')) {
        inventoryCalls += 1;
        return { status: 200, json: { data: inventoryCalls < 3 ? {
          families: [{ sessionId: 'wall-legacy', sourceMessageId: 'source-legacy' }],
          summary: { families: 1, legacyItems: 1, ambiguousItems: 0 },
          digest: 'stable-inventory',
        } : {
          families: [], summary: { families: 0, legacyItems: 0, ambiguousItems: 0 }, digest: 'empty-inventory',
        } } };
      }
      if (path.endsWith('/purge/preflight')) {
        return { status: 200, json: { data: {
          closure,
          readiness: {
            ready: false,
            legacyReversibleItems: 1,
            provenanceIncomplete: 0,
            unsupportedArtifactStores: 0,
            backupCopies: 0,
          },
        } } };
      }
      if (path.endsWith('/purge/verify')) return { status: 200, json: { data: { absent: true } } };
      return { status: 200, json: { data: { verified: true } } };
    },
    dbWorker: async (op, payload) => {
      calls.push(op);
      if (op === 'getCtmPromptPurgeReadiness') return { ready: true, unsupportedArtifactCount: 0 };
      if (op === 'createPromptPurgeIntent') {
        acceptedClosure = payload.closure;
        return { intentId: 'legacy-family-intent', generationEtag: '"legacy-generation"', impact: closure.impact };
      }
      if (op === 'startPromptPurgeJob') {
        return { jobId: 'legacy-job', closure: acceptedClosure, impact: closure.impact };
      }
      if (op === 'fencePromptPurgeJob') return { 'ctm-legacy': 2 };
      if (op === 'verifyCtmPromptFamilyAbsent') return { absent: true };
      return {};
    },
    transcripts: {
      purge: async () => { calls.push('transcript-purge'); },
      verify: async () => ({ absent: true }),
    },
    peers: { capabilities: async () => [], purge: async () => {}, verify: async () => ({ absent: true }) },
    backups: {
      capabilities: async () => ({ supported: true, allVersionsEnumerable: true, immutable: false, noCopies: true }),
      purge: async () => {}, baseline: async () => ({ verified: true }), verify: async () => ({ absent: true }),
    },
    media: {
      capabilities: async () => ({ supported: true, provenanceComplete: true }),
      purge: async () => {}, verify: async () => ({ absent: true }),
    },
    sanitizer: { run: async () => ({ verified: true }) },
  });

  const migration = await runtime.legacyMigrationPreflight();
  assert.equal(migration.impact.families, 1);
  assert.ok(migration.intent);
  const result = await runtime.executeLegacyMigration({ intent: migration.intent });
  assert.deepEqual(result, {
    complete: true,
    completed: 1,
    remaining: { families: 0, legacyItems: 0, ambiguousItems: 0 },
  });
  assert.ok(calls.indexOf('fencePromptPurgeJob') < calls.indexOf('transcript-purge'));
  assert.equal(inventoryCalls, 3);
});
