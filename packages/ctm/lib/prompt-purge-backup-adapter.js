'use strict';

function backupError(code, message) {
  return Object.assign(new Error(message), { code, status: 503, retryable: true });
}

const REQUIRED_METHODS = [
  'enumerateVersions', 'deleteVersion', 'createBaseline', 'restoreAndVerifyAbsent',
];

function _qualified(backend) {
  return !!backend && REQUIRED_METHODS.every((method) => typeof backend[method] === 'function');
}

function _locked(version) {
  return version?.immutable === true || version?.objectLock === true
    || version?.legalHold === true || version?.retentionLocked === true;
}

function _versionKey(version) {
  const key = String(version?.key || version?.name || '');
  const versionId = String(version?.versionId || version?.version_id || '');
  if (!key || !versionId) throw backupError('backup_versions_unverified', 'Backup version identity is incomplete');
  return `${key}\0${versionId}`;
}

function createPromptPurgeBackupAdapter(options = {}) {
  const backends = Array.isArray(options.backends) ? options.backends.slice() : [];
  const allowNoBackups = options.allowNoBackups === true;
  const completed = new Set();
  const pending = new Map();

  async function inventory() {
    if (!backends.length && !allowNoBackups) {
      return { qualified: false, immutable: false, copies: 0, inventories: [] };
    }
    if (backends.some((backend) => !_qualified(backend))) {
      return { qualified: false, immutable: false, copies: 0, inventories: [] };
    }
    const inventories = [];
    let copies = 0;
    let immutable = false;
    for (const backend of backends) {
      let versions;
      try {
        versions = await backend.enumerateVersions();
      } catch {
        return { qualified: false, immutable: false, copies: 0, inventories: [] };
      }
      if (!Array.isArray(versions)) {
        return { qualified: false, immutable: false, copies: 0, inventories: [] };
      }
      for (const version of versions) _versionKey(version);
      copies += versions.length;
      immutable = immutable || versions.some(_locked);
      inventories.push({ backend, versions });
    }
    return { qualified: true, immutable, copies, inventories };
  }

  async function capabilities() {
    const observed = await inventory();
    return {
      supported: observed.qualified,
      allVersionsEnumerable: observed.qualified,
      immutable: observed.immutable,
      noCopies: observed.qualified && observed.copies === 0,
      resetVerified: observed.qualified && !observed.immutable,
    };
  }

  async function purge({ closure, jobId } = {}) {
    const observed = await inventory();
    if (!observed.qualified) {
      throw backupError('backup_versions_unverified', 'Every backup version must be enumerable');
    }
    if (observed.immutable) {
      throw backupError('backup_retention_locked', 'A backup version is protected by immutable retention');
    }

    // Validate every backend before deleting from any backend. A late discovery of
    // Object Lock or an unversioned target must not leave a partially reset set.
    for (const entry of observed.inventories) {
      for (const version of entry.versions) await entry.backend.deleteVersion(version);
    }

    for (const entry of observed.inventories) {
      const remaining = await entry.backend.enumerateVersions();
      if (!Array.isArray(remaining)) {
        throw backupError('backup_versions_unverified', 'Backup inventory became unavailable during reset');
      }
      const remainingKeys = new Set(remaining.map(_versionKey));
      if (entry.versions.some((version) => remainingKeys.has(_versionKey(version)))) {
        throw backupError('backup_version_delete_failed', 'A pre-purge backup version remains');
      }
    }
    pending.set(String(jobId || ''), { closure, inventories: observed.inventories });
    return { reset: true, backends: observed.inventories.length };
  }

  async function baseline({ closure, jobId } = {}) {
    const key = String(jobId || '');
    const reset = pending.get(key);
    if (!reset) throw backupError('backup_reset_missing', 'Backup reset must complete before baseline creation');
    for (const entry of reset.inventories) {
      const baseline = await entry.backend.createBaseline({ jobId: key });
      if (!baseline) throw backupError('backup_baseline_failed', 'A clean backup baseline was not created');
      const restored = await entry.backend.restoreAndVerifyAbsent({ baseline, closure: closure || reset.closure });
      if (restored?.absent !== true || restored?.quickCheck === false) {
        throw backupError('backup_restore_verification_failed', 'Restored backup contains purge-family data');
      }
    }
    pending.delete(key);
    completed.add(key);
    return { verified: true, backends: reset.inventories.length };
  }

  async function verify({ jobId } = {}) {
    const key = String(jobId || '');
    const absent = completed.has(key);
    completed.delete(key);
    return { absent };
  }

  return { capabilities, purge, baseline, verify };
}

module.exports = { createPromptPurgeBackupAdapter };
