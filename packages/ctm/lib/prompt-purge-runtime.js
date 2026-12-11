'use strict';

const crypto = require('node:crypto');
const { createPromptPurgeCoordinator, purgeError } = require('./prompt-purge-coordinator');
const { buildPromptPurgeReadiness } = require('./prompt-purge-capabilities');
const { createTranscriptPurgeAdapter } = require('./prompt-purge-transcript-client');
const { createPromptPurgePeerAdapter } = require('./prompt-purge-peer-adapter');
const { createPromptPurgeBackupAdapter } = require('./prompt-purge-backup-adapter');
const { createPromptPurgeMediaAdapter } = require('./prompt-purge-media-adapter');

function _upstreamData(upstream, operation) {
  if (upstream?.status >= 200 && upstream.status < 300) return upstream.json?.data ?? upstream.json ?? {};
  throw purgeError(
    upstream?.json?.code || 'memda_purge_unavailable',
    `Memda ${operation} failed`,
    Number(upstream?.status) || 503,
    Number(upstream?.status) >= 500,
  );
}

function _configuredExternalBackup(env, status = {}) {
  return !!String(
    env.CTM_BACKUP_TARGET || env.CTM_LITESTREAM_REPLICA_URL || '',
  ).trim() || status.externalReplication === true;
}

function createPromptPurgeRuntime(options = {}) {
  const env = options.env || process.env;
  const dbWorker = options.dbWorker;
  const memdaRequest = options.memdaRequest;
  const listSessions = options.listSessions;
  if (typeof dbWorker !== 'function' || typeof memdaRequest !== 'function' || typeof listSessions !== 'function') {
    throw new TypeError('Prompt purge runtime requires DB owner, Memda, and session adapters');
  }

  const request = async (sessionId, command, body) => _upstreamData(await memdaRequest(
    `/api/memda/conversations/${encodeURIComponent(sessionId)}/purge/${command}`,
    { method: 'POST', body: { materializer: 'ctm', ...body } },
  ), command);

  const sources = {
    async resolve(closure) {
      const sessions = Array.from(listSessions() || []);
      const required = new Set((closure.sessions || []).map(String));
      const resolved = [];
      for (const session of sessions) {
        if (session?.type !== 'memda') continue;
        const conversationSessionId = String(session.chatSessionId || session.agentSessionId || '');
        if (!required.has(conversationSessionId)) continue;
        resolved.push({
          ctmSessionId: String(session.id || session.ctmSessionId || ''),
          conversationSessionId,
          jsonlPath: String(session.jsonlPath || ''),
          active: !!session.abortController,
          sourceMessageIds: closure.sourceMessageIds || [],
        });
      }
      const covered = new Set(resolved.filter((item) => item.ctmSessionId && item.jsonlPath)
        .map((item) => item.conversationSessionId));
      if (Array.from(required).some((id) => !covered.has(id))) {
        throw purgeError('provider_rewriter_unavailable', 'An exact provider transcript is unavailable', 503);
      }
      return resolved;
    },
  };

  const dbOps = {
    createIntent: (closure) => dbWorker('createPromptPurgeIntent', { closure }, { priority: 'high' }),
    startJob: (input) => dbWorker('startPromptPurgeJob', input, { priority: 'high' }),
    setPhase: (jobId, phase, errorCode = '') => dbWorker(
      'setPromptPurgeJobPhase', { jobId, phase, errorCode }, { priority: 'high' },
    ),
    fence: (jobId) => dbWorker('fencePromptPurgeJob', { jobId }, { priority: 'high' }),
    purge: (jobId) => dbWorker('purgeCtmPromptFamily', { jobId }, { priority: 'low' }),
    verify: (jobId) => dbWorker('verifyCtmPromptFamilyAbsent', { jobId }, { priority: 'low' }),
    releaseFence: (sessionIds) => dbWorker('releasePromptPurgeFence', { sessionIds }, { priority: 'high' }),
    finalize: (jobId) => dbWorker('finalizePromptPurgeJob', { jobId }, { priority: 'high' }),
    listPending: () => dbWorker('listPendingPromptPurgeJobs', {}, { priority: 'low' }),
  };

  const memda = {
    preflight: ({ conversationSessionId, sourceMessageId }) => request(
      conversationSessionId, 'preflight', { source_message_id: sourceMessageId },
    ),
    fence: ({ closure, expectedGenerations }) => request(
      closure.sessions?.[0] || '', 'fence', {
        closure,
        expected_generations: expectedGenerations,
      },
    ),
    purge: ({ closure, expectedGenerations }) => request(
      closure.sessions?.[0] || '', 'apply', {
        closure,
        expected_generations: expectedGenerations,
      },
    ),
    verify: async ({ closure }) => request(closure.sessions?.[0] || '', 'verify', { closure }),
    sanitize: async ({ closure }) => request(closure.sessions?.[0] || '', 'sanitize', { closure }),
    releaseFence: async ({ closure }) => request(closure.sessions?.[0] || '', 'release', { closure }),
  };

  const backupStatus = options.backupStatus || {};
  const externalBackupConfigured = _configuredExternalBackup(env, backupStatus);
  const defaultBackupBackends = [
    {
      enumerateVersions: () => dbWorker(
        'listPromptPurgeBackupVersions', {}, { priority: 'low' },
      ),
      deleteVersion: (version) => dbWorker(
        'deletePromptPurgeBackupVersion', { version }, { priority: 'low' },
      ),
      createBaseline: ({ jobId }) => dbWorker(
        'createPromptPurgeBackupBaseline', { jobId }, { priority: 'low' },
      ),
      restoreAndVerifyAbsent: ({ baseline, closure }) => dbWorker(
        'restoreAndVerifyPromptPurgeBackupAbsent', { baseline, closure }, { priority: 'low' },
      ),
    },
    {
      enumerateVersions: () => request('_backup', 'backup-inventory', {}),
      deleteVersion: (version) => request('_backup', 'backup-delete', { version }),
      createBaseline: ({ jobId }) => request('_backup', 'backup-baseline', { job_id: jobId }),
      restoreAndVerifyAbsent: ({ baseline, closure }) => request(
        '_backup', 'backup-verify', { baseline, closure },
      ),
    },
  ];
  const backups = options.backups || createPromptPurgeBackupAdapter({
    backends: Array.isArray(options.backupBackends)
      ? options.backupBackends : defaultBackupBackends,
    allowNoBackups: false,
  });
  const media = options.media || (options.mediaBackend
    ? createPromptPurgeMediaAdapter({ backend: options.mediaBackend })
    : {
      capabilities: ({ closure }) => request(
        closure.sessions?.[0] || '', 'media-readiness', { closure },
      ),
      purge: ({ closure }) => request(
        closure.sessions?.[0] || '', 'media-apply', { closure },
      ),
      verify: ({ closure }) => request(
        closure.sessions?.[0] || '', 'media-verify', { closure },
      ),
    });
  const peers = options.peers || createPromptPurgePeerAdapter({
    env,
    fetch: options.fetch || global.fetch,
    dbWorker,
  });
  const sanitizer = options.sanitizer || {
    run: async ({ closure }) => {
      const profile = String(env.CTM_PROMPT_PURGE_PHYSICAL_PROFILE || '').toLowerCase();
      const memdaStorage = await memda.sanitize({ closure });
      await dbWorker('checkpointWalOrThrow', { mode: 'TRUNCATE' }, { priority: 'low' });
      await dbWorker('runVacuum', {}, { priority: 'low' });
      return {
        verified: memdaStorage.verified === true
          && (profile === 'test-isolated' || options.physicalSanitization?.ready === true),
      };
    },
  };
  const capabilities = options.capabilities || {
    async evaluate({ closure, transcriptSources, memda: memdaReadiness, legacyMigration = false }) {
      const ctmReadiness = await dbWorker(
        'getCtmPromptPurgeReadiness', { closure }, { priority: 'low' },
      );
      const configuredPeers = typeof peers.capabilities === 'function'
        ? await peers.capabilities()
        : (Array.isArray(options.peerCapabilities) ? options.peerCapabilities : []);
      let backupCapabilities = typeof backups.capabilities === 'function'
        ? await backups.capabilities({ closure })
        : { supported: false, allVersionsEnumerable: false, immutable: false, resetVerified: false };
      if (!options.backups && externalBackupConfigured) {
        backupCapabilities = {
          supported: false,
          allVersionsEnumerable: false,
          immutable: false,
          noCopies: false,
          resetVerified: false,
        };
      }
      const mediaCapabilities = typeof media.capabilities === 'function'
        ? await media.capabilities({ closure })
        : { supported: false, provenanceComplete: false };
      const physicalProfile = String(env.CTM_PROMPT_PURGE_PHYSICAL_PROFILE || '').toLowerCase();
      const physicalReady = physicalProfile === 'test-isolated'
        || (options.physicalSanitization?.ready === true
          && String(options.physicalSanitization.profile || '').toLowerCase() === physicalProfile);
      return buildPromptPurgeReadiness({
        env,
        memda: legacyMigration ? {
          ...memdaReadiness,
          ready: Number(memdaReadiness.provenanceIncomplete || 0) === 0
            && Number(memdaReadiness.unsupportedArtifactStores || 0) === 0,
          legacyReversibleItems: 0,
        } : memdaReadiness,
        ctm: ctmReadiness,
        provider: {
          supported: transcriptSources.length > 0 && transcriptSources.every((item) => !!item.jsonlPath),
          stable: transcriptSources.every((item) => !item.active),
        },
        peers: configuredPeers,
        backup: backupCapabilities,
        media: mediaCapabilities,
        storage: {
          ctm: options.ctmStorage || 'sqlite',
          memda: options.memdaStorage || 'sqlite',
          physicalSanitizationReady: physicalReady,
        },
      });
    },
  };

  const coordinator = createPromptPurgeCoordinator({
    dbOps,
    memda,
    sources,
    transcripts: options.transcripts || createTranscriptPurgeAdapter(),
    capabilities,
    peers,
    backups,
    media,
    sanitizer,
    broadcast: options.broadcast,
  });
  const migrationKey = () => {
    const raw = String(env.CTM_PROMPT_PURGE_MASTER_KEY || '').trim();
    if (!raw) throw purgeError('purge_key_unavailable', 'Prompt purge key is unavailable', 503);
    return crypto.createHash('sha256').update(raw).digest();
  };
  const readLegacyInventory = async () => request('_migration', 'legacy-inventory', {});
  coordinator.legacyMigrationStatus = async () => {
    const inventory = await readLegacyInventory();
    return {
      ready: Number(inventory.summary?.ambiguousItems || 0) === 0,
      absent: Number(inventory.summary?.families || 0) === 0,
      impact: inventory.summary || {},
      reasons: Number(inventory.summary?.ambiguousItems || 0) > 0
        ? ['legacy_source_identity_ambiguous'] : [],
    };
  };
  coordinator.legacyMigrationPreflight = async () => {
    const inventory = await readLegacyInventory();
    const summary = inventory.summary || {};
    if (Number(summary.ambiguousItems || 0) > 0) {
      const error = purgeError('legacy_migration_ambiguous', 'Legacy prompt migration has ambiguous source identities', 503);
      error.remediation = ['legacy_source_identity_ambiguous'];
      throw error;
    }
    for (const family of inventory.families || []) {
      await coordinator.resolvePlan({
        conversationSessionId: family.sessionId,
        sourceMessageId: family.sourceMessageId,
      }, { legacyMigration: true });
    }
    const expiresAt = Date.now() + 5 * 60 * 1000;
    const payload = `${inventory.digest || ''}.${expiresAt}`;
    const signature = crypto.createHmac('sha256', migrationKey()).update(payload).digest('base64url');
    return {
      ready: true,
      absent: Number(summary.families || 0) === 0,
      impact: summary,
      intent: Buffer.from(`${payload}.${signature}`).toString('base64url'),
      expiresAt,
    };
  };
  coordinator.executeLegacyMigration = async ({ intent } = {}) => {
    let decoded;
    try { decoded = Buffer.from(String(intent || ''), 'base64url').toString('utf8'); } catch {
      throw purgeError('legacy_migration_intent_invalid', 'Legacy migration intent is invalid', 400);
    }
    const parts = String(decoded || '').split('.');
    const signature = parts.pop() || '';
    const expiresAt = Number(parts.pop() || 0);
    const digest = parts.join('.');
    const payload = `${digest}.${expiresAt}`;
    const expected = crypto.createHmac('sha256', migrationKey()).update(payload).digest('base64url');
    if (!signature || signature.length !== expected.length
        || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
        || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw purgeError('legacy_migration_intent_invalid', 'Legacy migration intent is invalid or expired', 409);
    }
    const inventory = await readLegacyInventory();
    if (inventory.digest !== digest) {
      throw purgeError('legacy_migration_inventory_changed', 'Legacy migration inventory changed', 409, true);
    }
    if (Number(inventory.summary?.ambiguousItems || 0) > 0) {
      throw purgeError('legacy_migration_ambiguous', 'Legacy migration has ambiguous source identities', 503);
    }
    let completed = 0;
    for (const family of inventory.families || []) {
      const preflight = await coordinator.preflightLegacy({
        conversationSessionId: family.sessionId,
        sourceMessageId: family.sourceMessageId,
      });
      if (preflight.absent) continue;
      await coordinator.execute({
        conversationSessionId: family.sessionId,
        sourceMessageId: family.sourceMessageId,
        intentId: preflight.intentId,
        ifMatch: preflight.generationEtag,
        idempotencyKey: crypto.randomUUID(),
      });
      completed += 1;
    }
    const remaining = await readLegacyInventory();
    return {
      complete: Number(remaining.summary?.families || 0) === 0
        && Number(remaining.summary?.ambiguousItems || 0) === 0,
      completed,
      remaining: remaining.summary || {},
    };
  };
  return coordinator;
}

module.exports = { createPromptPurgeRuntime };
