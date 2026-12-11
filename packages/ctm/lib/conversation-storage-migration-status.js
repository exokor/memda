'use strict';

const fs = require('node:fs');
const path = require('node:path');

const JOURNAL_FILE = 'conversation-storage-v2-migration.json';

async function readConversationMigrationJournal({ controlDir }) {
  const journalPath = path.join(path.resolve(String(controlDir)), JOURNAL_FILE);
  try {
    return JSON.parse(await fs.promises.readFile(journalPath, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return { state: 'pending', phase: 'not_started', active: false };
  }
}

function _number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function buildConversationMigrationStatus(status = {}) {
  const databases = {};
  for (const [kind, source] of Object.entries(status.databases || {})) {
    if (!/^(?:ctm|ctm_core|ctm_telemetry|memda)$/.test(kind)) continue;
    if (!source) continue;
    const beforeBytes = _number(source.beforeBytes);
    const afterBytes = _number(source.afterBytes);
    databases[kind] = {
      beforeBytes,
      afterBytes,
      reclaimedBytes: afterBytes > 0 ? Math.max(0, beforeBytes - afterBytes) : 0,
      accepted: _number(source.accepted),
      rejected: _number(source.rejected),
      ambiguous: _number(source.ambiguous),
      cursor: _number(source.cursor),
      verified: source.verification?.ok === true,
    };
  }
  const cleanBackups = {};
  for (const [kind, source] of Object.entries(status.cleanBackups || {})) {
    if (!/^(?:ctm|ctm_core|ctm_telemetry|memda)$/.test(kind)) continue;
    if (!source) continue;
    cleanBackups[kind] = { bytes: _number(source.bytes), verified: source.verified === true };
  }
  // pendingReconcile reflects a journal-side reconcile request (see
  // bin/conversation-storage-reconcile.js) — reason/attempts/error only, no paths.
  const pending = status.pendingReconcile;
  const pendingReconcile = pending ? {
    reason: pending.reason ? String(pending.reason) : null,
    attempts: _number(pending.attempts),
    lastAttemptAt: pending.lastAttemptAt || null,
    lastError: pending.lastError ? String(pending.lastError) : null,
    mismatch: pending.mismatch && typeof pending.mismatch === 'object' ? {
      missing: _number(pending.mismatch.missing),
      changed: _number(pending.mismatch.changed),
      staleCtmOrigin: _number(pending.mismatch.staleCtmOrigin),
    } : null,
  } : null;
  return {
    state: String(status.state || 'pending'),
    phase: String(status.phase || 'not_started'),
    active: status.active === true,
    skipped: status.skipped ? String(status.skipped) : null,
    startedAt: status.startedAt || null,
    updatedAt: status.updatedAt || null,
    completedAt: status.completedAt || null,
    databases,
    cleanBackups,
    retiredLegacyBackupCount: Array.isArray(status.retiredLegacyBackups) ? status.retiredLegacyBackups.length : 0,
    recoveryArtifactCount: Array.isArray(status.recoveryArtifacts) ? status.recoveryArtifacts.length : 0,
    recoveryEventCount: Array.isArray(status.recoveryArtifacts)
      ? status.recoveryArtifacts.reduce((total, artifact) => total + _number(artifact?.eventCount), 0) : 0,
    cleanupPendingCount: Array.isArray(status.cleanupPending) ? status.cleanupPending.length : 0,
    errorCode: status.error?.code ? String(status.error.code) : null,
    pendingReconcile,
  };
}

module.exports = { buildConversationMigrationStatus, readConversationMigrationJournal };
