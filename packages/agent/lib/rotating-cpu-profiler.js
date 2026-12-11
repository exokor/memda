'use strict';

const inspector = require('node:inspector');
const fs = require('node:fs/promises');
const path = require('node:path');
const { strFlag } = require('./env-flags');
const { getDataDir } = require('./ctm-data-dir.js');

function _safe(value, fallback = 'profile') {
  return String(value || fallback).replace(/[^a-zA-Z0-9_.-]+/g, '-').slice(0, 96) || fallback;
}

class RotatingCpuProfiler {
  constructor(options = {}) {
    // MEMDA_DATA_DIR first (memda's own override), then the canonical resolver
    // for the HOME-based default.
    this.directory = path.resolve(options.directory || path.join(
      strFlag('MEMDA_DATA_DIR', '') || getDataDir(),
      'cpu-profiles',
    ));
    this.generation = _safe(options.generation || process.env.MEMDA_BOOT_GENERATION || `${process.pid}-${Date.now()}`);
    this.role = _safe(options.role || process.env.MEMDA_PROCESS_ROLE || 'primary');
    this.rotationMs = Math.max(5000, Number(options.rotationMs) || 30000);
    this.maxFiles = Math.max(1, Math.min(12, Number(options.maxFiles) || 4));
    this.maxManagedFiles = Math.max(1, Math.min(256, Number(options.maxManagedFiles) || 24));
    this.maxSessionMs = Number.isFinite(Number(options.maxSessionMs)) && Number(options.maxSessionMs) > 0
      ? Number(options.maxSessionMs) : 5 * 60 * 1000;
    this.minCaptureIntervalMs = Math.max(1000, Number(options.minCaptureIntervalMs) || 5000);
    this.sessionFactory = options.sessionFactory || (() => new inspector.Session());
    this.fs = options.fs || fs;
    this.now = options.now || Date.now;
    this.setInterval = options.setIntervalFn || setInterval;
    this.clearInterval = options.clearIntervalFn || clearInterval;
    this.setTimeout = options.setTimeoutFn || setTimeout;
    this.clearTimeout = options.clearTimeoutFn || clearTimeout;
    this.session = null;
    this.timer = null;
    this.expiryTimer = null;
    this.running = false;
    this.rotating = false;
    this.closing = false;
    this.rotatePromise = null;
    this.closePromise = null;
    this.sequence = 0;
    this.lastCaptureAt = 0;
    this.lastProfile = null;
    this.lastError = null;
    this.written = 0;
    this.dropped = 0;
    this.encodeMs = 0;
    this.writeMs = 0;
  }

  async start() {
    if (this.running) return this.getStatus();
    this.session = this.sessionFactory();
    this.session.connect();
    await this._post('Profiler.enable');
    await this._post('Profiler.setSamplingInterval', { interval: 10000 });
    await this._post('Profiler.start');
    this.running = true;
    this.timer = this.setInterval(() => this.rotate('interval').catch((error) => this._recordError(error)), this.rotationMs);
    this.timer.unref?.();
    this.expiryTimer = this.setTimeout(() => this.close().catch((error) => this._recordError(error)), this.maxSessionMs);
    this.expiryTimer.unref?.();
    return this.getStatus();
  }

  async captureIncident(incident = {}) {
    const now = this.now();
    if (!this.running || now - this.lastCaptureAt < this.minCaptureIntervalMs) {
      this.dropped += 1;
      return null;
    }
    this.lastCaptureAt = now;
    return this.rotate(`incident-${_safe(incident.id || incident.classification || 'severe')}`);
  }

  rotate(reason = 'interval', allowClosing = false) {
    if (!this.running || this.closing && !allowClosing || this.rotating) {
      this.dropped += 1;
      return Promise.resolve(null);
    }
    this.rotating = true;
    this.rotatePromise = this._rotate(reason);
    return this.rotatePromise;
  }

  async _rotate(reason) {
    try {
      const result = await this._post('Profiler.stop');
      if (this.running && !this.closing) await this._post('Profiler.start');
      const profile = result?.profile;
      if (!profile) return null;
      const sequence = ++this.sequence;
      const fileName = managedFileName(this.role, this.generation, process.pid, sequence, _safe(reason));
      const filePath = path.join(this.directory, fileName);
      const encodeStarted = performance.now();
      const encoded = JSON.stringify(profile);
      this.encodeMs += performance.now() - encodeStarted;
      const writeStarted = performance.now();
      await this.fs.mkdir(this.directory, { recursive: true });
      await this.fs.writeFile(filePath, encoded, { encoding: 'utf8', mode: 0o600 });
      this.writeMs += performance.now() - writeStarted;
      this.written += 1;
      this.lastProfile = {
        path: filePath,
        reason,
        bytes: Buffer.byteLength(encoded),
        at: new Date().toISOString(),
      };
      await this._prune();
      return this.lastProfile;
    } catch (error) {
      this._recordError(error);
      throw error;
    } finally {
      this.rotating = false;
      this.rotatePromise = null;
    }
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this._close();
    return this.closePromise;
  }

  async _close() {
    if (this.timer) this.clearInterval(this.timer);
    this.timer = null;
    if (this.expiryTimer) this.clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    if (!this.session) return this.getStatus();
    this.closing = true;
    if (this.rotatePromise) await this.rotatePromise.catch((error) => this._recordError(error));
    else if (this.running) await this.rotate('shutdown', true).catch((error) => this._recordError(error));
    this.running = false;
    try { await this._post('Profiler.disable'); }
    catch (error) { this._recordError(error); }
    try { this.session.disconnect(); }
    catch (error) { this._recordError(error); }
    this.session = null;
    return this.getStatus();
  }

  getStatus() {
    return {
      enabled: this.running,
      rotating: this.rotating,
      generation: this.generation,
      role: this.role,
      rotation_ms: this.rotationMs,
      max_files: this.maxFiles,
      max_managed_files: this.maxManagedFiles,
      max_session_ms: this.maxSessionMs,
      timer_active: !!this.timer,
      expiry_timer_active: !!this.expiryTimer,
      written: this.written,
      dropped: this.dropped,
      encode_ms: Math.round(this.encodeMs),
      write_ms: Math.round(this.writeMs),
      last_profile: this.lastProfile,
      last_error: this.lastError,
    };
  }

  _post(method, params = {}) {
    return new Promise((resolve, reject) => {
      this.session.post(method, params, (error, result) => error ? reject(error) : resolve(result || {}));
    });
  }

  _recordError(error) {
    this.lastError = { message: String(error?.message || error).slice(0, 200), at: new Date().toISOString() };
  }

  async _prune() {
    let entries;
    try { entries = await this.fs.readdir(this.directory, { withFileTypes: true }); }
    catch (error) { this._recordError(error); return; }
    const prefix = managedFilePrefix(this.role, this.generation, process.pid);
    const names = entries.filter((entry) => entry.isFile() && isManagedFileForRole(entry.name, this.role)).map((entry) => entry.name);
    const files = (await mapWithConcurrency(names, 4, async (name) => {
      try { return { name, mtimeMs: (await this.fs.stat(path.join(this.directory, name))).mtimeMs }; }
      catch (error) { this._recordError(error); return null; }
    })).filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
    const current = files.filter((file) => file.name.startsWith(prefix));
    const remove = new Set(current.slice(0, Math.max(0, current.length - this.maxFiles)).map((file) => file.name));
    const retained = files.filter((file) => !remove.has(file.name));
    for (const file of retained.slice(0, Math.max(0, retained.length - this.maxManagedFiles))) remove.add(file.name);
    for (const name of remove) {
      try { await this.fs.unlink(path.join(this.directory, name)); }
      catch (error) { this._recordError(error); this.dropped += 1; }
    }
  }
}

function managedFilePrefix(role, generation, pid) {
  return `memdacpu-v1-${role.length}-${role}-${generation.length}-${generation}-${pid}-`;
}

function managedFileName(role, generation, pid, sequence, reason) {
  return `${managedFilePrefix(role, generation, pid)}${String(sequence).padStart(6, '0')}-${reason}.cpuprofile`;
}

function isManagedFileForRole(name, role) {
  const prefix = `memdacpu-v1-${role.length}-${role}-`;
  if (!name.startsWith(prefix)) return false;
  const remainder = name.slice(prefix.length);
  const match = /^(\d{1,2})-([a-zA-Z0-9_.-]{1,96})-([1-9][0-9]*)-([0-9]{6})-([a-zA-Z0-9_.-]{1,96})\.cpuprofile$/.exec(remainder);
  return !!match && Number(match[1]) === match[2].length;
}

async function mapWithConcurrency(values, limit, map) {
  const output = new Array(values.length);
  let cursor = 0;
  async function worker() {
    while (cursor < values.length) {
      const index = cursor++;
      output[index] = await map(values[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
  return output;
}

let shared = null;
function getRotatingCpuProfiler(options = {}) {
  if (!shared) shared = new RotatingCpuProfiler(options);
  return shared;
}

async function startConfiguredRotatingCpuProfiler(options = {}) {
  const { runtimeDiagnosticsEnabled } = require('./diagnostics-flags');
  if (!(options.runtimeDiagnosticsEnabled || runtimeDiagnosticsEnabled)(options.env || process.env)) return null;
  let profiler = null;
  try {
    profiler = (options.createProfiler || getRotatingCpuProfiler)(options.profilerOptions || {});
    await profiler.start();
    return profiler;
  } catch (error) {
    try { await profiler?.close(); }
    catch (closeError) { profiler?._recordError?.(closeError); }
    try {
      if (options.onError) options.onError(error);
      else console.warn('[memda] rotating CPU profiler unavailable:', error.message);
    } catch { /* expected: profiler diagnostics must not prevent monitor startup */ }
    return null;
  }
}

async function closeRotatingCpuProfiler() {
  if (!shared) return null;
  const profiler = shared;
  shared = null;
  return profiler.close();
}

module.exports = {
  RotatingCpuProfiler,
  closeRotatingCpuProfiler,
  getRotatingCpuProfiler,
  startConfiguredRotatingCpuProfiler,
};
