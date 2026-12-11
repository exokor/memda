'use strict';

function _enabled(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value || '').trim().toLowerCase());
}

function _check(id, ready, reason = '') {
  return { id, ready: !!ready, ...(ready || !reason ? {} : { reason }) };
}

function buildPromptPurgeReadiness(options = {}) {
  const env = options.env || process.env;
  const memda = options.memda || {};
  const ctm = options.ctm || { ready: true, unsupportedArtifactCount: 0 };
  const provider = options.provider || {};
  const peers = Array.isArray(options.peers) ? options.peers : [];
  const backup = options.backup || {};
  const media = options.media || {};
  const storage = options.storage || {};
  const reasons = [];
  const add = (condition, reason) => { if (condition && !reasons.includes(reason)) reasons.push(reason); };

  const featureEnabled = _enabled(env.CTM_PROMPT_HARD_PURGE);
  const keyConfigured = !!String(env.CTM_PROMPT_PURGE_MASTER_KEY || '').trim();
  const providerReady = provider.supported === true && provider.stable !== false;
  const provenanceReady = memda.provenanceIncomplete === 0
    && media.supported === true && media.provenanceComplete === true;
  const ctmArtifactsReady = ctm.ready === true && Number(ctm.unsupportedArtifactCount || 0) === 0;
  const legacyReady = memda.legacyReversibleItems === 0;
  const postgresQualified = String(storage.ctm || 'sqlite') !== 'postgres'
    && String(storage.memda || 'sqlite') !== 'postgres';
  const peerReady = peers.every((peer) => peer.online !== false
    && peer.generationAware === true && peer.purgeAck === true && peer.revocableEncryption === true);
  const backupReady = backup.supported === true && backup.allVersionsEnumerable === true
    && backup.immutable !== true && (backup.noCopies === true || backup.resetVerified === true);
  const physicalReady = ['encrypted-volume', 'cryptographic-erase', 'test-isolated']
    .includes(String(env.CTM_PROMPT_PURGE_PHYSICAL_PROFILE || '').trim().toLowerCase())
    && storage.physicalSanitizationReady === true;

  add(!featureEnabled, 'hard_purge_disabled');
  add(!keyConfigured, 'purge_key_unavailable');
  add(!providerReady, provider.reason || 'provider_rewriter_unavailable');
  add(!legacyReady, 'legacy_reversible_data');
  add(!provenanceReady, 'provenance_incomplete');
  add(!ctmArtifactsReady, ctm.reason || 'ctm_artifact_store_unqualified');
  add(!postgresQualified, 'postgres_physical_deletion_unqualified');
  add(!peerReady, peers.some((peer) => peer.online === false && peer.revocableEncryption !== true)
    ? 'offline_replica_not_revocable' : 'peer_purge_unqualified');
  add(!backupReady, 'backup_versions_unverified');
  add(!physicalReady, 'physical_sanitization_unqualified');

  const checks = [
    _check('feature', featureEnabled, 'hard_purge_disabled'),
    _check('job_encryption', keyConfigured, 'purge_key_unavailable'),
    _check('provider_rewriter', providerReady, provider.reason || 'provider_rewriter_unavailable'),
    _check('legacy_state', legacyReady, 'legacy_reversible_data'),
    _check('provenance', provenanceReady, 'provenance_incomplete'),
    _check('ctm_artifacts', ctmArtifactsReady, ctm.reason || 'ctm_artifact_store_unqualified'),
    _check('storage', postgresQualified, 'postgres_physical_deletion_unqualified'),
    _check('peers', peerReady, peers.some((peer) => peer.online === false && peer.revocableEncryption !== true)
      ? 'offline_replica_not_revocable' : 'peer_purge_unqualified'),
    _check('backups', backupReady, 'backup_versions_unverified'),
    _check('physical_sanitization', physicalReady, 'physical_sanitization_unqualified'),
  ];
  return {
    ready: checks.every((check) => check.ready) && memda.ready === true,
    checks,
    reasons,
    legacyReversibleItems: Number(memda.legacyReversibleItems || 0),
    provenanceIncomplete: Number(memda.provenanceIncomplete || 0),
  };
}

module.exports = { buildPromptPurgeReadiness };
