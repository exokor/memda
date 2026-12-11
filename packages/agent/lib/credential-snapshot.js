'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const errorSink = require('./error-sink');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

const BINARY_NAMES = Object.freeze(['claude', 'codex', 'opencode']);
let snapshot = Object.freeze({ slack: null, gemini: null, binaries: {}, refreshed_at: null });
let timer = null;
let refreshing = null;
const metrics = { hits: 0, misses: 0, evictions: 0 };

async function _readJson(filePath) {
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function _binaryAvailability(pathValue = process.env.PATH || '') {
  const directories = String(pathValue).split(path.delimiter).filter(Boolean);
  const entries = await Promise.all(BINARY_NAMES.map(async (name) => {
    for (const directory of directories) {
      try {
        await fs.access(path.join(directory, name), require('node:fs').constants.X_OK);
        return [name, true];
      } catch {}
    }
    return [name, false];
  }));
  return Object.fromEntries(entries);
}

async function refreshCredentialSnapshot(options = {}) {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const home = options.home || homeDir();
    const [slack, gemini, binaries] = await Promise.all([
      _readJson(options.slackPath || path.join(home, '.claude', 'memda-slack-token.json')),
      _readJson(options.geminiPath || path.join(home, '.gemini', 'oauth_creds.json')),
      _binaryAvailability(options.pathValue),
    ]);
    snapshot = Object.freeze({ slack, gemini, binaries: Object.freeze(binaries), refreshed_at: new Date().toISOString() });
    return snapshot;
  })().finally(() => { refreshing = null; });
  return refreshing;
}

async function startCredentialSnapshot(options = {}) {
  await refreshCredentialSnapshot(options);
  if (timer) clearInterval(timer);
  const intervalMs = Math.max(5000, Number(options.intervalMs) || 30000);
  timer = setInterval(
    () => refreshCredentialSnapshot(options).catch(errorSink.tail('credential-snapshot', 'refresh')),
    intervalMs,
  );
  timer.unref?.();
  return snapshot;
}

function stopCredentialSnapshot() {
  if (timer) clearInterval(timer);
  timer = null;
}

function getCredentialSnapshot() { metrics.hits++; return snapshot; }

function isCliAvailable(name) {
  const value = snapshot.binaries?.[String(name || '')];
  if (value == null) metrics.misses++;
  else metrics.hits++;
  return value === true;
}

function updateGeminiCredential(value) {
  snapshot = Object.freeze({ ...snapshot, gemini: value && typeof value === 'object' ? { ...value } : null, refreshed_at: new Date().toISOString() });
}

require('./memory-inventory').registerCache('runtime.credential-config-snapshot', {
  owner: 'lib/credential-snapshot',
  maxBytes: 1024 * 1024,
  pressurePolicy: 'retain',
  getStats: () => ({
    entries: 3 + Object.keys(snapshot.binaries || {}).length,
    currentBytes: require('./memory-inventory').estimateBytes(snapshot),
    ...metrics,
  }),
});

module.exports = {
  getCredentialSnapshot,
  isCliAvailable,
  refreshCredentialSnapshot,
  startCredentialSnapshot,
  stopCredentialSnapshot,
  updateGeminiCredential,
};
