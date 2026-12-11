'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const errorSink = require('./error-sink');

let published = null;
let timer = null;
let refreshing = null;
let lastError = null;
// Instrumentation: the outcome/latency of the most recent refresh (null
// until the first one) and cumulative refresh counters. Both are exposed by
// getApiSnapshot() so a slow first boot snapshot is measured, not inferred.
let lastRefresh = null;
let refreshes = { ok: 0, failed: 0, timed_out: 0 };

function _freeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) _freeze(child);
  return Object.freeze(value);
}

async function _readAdapterSnapshot(configPath) {
  try {
    const parsed = JSON.parse(await fs.readFile(configPath, 'utf8'));
    return Object.entries(parsed.adapters || {}).map(([name, config]) => ({
      name,
      enabled: config?.enabled !== false,
    }));
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

async function refreshApiSnapshot(queryClient, options = {}) {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const startedAt = Date.now();
    const first = lastRefresh === null;
    try {
      // The boot/status snapshot is a bulk read. Running it on the
      // interactive slot 0 would let its timeout retire the very slot that
      // serves the model catalog and picker.
      const brain = await queryClient.getApiStatusSnapshot({
        timeoutMs: options.timeoutMs || 2000,
        heavy: true,
      });
      const adapters = await _readAdapterSnapshot(
        options.configPath || path.resolve(__dirname, '..', 'memda-config.json'),
      );
      const trustedDirectories = require('../tools/permission-checker').listTrustedDirectories();
      const value = {
        brain,
        adapters,
        trusted_directories: trustedDirectories,
        published_at: new Date().toISOString(),
        publish_duration_ms: Date.now() - startedAt,
      };
      published = _freeze(value);
      lastError = null;
      refreshes.ok += 1;
      lastRefresh = {
        ok: true,
        duration_ms: Date.now() - startedAt,
        at: new Date().toISOString(),
        first,
        code: null,
      };
      return published;
    } catch (error) {
      const code = String(error?.code || 'MEMDA_SNAPSHOT_REFRESH_FAILED');
      const at = new Date().toISOString();
      lastError = {
        code,
        message: String(error?.message || error).slice(0, 200),
        at,
      };
      refreshes.failed += 1;
      if (code === 'MEMDA_QUERY_TIMEOUT') refreshes.timed_out += 1;
      lastRefresh = {
        ok: false,
        duration_ms: Date.now() - startedAt,
        at,
        first,
        code,
      };
      throw error;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

// A slow/failed first refresh is advisory, never fatal. The interval is
// armed BEFORE the first refresh so the next tick always retries, and every
// refresh failure (first or later) is routed to the error sink instead of
// rejecting the returned promise.
async function startApiSnapshotPublisher(queryClient, options = {}) {
  if (!queryClient) throw new Error('API snapshot publisher requires queryClient');
  const intervalMs = Math.max(1000, Number(options.intervalMs) || 5000);
  timer = setInterval(() => {
    refreshApiSnapshot(queryClient, options).catch(errorSink.tail('api-snapshot', 'refresh'));
  }, intervalMs);
  timer.unref?.();
  await refreshApiSnapshot(queryClient, options).catch(errorSink.tail('api-snapshot', 'first-refresh'));
  return getApiSnapshot();
}

function stopApiSnapshotPublisher() {
  if (timer) clearInterval(timer);
  timer = null;
}

function getApiSnapshot(options = {}) {
  const publishedMs = Date.parse(published?.published_at || '');
  const ageMs = Number.isFinite(publishedMs) ? Math.max(0, Date.now() - publishedMs) : null;
  const snapshot = {
    value: published,
    age_ms: ageMs,
    degraded: !published || ageMs > 15000 || !!lastError,
    last_error: lastError ? { ...lastError } : null,
    last_refresh: lastRefresh ? { ...lastRefresh } : null,
    refreshes: { ...refreshes },
  };
  if (options.compact !== true) return snapshot;
  return {
    published_at: published?.published_at || null,
    age_ms: snapshot.age_ms,
    degraded: snapshot.degraded,
    last_error: snapshot.last_error,
    last_refresh: snapshot.last_refresh,
    refreshes: snapshot.refreshes,
  };
}

function resetApiSnapshotForTests() {
  stopApiSnapshotPublisher();
  published = null;
  refreshing = null;
  lastError = null;
  lastRefresh = null;
  refreshes = { ok: 0, failed: 0, timed_out: 0 };
}

module.exports = {
  getApiSnapshot,
  refreshApiSnapshot,
  resetApiSnapshotForTests,
  startApiSnapshotPublisher,
  stopApiSnapshotPublisher,
};
