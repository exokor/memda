'use strict';

const fs = require('fs');
const { spawnSync } = require('child_process');

const DEFAULT_SCHEMA_VERSION = 1;
const DEFAULT_STALE_MS = 25 * 60 * 60 * 1000;

function _string(value, max = 1000) {
  return String(value || '').trim().slice(0, max);
}

function _truthy(value) {
  return ['1', 'true', 'yes', 'on'].includes(_string(value).toLowerCase());
}

function _commandExists(command) {
  if (!command) return false;
  try {
    const result = spawnSync('sh', ['-lc', 'command -v "$1" >/dev/null 2>&1', 'sh', command], {
      stdio: 'ignore',
      timeout: 1000,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

function _timeMs(value) {
  const ms = Date.parse(String(value || '').trim());
  return Number.isFinite(ms) ? ms : 0;
}

function buildHostedBackupStatus(options = {}) {
  const env = options.env || process.env;
  const backupDir = _string(options.backupDir || options.backup_dir || env.CTM_BACKUP_DIR);
  const target = _string(options.target || env.CTM_BACKUP_TARGET);
  const backups = Array.isArray(options.backups) ? options.backups : [];
  const latest = backups[0] || null;
  const litestreamConfig = _string(env.CTM_LITESTREAM_CONFIG || env.LITESTREAM_CONFIG);
  const litestreamBinary = _string(env.CTM_LITESTREAM_BIN || 'litestream', 240);
  const litestreamConfigured = !!litestreamConfig || _truthy(env.CTM_LITESTREAM_ENABLED);
  const litestreamBinaryFound = litestreamConfigured ? _commandExists(litestreamBinary) : false;
  const restoreDrillAt = _string(env.CTM_LAST_RESTORE_DRILL_AT || env.CTM_RESTORE_DRILL_LAST_AT, 120);
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const staleMs = Math.max(60 * 60 * 1000, Number(options.staleMs || env.CTM_BACKUP_STALE_MS || DEFAULT_STALE_MS) || DEFAULT_STALE_MS);
  let backupDirWritable = false;
  if (backupDir) {
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      fs.accessSync(backupDir, fs.constants.W_OK);
      backupDirWritable = true;
    } catch {}
  }
  const enabled = _truthy(env.CTM_BACKUP_ENABLED) || backups.length > 0 || litestreamConfigured;
  const externalReplication = litestreamConfigured || (!!target && !/^<.*>$/.test(target));
  const configured = enabled && (backupDirWritable || externalReplication || backups.length > 0);
  const latestCreatedAt = latest ? _string(latest.createdAt || latest.created_at || '', 120) : '';
  const latestCreatedMs = _timeMs(latestCreatedAt);
  const latestAgeMs = latestCreatedMs ? Math.max(0, nowMs - latestCreatedMs) : null;
  const latestStale = !!(latest && latestAgeMs != null && latestAgeMs > staleMs);
  const status = latestStale
    ? 'stale'
    : !enabled
      ? 'disabled'
      : (configured ? (latest || externalReplication ? 'ready' : 'needs_snapshot') : 'needs_config');
  const warnings = [];
  if (enabled && !configured) warnings.push('backup_enabled_without_writable_target');
  if (configured && !latest && !externalReplication) warnings.push('backup_configured_without_snapshot');
  if (latestStale) warnings.push('backup_latest_stale');
  if (litestreamConfigured && !litestreamBinaryFound) warnings.push('litestream_binary_not_found');
  if (configured && !restoreDrillAt) warnings.push('restore_drill_not_recorded');
  return {
    ok: (configured && !latestStale) || !enabled,
    schemaVersion: DEFAULT_SCHEMA_VERSION,
    enabled,
    configured,
    status,
    backupDir,
    backupDirWritable,
    target,
    externalReplication,
    latest: latest ? {
      name: latest.name || '',
      size: Number(latest.size || 0) || 0,
      createdAt: latestCreatedAt,
      ageMs: latestAgeMs,
      stale: latestStale,
      compressed: !!latest.compressed,
      hasImages: !!latest.hasImages,
    } : null,
    litestream: {
      configured: litestreamConfigured,
      config: litestreamConfig ? '<configured>' : '',
      binary: litestreamBinary,
      binaryFound: litestreamBinaryFound,
    },
    restoreDrill: {
      lastAt: restoreDrillAt,
      status: restoreDrillAt ? 'recorded' : 'missing',
      fixit: restoreDrillAt ? '' : 'run bin/ctm-restore-drill after restoring the latest backup into a scratch data dir',
    },
    warnings,
  };
}

module.exports = {
  buildHostedBackupStatus,
};
