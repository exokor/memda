'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { strFlag } = require('./env-flags');
const { getDataDir } = require('./ctm-data-dir.js');

function _safe(value, fallback) {
  const text = String(value || fallback || '').replace(/[^a-zA-Z0-9_.-]+/g, '-');
  return text.slice(0, 96) || fallback;
}

class IncidentLog {
  constructor(options = {}) {
    // MEMDA_DATA_DIR first (memda's own override), then the canonical resolver
    // for the HOME-based default.
    this.directory = path.resolve(options.directory || path.join(strFlag('MEMDA_DATA_DIR', '') || getDataDir(), 'perf-incidents'));
    this.generation = _safe(options.generation || process.env.MEMDA_BOOT_GENERATION || `${process.pid}-${Date.now()}`, 'generation');
    this.role = _safe(options.role || process.env.MEMDA_PROCESS_ROLE || 'primary', 'primary');
    this.revision = _safe(options.revision || process.env.MEMDA_CODE_REVISION || 'unknown', 'unknown');
    this.dbIdentity = crypto.createHash('sha256').update(String(options.dbPath || process.env.MEMDA_BRAIN_OWNER_DB_PATH || '')).digest('hex').slice(0, 16);
    this.maxBytes = Math.max(1024, Number(options.maxBytes) || 4 * 1024 * 1024);
    this.maxFiles = Math.max(1, Math.min(20, Number(options.maxFiles) || 4));
    this.maxQueue = Math.max(1, Math.min(4096, Number(options.maxQueue) || 256));
    this.dedupeRollupEvery = Math.max(10, Math.min(10000, Number(options.dedupeRollupEvery) || 100));
    this.maxFingerprints = Math.max(1, Math.min(1024, Number(options.maxFingerprints) || 256));
    this.filePath = path.join(this.directory, `${this.role}-${this.generation}-${process.pid}.jsonl`);
    this.queue = [];
    this.running = false;
    this.closed = false;
    this.currentBytes = 0;
    this.written = 0;
    this.dropped = 0;
    this.rotations = 0;
    this.failures = 0;
    this.deduplicatedTotal = 0;
    this.deduplicatedSuppressed = 0;
    this.dedupeRollups = 0;
    this.fingerprints = new Map();
    this._drainPromise = Promise.resolve();
  }

  record(event = {}) {
    if (this.closed || this.queue.length >= this.maxQueue) {
      this.dropped += 1;
      return false;
    }
    this.queue.push({
      schema: 'memda.performance-incident.v1',
      role: this.role,
      pid: process.pid,
      generation: this.generation,
      revision: this.revision,
      db_identity: this.dbIdentity,
      ...event,
    });
    this._schedule();
    return true;
  }

  recordDeduplicated(event = {}, options = {}) {
    const signature = options.fingerprint || [
      event.type,
      event.route_class,
      event.response_phase,
      event.error_code,
      event.kind,
      event.operation,
    ].map((value) => String(value || '')).join('|');
    let fingerprint = crypto.createHash('sha256').update(signature || 'unknown').digest('hex').slice(0, 16);
    if (!this.fingerprints.has(fingerprint) && this.fingerprints.size >= this.maxFingerprints) {
      fingerprint = 'overflow';
      if (!this.fingerprints.has(fingerprint)) {
        const oldestFingerprint = this.fingerprints.keys().next().value;
        const evicted = oldestFingerprint ? this.fingerprints.get(oldestFingerprint) : null;
        if (oldestFingerprint) this.fingerprints.delete(oldestFingerprint);
        if (evicted) {
          this.fingerprints.set(fingerprint, {
            fingerprint,
            count: evicted.count,
            first_at: evicted.first_at,
            last_at: evicted.last_at,
            last_rollup_count: evicted.last_rollup_count,
            type: 'overflow',
            error_code: 'multiple',
          });
        }
      }
    }

    const now = new Date().toISOString();
    let entry = this.fingerprints.get(fingerprint);
    this.deduplicatedTotal += 1;
    if (!entry) {
      entry = {
        fingerprint,
        count: 1,
        first_at: now,
        last_at: now,
        last_rollup_count: 1,
        type: _safe(event.type, 'incident'),
        error_code: _safe(event.error_code, 'unknown'),
      };
      this.fingerprints.set(fingerprint, entry);
      return this.record({
        ...event,
        dedupe: { fingerprint, count: 1, first: true },
      });
    }

    entry.count += 1;
    entry.last_at = now;
    this.deduplicatedSuppressed += 1;
    if (entry.count % this.dedupeRollupEvery !== 0) return true;

    entry.last_rollup_count = entry.count;
    this.dedupeRollups += 1;
    return this.record({
      type: 'incident_rollup',
      incident_type: entry.type,
      error_code: entry.error_code,
      fingerprint,
      count: entry.count,
      first_at: entry.first_at,
      last_at: entry.last_at,
    });
  }

  getStatus() {
    return {
      path: this.filePath,
      generation: this.generation,
      role: this.role,
      queued: this.queue.length,
      written: this.written,
      dropped: this.dropped,
      rotations: this.rotations,
      failures: this.failures,
      currentBytes: this.currentBytes,
      maxBytes: this.maxBytes,
      deduplicated: {
        total: this.deduplicatedTotal,
        suppressed: this.deduplicatedSuppressed,
        rollups: this.dedupeRollups,
        unique: this.fingerprints.size,
        counts: [...this.fingerprints.values()]
          .sort((left, right) => right.count - left.count)
          .slice(0, 16)
          .map((entry) => ({
            fingerprint: entry.fingerprint,
            count: entry.count,
            first_at: entry.first_at,
            last_at: entry.last_at,
            type: entry.type,
            error_code: entry.error_code,
          })),
      },
    };
  }

  async close() {
    this.closed = true;
    await this._drainPromise;
    if (this.queue.length) await this._drain();
    return this.getStatus();
  }

  _schedule() {
    if (this.running) return;
    this.running = true;
    this._drainPromise = this._drainPromise
      .then(() => this._drain())
      .catch(() => { this.failures += 1; })
      .finally(() => {
        this.running = false;
        if (this.queue.length && !this.closed) this._schedule();
      });
  }

  async _drain() {
    await fs.mkdir(this.directory, { recursive: true });
    while (this.queue.length) {
      const event = this.queue.shift();
      const line = `${JSON.stringify(event)}\n`;
      const bytes = Buffer.byteLength(line);
      if (this.currentBytes > 0 && this.currentBytes + bytes > this.maxBytes) await this._rotate();
      await fs.appendFile(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
      this.currentBytes += bytes;
      this.written += 1;
    }
  }

  async _rotate() {
    for (let index = this.maxFiles - 1; index >= 1; index -= 1) {
      const source = index === 1 ? this.filePath : `${this.filePath}.${index - 1}`;
      const target = `${this.filePath}.${index}`;
      try { await fs.rename(source, target); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    this.currentBytes = 0;
    this.rotations += 1;
  }
}

let shared = null;
function getIncidentLog(options = {}) {
  if (!shared) shared = new IncidentLog(options);
  return shared;
}
async function closeIncidentLog() {
  if (!shared) return null;
  const logger = shared;
  shared = null;
  return logger.close();
}

module.exports = { IncidentLog, closeIncidentLog, getIncidentLog };
