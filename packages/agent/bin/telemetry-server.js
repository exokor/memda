#!/usr/bin/env node
'use strict';

// The telemetry-only collector.
//
// The hosted create-memda app used to run the whole Memda agent -- brain, scheduler, skills,
// workers, embeddings -- for a job of about one POST every 6 s, and at 1 GB the machine ran out of
// memory. This server answers ONLY what the collector serves, from the same modules the agent uses:
//   - the telemetry route table (http/telemetry-api.js, mounted unchanged), /api/memda aliases folded;
//   - POST /api/memda/feedback/submit (http/feedback-api.js, the telemetry-DB path only);
//   - the plugin routes (/api/plugins/*: the site-blog view counter the site posts to);
//   - GET /api/memda/health -> {"status":"ok"} (the Docker HEALTHCHECK).
// The outer gate is http/auth.js, exactly as in the full server: an invalid Origin is refused first,
// then CORS / OPTIONS, then isAuthorizedRequest (public routes open, everything else local or bearer).
// The database is lib/telemetry-db.js -- the single copy the agent imports too.
//
// Ingest answers 507 {error:'storage_full'} while the data volume has under 5% free (a write
// into a full volume can corrupt the WAL); nothing here ever runs VACUUM (it needs up to twice the
// database's size free). The daily retention cleanup runs in a worker thread so a large delete never
// blocks ingest, dry-run unless MEMDA_TELEMETRY_CLEANUP_ENABLED=1, and logs the free space.
//
// Selected by bin/container-entry.sh when MEMDA_CLOUD_ROLE=telemetry (packages/agent/fly.toml [env]).

const fs = require('node:fs');
const http = require('node:http');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { intFlag, strFlag } = require('../lib/env-flags');

const CLEANUP_WORKER_ROLE = 'telemetry-cleanup';
const MIN_FREE_RATIO = 0.05;
const STORAGE_CHECK_TTL_MS = 5000;
const CLEANUP_FIRST_DELAY_MS = 295000; // the agent's schedule: first run about 5 min after boot
const CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

const telemetryDb = require('../lib/telemetry-db');

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

// Free-space ratio of the volume holding `dir`, or null when it cannot be read.
function freeRatio(statfs, dir) {
  const stats = statfs(dir);
  const blocks = Number(stats && stats.blocks);
  const available = Number(stats && stats.bavail);
  if (!Number.isFinite(blocks) || blocks <= 0 || !Number.isFinite(available)) return null;
  return available / blocks;
}

function formatFree(ratio) {
  return ratio === null ? 'unknown' : `${(ratio * 100).toFixed(1)}%`;
}

function createStorageGuard({ statfs = fs.statfsSync, dataDir, ttlMs = STORAGE_CHECK_TTL_MS, now = Date.now, log = console } = {}) {
  let checkedAt = -Infinity;
  let full = false;
  let warned = false;
  return {
    isFull() {
      const at = now();
      if (at - checkedAt < ttlMs) return full;
      checkedAt = at;
      let ratio = null;
      try {
        ratio = freeRatio(statfs, dataDir);
      } catch (error) {
        // REPORT: an unreadable volume is not "full" -- refusing every ingest on a probe failure
        // would turn a stat glitch into an outage -- but it must be visible.
        if (!warned) log.warn(`[telemetry-server] free-space probe failed: ${error.message}`);
        warned = true;
      }
      full = ratio !== null && ratio < MIN_FREE_RATIO;
      return full;
    },
  };
}

function createRequestHandler({ storageGuard } = {}) {
  const auth = require('../http/auth');
  const { canonicalizeIngestUrl, handleTelemetryApi } = require('../http/telemetry-api');
  const { handleFeedbackApi } = require('../http/feedback-api');
  const { handlePluginRoutes } = require('../http/plugin-routes');

  return async function handleRequest(req, res) {
    // The full server's order (server/parts/02-auto-configure.js): Origin, CORS, OPTIONS, auth.
    if (auth.rejectInvalidOriginRequest(req, res)) return;
    const url = canonicalizeIngestUrl(new URL(req.url, 'http://localhost'));
    res.setHeader('Access-Control-Allow-Origin', auth.getAllowedOrigin(req));
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (!auth.isAuthorizedRequest(req, url.pathname, strFlag('MEMDA_API_TOKEN', ''))) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    const p = url.pathname;
    const m = req.method;
    if (p === '/api/memda/health' && m === 'GET') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }
    if (p.startsWith('/api/plugins/')) {
      await handlePluginRoutes(req, res, url, { dataDir: telemetryDb.DATA_DIR, getTelemetryDb: telemetryDb.getTelemetryDb });
      return;
    }
    if (p === '/api/memda/feedback/submit') {
      // The telemetry-DB path only: there is no brain here, and this route never touches one.
      const handled = await handleFeedbackApi(req, res, url, { ...telemetryDb.feedbackSubmitDeps(), brain: null, writeBrain: null });
      if (handled !== false) return;
    }
    if (p === '/api/memda/telemetry/ingest' && m === 'POST' && storageGuard && storageGuard.isFull()) {
      // Refuse loudly before the write rather than corrupt the database on a full volume.
      req.resume();
      sendJson(res, 507, { error: 'storage_full' });
      return;
    }
    if (p.startsWith('/api/memda/telemetry/')) {
      const handled = await handleTelemetryApi(req, res, url, telemetryDb.telemetryApiDeps());
      if (handled !== false) return;
    }
    sendJson(res, 404, { error: 'Not found' });
  };
}

// One cleanup run in a worker thread; resolves with the run's result (or rejects with its error).
function runCleanupInWorker({ dryRun, source = 'telemetry-server' } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { role: CLEANUP_WORKER_ROLE, dryRun, source } });
    let settled = false;
    worker.once('message', (message) => {
      settled = true;
      if (message && message.ok) resolve(message.result);
      else reject(new Error((message && message.error) || 'telemetry cleanup failed'));
    });
    worker.once('error', (error) => { settled = true; reject(error); });
    worker.once('exit', (code) => {
      if (!settled) reject(new Error(`telemetry cleanup worker exited with code ${code}`));
    });
  });
}

// The daily retention timer: first run after `firstDelayMs`, then every `intervalMs`, never keeping
// the process alive on its own. Dry-run unless MEMDA_TELEMETRY_CLEANUP_ENABLED=1.
function startCleanupTimer({
  firstDelayMs = CLEANUP_FIRST_DELAY_MS,
  intervalMs = CLEANUP_INTERVAL_MS,
  runCleanup = runCleanupInWorker,
  statfs = fs.statfsSync,
  dataDir = telemetryDb.DATA_DIR,
  log = console,
} = {}) {
  let timer = null;
  let stopped = false;
  const tick = async () => {
    const live = telemetryDb.isTelemetryCleanupLive();
    let ratio = null;
    try { ratio = freeRatio(statfs, dataDir); } catch (error) { log.warn(`[telemetry-server] free-space probe failed: ${error.message}`); }
    try {
      const result = await runCleanup({ dryRun: !live, source: 'telemetry-server' });
      const changed = (result && result.changed) || {};
      log.log(`[telemetry-server] cleanup ${live ? 'live' : 'dry-run'}: raw_events_deleted=${changed.raw_events_deleted || 0} `
        + `feedback_redacted=${changed.feedback_reports_redacted || 0} free=${formatFree(ratio)}`);
    } catch (error) {
      log.error(`[telemetry-server] cleanup failed: ${error.message} free=${formatFree(ratio)}`);
    }
    if (!stopped) schedule(intervalMs);
  };
  function schedule(delay) {
    timer = setTimeout(tick, delay);
    timer.unref();
  }
  schedule(firstDelayMs);
  return { stop() { stopped = true; clearTimeout(timer); } };
}

function startTelemetryServer({
  port = intFlag('MEMDA_PORT', 3457),
  host = strFlag('MEMDA_HOST', '') || '127.0.0.1',
  statfs = fs.statfsSync,
  cleanup = {},
  log = console,
} = {}) {
  // The DB opener and the site-blog plugin both key on MEMDA_TELEMETRY_SERVER=1 (packages/agent/fly.toml sets
  // it beside MEMDA_CLOUD_ROLE); a collector booted without it would serve nothing, so refuse loudly.
  if (strFlag('MEMDA_TELEMETRY_SERVER', '') !== '1') throw new Error('MEMDA_TELEMETRY_SERVER=1 is required (packages/agent/fly.toml [env] sets it)');
  // Open (and migrate) the database before listening: a collector that cannot open its store must
  // fail its boot, not answer 500 to every install.
  if (!telemetryDb.getTelemetryDb()) throw new Error(`telemetry DB unavailable at ${telemetryDb.TELEMETRY_DB_PATH}`);
  require('@memda/shared/plugin-host').loadPlugins({ host: 'memda' });
  const storageGuard = createStorageGuard({ statfs, dataDir: telemetryDb.DATA_DIR, log });
  const handleRequest = createRequestHandler({ storageGuard });
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      log.error(`[telemetry-server] ${req.method} ${String(req.url || '').split('?')[0]} failed: ${error.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal error' });
      else res.destroy(error);
    });
  });
  const cleanupTimer = cleanup === false ? null : startCleanupTimer({ statfs, log, ...cleanup });
  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server.address());
    });
  });
  async function close() {
    if (cleanupTimer) cleanupTimer.stop();
    await new Promise((resolve) => server.close(() => resolve()));
    telemetryDb.closeTelemetryDb();
  }
  return { server, ready, close, storageGuard };
}

function runCleanupWorker() {
  try {
    const live = !workerData.dryRun;
    const result = telemetryDb.runTelemetryCleanup({ dryRun: !live, confirm: live ? 'delete' : '', source: workerData.source });
    parentPort.postMessage({ ok: true, result: JSON.parse(JSON.stringify(result || {})) });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: error.message });
  } finally {
    telemetryDb.closeTelemetryDb();
  }
}

function main() {
  let instance;
  try {
    instance = startTelemetryServer();
  } catch (error) {
    console.error(`[telemetry-server] boot failed: ${error.message}`);
    process.exit(1);
  }
  instance.ready.then((address) => {
    console.log(`[telemetry-server] listening on ${address.address}:${address.port} data=${telemetryDb.DATA_DIR}`);
  }, (error) => {
    console.error(`[telemetry-server] listen failed: ${error.message}`);
    process.exit(1);
  });
  const shutdown = (signal) => {
    console.log(`[telemetry-server] ${signal}: closing`);
    instance.close().then(() => process.exit(0), (error) => {
      console.error(`[telemetry-server] close failed: ${error.message}`);
      process.exit(1);
    });
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

if (!isMainThread && workerData && workerData.role === CLEANUP_WORKER_ROLE) runCleanupWorker();
else if (require.main === module) main();

module.exports = {
  MIN_FREE_RATIO,
  createRequestHandler,
  createStorageGuard,
  runCleanupInWorker,
  startCleanupTimer,
  startTelemetryServer,
};
