'use strict';

require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const desktopSessions = require('../lib/claude-desktop-sessions');

const DEFAULT_RECONCILE_MS = 60 * 1000;
const DEFAULT_WATCH_DEBOUNCE_MS = 500;
const DEFAULT_WATCH_REPAIR_MS = 30 * 1000;
const DEFAULT_SCAN_SLICE_FILES = 32;
const DEFAULT_SCAN_SLICE_MS = 25;
const DEFAULT_SCAN_WALL_MS = 5 * 60 * 1000;
const IDLE_EXIT_CHECK_MS = 60 * 1000;
// Designated exit code a DELIBERATE idle-exit uses. The client
// (lib/claude-desktop-index-client.js) also gets an explicit {type:'idle-exit'}
// IPC message before this process exits -- the code is a belt-and-suspenders
// signal for the case where the message is lost (e.g. channel already torn
// down), never the sole channel.
const IDLE_EXIT_CODE = 87;

function compactSession(session) {
  if (!session || !session.uuid) return null;
  const route = { ...session };
  delete route.messages;
  return route;
}

function cloneMessages(session, includeMetadataNote = false) {
  if (!session) return null;
  const messages = Array.isArray(session.messages) ? session.messages.map((message) => ({ ...message })) : [];
  if (messages.length > 0 || !includeMetadataNote) return messages;
  return [{
    role: 'system',
    text: 'Claude Desktop has cached this conversation in the recent list, but the full message transcript is not present in the local Desktop HTTP cache yet. Open the conversation in Claude Desktop once, then rescan to populate the transcript.',
    timestamp: session.updatedAt || session.modifiedAt || session.createdAt || new Date().toISOString(),
  }];
}

function renderMessagesResponse(session, options = {}) {
  const messages = cloneMessages(session, options.includeMetadataNote === true) || [];
  const { applyExclusions, applyConversationCompactionToPage } = require('../lib/session-messages-projection');
  const visible = applyExclusions(messages, {
    exclusionRows: options.exclusionRows || [],
    filterCodexSynthetic: options.filterCodexSynthetic === true,
  }) || [];
  if (options.paginated !== true) return Buffer.from(JSON.stringify(visible));
  const { paginateMessages, paginateMessageTurns } = require('../lib/message-pagination');
  const { isTurnStart } = require('../lib/session-messages-page');
  const page = options.mode === 'turns'
    ? paginateMessageTurns(visible, Number(options.offset) || 0, Number(options.limit) || 200, { isTurnStart })
    : paginateMessages(visible, Number(options.offset) || 0, Number(options.limit) || 200);
  const response = applyConversationCompactionToPage(page, {
    compactConversation: options.compactConversation === true,
  });
  return Buffer.from(JSON.stringify({
    ...response,
    ...(options.extra && typeof options.extra === 'object' ? options.extra : {}),
  }));
}

function renderExportResponse(session, options = {}) {
  const exporter = require('../lib/message-export');
  const format = exporter.resolveFormat(options.format);
  if (!format) {
    const error = new Error('invalid export format');
    error.code = 'CTM_EXPORT_FORMAT_INVALID';
    throw error;
  }
  const messages = cloneMessages(session, true) || [];
  const { applyExclusions } = require('../lib/session-messages-projection');
  const visible = applyExclusions(messages, {
    exclusionRows: options.exclusionRows || [],
    filterCodexSynthetic: options.filterCodexSynthetic === true,
  }) || [];
  const meta = options.meta && typeof options.meta === 'object' ? options.meta : {};
  let body;
  if (format.ext === 'md') body = exporter.toMarkdown(visible, meta);
  else if (format.ext === 'json') body = exporter.toJson(visible, meta);
  else body = exporter.toHtml(visible, meta);
  return Buffer.from(body, 'utf8');
}

function defaultSnapshotPath(env = process.env) {
  const dataDir = env.CTM_DATA_DIR || (env === process.env ? require('../lib/data-dir').getDataDir() : path.join(os.homedir(), '.memda', 'data'));
  return env.CTM_PROVIDER_INDEX_SNAPSHOT || path.join(dataDir, 'claude-desktop-index.json');
}

async function persistSnapshotAtomic(snapshotPath, snapshot) {
  if (!snapshotPath) return;
  await fs.promises.mkdir(path.dirname(snapshotPath), { recursive: true });
  const tmp = `${snapshotPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.promises.writeFile(tmp, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
  await fs.promises.rename(tmp, snapshotPath);
}

function routeChanged(previous, next) {
  if (!previous) return true;
  return JSON.stringify(previous) !== JSON.stringify(next);
}

class ClaudeDesktopIndexRuntime {
  constructor(options = {}) {
    this.scanSessions = options.scanSessions || ((scanOptions) => desktopSessions.scanSessionsSliced(scanOptions));
    this.send = options.send || ((message) => { if (process.send) process.send(message); });
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.logger = options.logger || console;
    this.schedule = options.schedule !== false;
    this.watchEnabled = options.watch !== false;
    this.reconcileMs = Math.max(1000, Number(options.reconcileMs || process.env.CTM_PROVIDER_INDEX_RECONCILE_MS) || DEFAULT_RECONCILE_MS);
    this.watchDebounceMs = Math.max(10, Number(options.watchDebounceMs) || DEFAULT_WATCH_DEBOUNCE_MS);
    this.snapshotPath = options.snapshotPath === undefined ? defaultSnapshotPath() : options.snapshotPath;
    this.persistSnapshot = options.persistSnapshot || ((snapshot) => persistSnapshotAtomic(this.snapshotPath, snapshot));
    this.loadLastGood = options.loadLastGood || (options.persistSnapshot ? async () => null : async () => {
      if (!this.snapshotPath) return null;
      return JSON.parse(await fs.promises.readFile(this.snapshotPath, 'utf8'));
    });
    this.appSupportDirs = options.appSupportDirs || desktopSessions.getAppSupportDirs();
    this.maxFilesPerSlice = Math.max(1, Number(options.maxFilesPerSlice || process.env.CTM_PROVIDER_INDEX_SLICE_FILES) || DEFAULT_SCAN_SLICE_FILES);
    this.maxSliceMs = Math.max(1, Number(options.maxSliceMs || process.env.CTM_PROVIDER_INDEX_SLICE_MS) || DEFAULT_SCAN_SLICE_MS);
    this.maxScanWallMs = Math.max(1000, Number(options.maxScanWallMs || process.env.CTM_PROVIDER_INDEX_SCAN_WALL_MS) || DEFAULT_SCAN_WALL_MS);
    this.maxMessageBytes = Math.max(
      1024,
      Number(options.maxMessageBytes || process.env.CTM_PROVIDER_INDEX_MAX_MESSAGE_BYTES) || 8 * 1024 * 1024,
    );
    this.maxExportBytes = Math.max(
      this.maxMessageBytes,
      Number(options.maxExportBytes || process.env.CTM_PROVIDER_INDEX_MAX_EXPORT_BYTES) || 64 * 1024 * 1024,
    );
    this.watchRepairMs = Math.max(1000, Number(options.watchRepairMs) || DEFAULT_WATCH_REPAIR_MS);
    this.watchFactory = options.watchFactory || ((target, watchOptions, listener) => fs.watch(target, watchOptions, listener));
    this.isDirectory = options.isDirectory || ((target) => {
      try { return fs.statSync(target).isDirectory(); } catch { return false; }
    });
    // Idle-exit. Default ON; '0' disables. When the process serves no
    // getMessages/getResponseBuffer/getExportBuffer request for this long it
    // exits cleanly -- the client re-forks lazily on the next request instead of
    // auto-restarting a process nothing is asking for.
    this.idleExitEnabled = options.idleExitEnabled !== undefined
      ? options.idleExitEnabled !== false
      : process.env.CTM_DESKTOP_INDEX_IDLE_EXIT_MS !== '0';
    this.idleExitMs = Math.max(10_000, Number(options.idleExitMs || process.env.CTM_DESKTOP_INDEX_IDLE_EXIT_MS) || 15 * 60_000);
    // Test-only override of the 60s wall-clock check cadence -- production
    // always gets IDLE_EXIT_CHECK_MS; a real idle-exit test would otherwise
    // need to wait a full minute of real time for the timer to tick.
    this.idleExitCheckMs = Math.max(10, Number(options.idleExitCheckMs) || IDLE_EXIT_CHECK_MS);
    this.idleExitCode = Number.isInteger(options.idleExitCode) ? options.idleExitCode : IDLE_EXIT_CODE;
    this.exit = typeof options.exit === 'function' ? options.exit : ((code) => process.exit(code));
    this.sendAsync = options.sendAsync || ((message) => new Promise((resolve) => {
      try {
        if (typeof process.send === 'function') process.send(message, () => resolve());
        else resolve();
      } catch { resolve(); }
    }));
    this._lastRequestAt = this.now();
    this._idleExitTimer = null;
    this._sessions = new Map();
    this._routes = new Map();
    this._generation = 0;
    this._started = false;
    this._startPromise = null;
    this._startupDirty = false;
    this._startupDirtyReason = '';
    this._stopped = false;
    this._drainPromise = null;
    this._pendingScan = false;
    this._pendingReason = '';
    this._interval = null;
    this._watchRepairInterval = null;
    this._watchTimer = null;
    this._watchers = new Map();
    this._scanAbortController = null;
    this._scanStartedAt = 0;
    this._cancelRequestedReason = '';
    this._metrics = {
      scans: 0,
      files: 0,
      stats: 0,
      bytesRead: 0,
      lastScanMs: 0,
      lastScanAt: 0,
      requestedIdHits: 0,
      requestedIdMisses: 0,
      watcherEvents: 0,
      watcherErrors: 0,
      requestTriggeredScans: 0,
    };
  }

  start() {
    if (this._startPromise) return this._startPromise;
    if (this._started) return Promise.resolve();
    this._started = true;
    this._startPromise = this._startInternal().finally(() => { this._startPromise = null; });
    return this._startPromise;
  }

  async _startInternal() {
    if (this.watchEnabled) this._startWatchers();
    if (this.schedule) {
      this._interval = setInterval(() => this.rescan('periodic').catch((error) => this._reportError(error)), this.reconcileMs);
      this._interval.unref?.();
    }
    if (this.idleExitEnabled) {
      this._lastRequestAt = this.now();
      this._idleExitTimer = setInterval(() => {
        if (this._stopped) return;
        if (this.now() - this._lastRequestAt < this.idleExitMs) return;
        this._idleExit().catch((error) => this._reportError(error));
      }, this.idleExitCheckMs);
      this._idleExitTimer.unref?.();
    }
    const restored = await this._restoreLastGood();
    if (restored) {
      this._sendReady(true);
      this._requestScan('startup-converge', false).catch((error) => this._reportError(error));
      return;
    }
    await this._requestScan('startup', true);
    if (this._startupDirty && !this._stopped) {
      const reason = this._startupDirtyReason || 'startup-dirty';
      this._startupDirty = false;
      this._startupDirtyReason = '';
      await this._requestScan(reason, false);
    }
  }

  async _restoreLastGood() {
    let snapshot;
    try { snapshot = await this.loadLastGood(); } catch (error) {
      if (error?.code !== 'ENOENT') this._reportError(error);
      return false;
    }
    const generation = Math.max(0, Math.trunc(Number(snapshot?.generation) || 0));
    if (!generation || !Array.isArray(snapshot?.sessions)) return false;
    const routes = new Map();
    for (const item of snapshot.sessions) {
      const route = compactSession(item);
      if (!route) continue;
      routes.set(route.uuid, route);
    }
    this._routes = routes;
    // Persisted snapshots intentionally contain routing metadata only. Keep
    // bodies absent until a successful convergence scan hydrates them; serving
    // [] here would silently turn a stale route into an empty conversation.
    this._sessions = new Map();
    this._generation = generation;
    Object.assign(this._metrics, snapshot.metrics || {});
    this._restoredPublishedAt = Math.max(0, Number(snapshot.publishedAt) || this.now());
    return true;
  }

  _sendReady(stale = false) {
    this.send({
      type: 'ready',
      generation: this._generation,
      publishedAt: this._restoredPublishedAt || this.now(),
      sessions: [...this._routes.values()],
      metrics: { ...this._metrics, memory: process.memoryUsage() },
      stale,
    });
  }

  waitForIdle() {
    return this._drainPromise || Promise.resolve();
  }

  rescan(reason = 'explicit') {
    if (this._startPromise && !this._drainPromise) {
      this._startupDirty = true;
      this._startupDirtyReason = reason || this._startupDirtyReason;
      return this._startPromise;
    }
    return this._requestScan(reason, false);
  }

  _requestScan(reason, initial) {
    if (this._stopped) return Promise.resolve();
    if (this._drainPromise) {
      this._pendingScan = true;
      this._pendingReason = reason || this._pendingReason;
      return this._drainPromise;
    }
    let first = initial;
    let currentReason = reason;
    this._drainPromise = (async () => {
      do {
        this._pendingScan = false;
        this._pendingReason = '';
        await this._scanOnce(currentReason, first);
        first = false;
        currentReason = this._pendingReason || 'coalesced';
      } while (this._pendingScan && !this._stopped);
    })().finally(() => { this._drainPromise = null; });
    return this._drainPromise;
  }

  async _scanOnce(reason, initial) {
    const startedAt = this.now();
    const scanMetrics = { files: 0, stats: 0, bytesRead: 0 };
    const controller = new AbortController();
    this._scanAbortController = controller;
    this._scanStartedAt = startedAt;
    if (this._cancelRequestedReason) {
      const reason = this._cancelRequestedReason;
      this._cancelRequestedReason = '';
      controller.abort(new Error(reason));
    }
    const wallTimer = setTimeout(() => controller.abort(new Error(`provider scan exceeded ${this.maxScanWallMs}ms`)), this.maxScanWallMs);
    wallTimer.unref?.();
    let scanned;
    try {
      if (controller.signal.aborted) throw controller.signal.reason;
      scanned = await this.scanSessions({
        force: true,
        allowScan: true,
        appSupportDirs: this.appSupportDirs,
        metrics: scanMetrics,
        signal: controller.signal,
        maxFilesPerSlice: this.maxFilesPerSlice,
        maxSliceMs: this.maxSliceMs,
      });
      if (controller.signal.aborted) throw controller.signal.reason || new Error('provider scan cancelled');
    } finally {
      clearTimeout(wallTimer);
      if (this._scanAbortController === controller) this._scanAbortController = null;
      this._scanStartedAt = 0;
    }
    if (this._stopped) return;
    const nextSessions = new Map();
    const nextRoutes = new Map();
    for (const session of Array.isArray(scanned) ? scanned : []) {
      if (!session?.uuid) continue;
      nextSessions.set(session.uuid, session);
      const route = compactSession(session);
      if (route) nextRoutes.set(route.uuid, route);
    }

    const upserts = [];
    const removals = [];
    for (const [id, route] of nextRoutes) {
      if (routeChanged(this._routes.get(id), route)) upserts.push(route);
    }
    for (const id of this._routes.keys()) {
      if (!nextRoutes.has(id)) removals.push(id);
    }

    this._sessions = nextSessions;
    this._routes = nextRoutes;
    this._generation++;
    this._metrics.scans++;
    this._metrics.files += Number(scanMetrics.files) || 0;
    this._metrics.stats += Number(scanMetrics.stats) || 0;
    this._metrics.bytesRead += Number(scanMetrics.bytesRead) || 0;
    this._metrics.lastScanMs = Math.max(0, this.now() - startedAt);
    this._metrics.lastScanAt = this.now();
    const publishedAt = this.now();
    const metrics = { ...this._metrics, memory: process.memoryUsage() };
    const snapshot = {
      generation: this._generation,
      publishedAt,
      sessions: [...nextRoutes.values()],
      metrics,
    };
    await this.persistSnapshot(snapshot);
    if (initial) this.send({ type: 'ready', ...snapshot, stale: false });
    else {
      this.send({
        type: 'delta',
        generation: this._generation,
        publishedAt,
        upserts,
        removals,
        reason,
        metrics,
      });
    }
  }

  async handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    // Only real client requests reset the idle-exit clock -- internal
    // maintenance traffic (rescan/cancel/status) must not keep the process alive
    // forever just because the periodic reconciler or a file watcher is ticking.
    if (message.type === 'getMessages' || message.type === 'getResponseBuffer' || message.type === 'getExportBuffer') {
      this._lastRequestAt = this.now();
    }
    if (message.type === 'getMessages') {
      const sessionId = String(message.sessionId || '');
      if (this._routes.has(sessionId) && !this._sessions.has(sessionId)) {
        this._sendBodyPending(message.requestId);
        return;
      }
      const session = this._sessions.get(sessionId);
      if (session) this._metrics.requestedIdHits++;
      else this._metrics.requestedIdMisses++;
      const messages = cloneMessages(session, message.options?.includeMetadataNote === true);
      const bytes = Buffer.byteLength(JSON.stringify(messages || []));
      if (bytes > this.maxMessageBytes) {
        this.send({
          type: 'error',
          requestId: message.requestId,
          code: 'PROVIDER_RESULT_TOO_LARGE',
          error: `provider message result exceeds ${this.maxMessageBytes} bytes`,
        });
        return;
      }
      this.send({ type: 'messages', requestId: message.requestId, sessionId, messages, bytes });
      return;
    }
    if (message.type === 'getResponseBuffer') {
      const sessionId = String(message.sessionId || '');
      if (this._routes.has(sessionId) && !this._sessions.has(sessionId)) {
        this._sendBodyPending(message.requestId);
        return;
      }
      const session = this._sessions.get(sessionId);
      if (session) this._metrics.requestedIdHits++;
      else this._metrics.requestedIdMisses++;
      const buffer = renderMessagesResponse(session, message.options || {});
      if (buffer.length > this.maxMessageBytes) {
        this.send({
          type: 'error',
          requestId: message.requestId,
          code: 'PROVIDER_RESULT_TOO_LARGE',
          error: `provider response exceeds ${this.maxMessageBytes} bytes`,
        });
        return;
      }
      this.send({
        type: 'responseBuffer',
        requestId: message.requestId,
        sessionId,
        buffer,
        bytes: buffer.length,
      });
      return;
    }
    if (message.type === 'getExportBuffer') {
      const sessionId = String(message.sessionId || '');
      if (this._routes.has(sessionId) && !this._sessions.has(sessionId)) {
        this._sendBodyPending(message.requestId);
        return;
      }
      const session = this._sessions.get(sessionId);
      if (session) this._metrics.requestedIdHits++;
      else this._metrics.requestedIdMisses++;
      const buffer = renderExportResponse(session, message.options || {});
      if (buffer.length > this.maxExportBytes) {
        this.send({
          type: 'error',
          requestId: message.requestId,
          code: 'PROVIDER_RESULT_TOO_LARGE',
          error: `provider export exceeds ${this.maxExportBytes} bytes`,
        });
        return;
      }
      this.send({
        type: 'responseBuffer',
        requestId: message.requestId,
        sessionId,
        buffer,
        bytes: buffer.length,
      });
      return;
    }
    if (message.type === 'rescan') {
      await this.rescan(String(message.reason || 'explicit'));
      return;
    }
    if (message.type === 'cancel') {
      const reason = `provider scan cancelled: ${String(message.reason || 'explicit')}`;
      if (this._scanAbortController) this._scanAbortController.abort(new Error(reason));
      else this._cancelRequestedReason = reason;
      return;
    }
    if (message.type === 'status') {
      this.send({
        type: 'status',
        requestId: message.requestId,
        generation: this._generation,
        sessions: this._routes.size,
        scanActive: !!this._scanAbortController,
        scanAgeMs: this._scanStartedAt ? Math.max(0, this.now() - this._scanStartedAt) : 0,
        metrics: { ...this._metrics, memory: process.memoryUsage() },
        memory: process.memoryUsage(),
      });
      return;
    }
    if (message.type === 'shutdown') await this.stop();
  }

  _sendBodyPending(requestId) {
    this.send({
      type: 'error',
      requestId,
      code: 'PROVIDER_BODY_PENDING',
      error: 'provider transcript body is pending index convergence',
    });
  }

  _startWatchers() {
    this._refreshWatchers();
    this._watchRepairInterval = setInterval(() => this._refreshWatchers(), this.watchRepairMs);
    this._watchRepairInterval.unref?.();
  }

  _watchTargets() {
    const targets = new Map();
    for (const appDir of this.appSupportDirs) {
      const parent = path.dirname(appDir);
      if (this.isDirectory(parent)) targets.set(parent, false);
      if (this.isDirectory(appDir)) targets.set(appDir, process.platform === 'darwin');
    }
    return targets;
  }

  _refreshWatchers() {
    if (this._stopped) return;
    const targets = this._watchTargets();
    for (const [target, watcher] of this._watchers) {
      if (targets.has(target)) continue;
      try { watcher.close(); } catch {}
      this._watchers.delete(target);
    }
    for (const [target, recursive] of targets) {
      if (this._watchers.has(target)) continue;
      try {
        const watcher = this.watchFactory(target, { recursive }, () => this._onWatchEvent());
        watcher.on?.('error', (error) => {
          this._metrics.watcherErrors++;
          try { watcher.close(); } catch {}
          this._watchers.delete(target);
          this._reportError(error);
        });
        watcher.unref?.();
        this._watchers.set(target, watcher);
      } catch (error) {
        this._metrics.watcherErrors++;
        this._reportError(error);
      }
    }
  }

  _onWatchEvent() {
    this._metrics.watcherEvents++;
    this._refreshWatchers();
    if (this._watchTimer) clearTimeout(this._watchTimer);
    this._watchTimer = setTimeout(() => {
      this._watchTimer = null;
      this._refreshWatchers();
      this.rescan('watch').catch((error) => this._reportError(error));
    }, this.watchDebounceMs);
    this._watchTimer.unref?.();
  }

  _reportError(error, requestId = '') {
    this.logger.warn?.('[provider-index] reconcile error:', error?.message || error);
    this.send({
      type: 'error',
      ...(requestId ? { requestId: String(requestId) } : {}),
      code: error?.code || 'PROVIDER_INDEX_ERROR',
      error: error?.message || String(error || 'provider index error'),
    });
  }

  // Deliberate idle-exit, distinct from a crash or the disconnect/
  // SIGTERM shutdown paths in runChild() below. Sends {type:'idle-exit'} over
  // IPC (awaited via sendAsync's callback so the message flushes before the
  // channel can tear down) so the client can skip its autoRestart backoff and
  // instead re-fork lazily on the next request; IDLE_EXIT_CODE is a fallback
  // signal for the (rare) case that message is lost.
  async _idleExit(reason = 'idle') {
    if (this._stopped) return;
    this.logger.warn?.(`[provider-index] idle-exit after ${this.idleExitMs}ms with no requests`);
    await this.sendAsync({ type: 'idle-exit', reason });
    await this.stop();
    this.exit(this.idleExitCode);
  }

  async stop() {
    this._stopped = true;
    this._scanAbortController?.abort(new Error('provider index stopping'));
    if (this._interval) clearInterval(this._interval);
    if (this._watchRepairInterval) clearInterval(this._watchRepairInterval);
    if (this._watchTimer) clearTimeout(this._watchTimer);
    if (this._idleExitTimer) clearInterval(this._idleExitTimer);
    this._interval = null;
    this._watchRepairInterval = null;
    this._watchTimer = null;
    this._idleExitTimer = null;
    for (const watcher of this._watchers.values()) {
      try { watcher.close(); } catch {}
    }
    this._watchers.clear();
  }
}

function createClaudeDesktopIndexRuntime(options = {}) {
  return new ClaudeDesktopIndexRuntime(options);
}

function dispatchRuntimeMessage(runtime, message) {
  return runtime.handleMessage(message).catch((error) => {
    runtime._reportError(error, message?.requestId);
  });
}

async function runChild() {
  const runtime = createClaudeDesktopIndexRuntime();
  process.on('message', (message) => {
    dispatchRuntimeMessage(runtime, message);
  });
  process.once('disconnect', () => runtime.stop().finally(() => process.exit(0)));
  process.once('SIGTERM', () => runtime.stop().finally(() => process.exit(0)));
  try {
    await runtime.start();
  } catch (error) {
    runtime._reportError(error);
    process.exit(1);
  }
}

if (require.main === module) runChild();

module.exports = {
  ClaudeDesktopIndexRuntime,
  createClaudeDesktopIndexRuntime,
  dispatchRuntimeMessage,
  compactSession,
  defaultSnapshotPath,
  persistSnapshotAtomic,
  IDLE_EXIT_CODE,
};
