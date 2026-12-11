'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_SCHEMA_VERSION = 1;

function _string(value, max = 1000) {
  return String(value || '').trim().slice(0, max);
}

function _truthy(value) {
  return ['1', 'true', 'yes', 'on'].includes(_string(value).toLowerCase());
}

function deadManStatusFile(env = process.env) {
  const explicit = _string(env.CTM_DEADMAN_STATUS_FILE);
  if (explicit) return explicit;
  const dataDir = _string(env.CTM_DATA_DIR || env.MEMDA_DATA_DIR)
    || (env === process.env ? require('./data-dir').getDataDir() : path.join(os.homedir(), '.memda', 'data'));
  return path.join(dataDir, 'ctm-deadman-status.json');
}

function readDeadManLastCheck(options = {}) {
  const filePath = options.filePath || options.file || deadManStatusFile(options.env || process.env);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function buildDeadManStatus(options = {}) {
  const env = options.env || process.env;
  const enabled = _truthy(env.CTM_DEADMAN_ENABLED || env.CTM_DEADMAN_URL || env.CTM_DEADMAN_WEBHOOK_URL);
  const probeUrl = _string(env.CTM_DEADMAN_URL || env.CTM_PUBLIC_ORIGIN);
  const webhookConfigured = !!_string(env.CTM_DEADMAN_WEBHOOK_URL);
  const intervalSeconds = Math.max(30, Number(env.CTM_DEADMAN_INTERVAL_SECONDS || 300) || 300);
  const lastCheck = options.lastCheck && typeof options.lastCheck === 'object'
    ? options.lastCheck
    : readDeadManLastCheck({ env, filePath: options.statusFile || options.status_file });
  const checkedAtMs = lastCheck?.checkedAt ? Date.parse(lastCheck.checkedAt) : 0;
  const ageSeconds = checkedAtMs ? Math.max(0, Math.round((Date.now() - checkedAtMs) / 1000)) : null;
  const stale = enabled && ageSeconds != null && ageSeconds > intervalSeconds * 2 + 60;
  const status = !enabled
    ? 'planned'
    : (!lastCheck ? 'warning' : (lastCheck.ok === false ? 'alerting' : (stale ? 'warning' : 'ready')));
  return {
    ok: !enabled || status === 'ready',
    schemaVersion: DEFAULT_SCHEMA_VERSION,
    enabled,
    configured: enabled && (!!probeUrl || webhookConfigured),
    status,
    probeUrlConfigured: !!probeUrl,
    webhookConfigured,
    intervalSeconds,
    statusFile: deadManStatusFile(env),
    stale,
    ageSeconds,
    lastCheck: lastCheck ? {
      ok: !!lastCheck.ok,
      checkedAt: _string(lastCheck.checkedAt),
      livez: lastCheck.livez || null,
      readyz: lastCheck.readyz || null,
      error: _string(lastCheck.error, 500),
    } : null,
  };
}

module.exports = {
  buildDeadManStatus,
  deadManStatusFile,
  readDeadManLastCheck,
};
