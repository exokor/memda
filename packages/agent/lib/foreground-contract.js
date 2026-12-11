'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { performance } = require('node:perf_hooks');
const DEFAULT_LEDGER = require('../config/main-loop-exemptions.json');

const REQUIRED_EXEMPTION_FIELDS = [
  'id', 'file', 'function', 'capability', 'owner', 'reason', 'max_duration_ms', 'telemetry', 'expires',
];

function _safeText(value, limit = 160) {
  return String(value || '')
    .replace(/\/Users\/[^/\s]+/g, '/Users/<user>')
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/g, 'C:\\Users\\<user>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '<email>')
    .slice(0, limit);
}

function validateExemptions(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const errors = [];
  const ids = new Set();
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index] || {};
    const prefix = `exemptions[${index}]`;
    for (const field of REQUIRED_EXEMPTION_FIELDS) {
      if (entry[field] == null || String(entry[field]).trim() === '') errors.push(`${prefix}.${field} is required`);
    }
    if (ids.has(entry.id)) errors.push(`${prefix}.id is duplicated`);
    ids.add(entry.id);
    if (!(Number(entry.max_duration_ms) > 0)) errors.push(`${prefix}.max_duration_ms must be positive`);
    const expiresMs = Date.parse(entry.expires || '');
    if (!Number.isFinite(expiresMs)) errors.push(`${prefix}.expires must be an ISO date`);
    else if (expiresMs < nowMs) errors.push(`${prefix}.expires is expired`);
  }
  return errors;
}

function _analyzeExemptions(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const ids = new Set();
  const accepted = [];
  const expired = [];
  const malformed = [];
  for (let index = 0; index < list.length; index += 1) {
    const entry = list[index] || {};
    const prefix = `exemptions[${index}]`;
    const entryErrors = [];
    for (const field of REQUIRED_EXEMPTION_FIELDS) {
      if (entry[field] == null || String(entry[field]).trim() === '') entryErrors.push(`${prefix}.${field} is required`);
    }
    if (ids.has(entry.id)) entryErrors.push(`${prefix}.id is duplicated`);
    ids.add(entry.id);
    if (!(Number(entry.max_duration_ms) > 0)) entryErrors.push(`${prefix}.max_duration_ms must be positive`);
    const expiresMs = Date.parse(entry.expires || '');
    if (!Number.isFinite(expiresMs)) entryErrors.push(`${prefix}.expires must be an ISO date`);
    if (entryErrors.length) {
      malformed.push(...entryErrors);
    } else if (expiresMs < nowMs) {
      expired.push(`${prefix}.expires is expired`);
    } else {
      accepted.push(entry);
    }
  }
  return { accepted, expired, malformed };
}

class ForegroundContract {
  constructor(options = {}) {
    this.mode = ['off', 'report', 'throw'].includes(options.mode) ? options.mode : 'report';
    this.limit = Math.max(1, Math.min(4096, Number(options.limit) || 256));
    this._storage = new AsyncLocalStorage();
    this._violations = [];
    this._recordedViolations = 0;
    this._active = null;
    this._lastOperation = null;
    this._databaseWrappers = new WeakMap();
    this._syncTripwiresInstalled = false;
    this._exemptions = new Map();
    this._ledgerError = null;
    const exemptions = Array.isArray(options.exemptions) ? options.exemptions : DEFAULT_LEDGER.foreground_sync;
    const ledger = _analyzeExemptions(exemptions, options);
    const errors = [...ledger.malformed, ...ledger.expired];
    if (ledger.malformed.length && process.env.NODE_ENV === 'test') {
      const reason = ledger.malformed.join('; ');
      const error = new Error(`Invalid foreground exemption ledger: ${reason}`);
      error.code = 'MEMDA_FOREGROUND_LEDGER_INVALID';
      throw error;
    }
    for (const entry of ledger.accepted) this._exemptions.set(entry.id, { ...entry });
    if (errors.length) {
      const reason = errors.join('; ');
      // Runtime ledger defects are telemetry, never an availability dependency.
      // Valid entries remain active while expired or malformed entries are dropped.
      this._ledgerError = reason;
      console.warn(`[foreground-contract] exemption ledger invalid/expired: ${reason} — continuing in ${this.mode} mode with ${this._exemptions.size} exemption(s)`);
      const at = new Date().toISOString();
      const event = {
        kind: 'ledger',
        name: 'exemption_ledger_invalid',
        foreground: null,
        started_at: at,
        duration_ms: 0,
        ended_at: at,
        exemption_id: null,
        over_budget: false,
        failed: true,
        reason: _safeText(reason, 300),
      };
      this._violations.push(event);
      this._recordedViolations += 1;
      if (this._violations.length > this.limit) this._violations.splice(0, this._violations.length - this.limit);
    }
  }

  runForeground(name, fn) {
    if (typeof fn !== 'function') throw new TypeError('runForeground requires a function');
    return this._storage.run({ name: _safeText(name), startedAt: Date.now() }, fn);
  }

  runDetached(fn) {
    if (typeof fn !== 'function') throw new TypeError('runDetached requires a function');
    return this._storage.exit(fn);
  }

  isForeground() {
    return !!this._storage.getStore();
  }

  runSync(kind, name, fn, options = {}) {
    if (typeof fn !== 'function') throw new TypeError('runSync requires a function');
    if (!this.isForeground() || this.mode === 'off') return fn();
    const exemption = options.exemptionId ? this._exemptions.get(options.exemptionId) : null;
    if (this.mode === 'throw' && !exemption) {
      const foreground = this._storage.getStore();
      const at = new Date().toISOString();
      const event = {
        kind: _safeText(kind, 40),
        name: _safeText(name),
        foreground: _safeText(foreground?.name),
        started_at: at,
        duration_ms: 0,
        ended_at: at,
        exemption_id: null,
        over_budget: false,
        failed: true,
      };
      this._lastOperation = event;
      this._violations.push(event);
      this._recordedViolations += 1;
      if (this._violations.length > this.limit) this._violations.splice(0, this._violations.length - this.limit);
      const error = new Error(`Foreground ${kind} operation is not exempted: ${name}`);
      error.code = 'MEMDA_FOREGROUND_CONTRACT';
      error.kind = event.kind;
      error.operation = event.name;
      throw error;
    }
    const foreground = this._storage.getStore();
    const startedAt = performance.now();
    this._active = {
      kind: _safeText(kind, 40),
      name: _safeText(name),
      foreground: _safeText(foreground?.name),
      started_at: new Date().toISOString(),
    };
    let result;
    let thrown = null;
    try {
      result = fn();
      return result;
    } catch (error) {
      thrown = error;
      throw error;
    } finally {
      const durationMs = performance.now() - startedAt;
      const event = {
        ...this._active,
        duration_ms: Math.round(durationMs * 10) / 10,
        ended_at: new Date().toISOString(),
        exemption_id: exemption?.id || null,
        over_budget: !!exemption && durationMs > Number(exemption.max_duration_ms),
        failed: !!thrown,
      };
      this._lastOperation = event;
      this._active = null;
      if (!exemption || event.over_budget) {
        this._violations.push(event);
        this._recordedViolations += 1;
        if (this._violations.length > this.limit) this._violations.splice(0, this._violations.length - this.limit);
      }
      if (!thrown && this.mode === 'throw' && event.over_budget) {
        const error = new Error(`Foreground exemption exceeded ${exemption.max_duration_ms}ms: ${name}`);
        error.code = 'MEMDA_FOREGROUND_BUDGET';
        error.durationMs = durationMs;
        throw error;
      }
    }
  }

  wrapDatabase(database, options = {}) {
    if (!database || typeof database !== 'object') return database;
    const existing = this._databaseWrappers.get(database);
    if (existing) return existing;
    const contract = this;
    const databaseName = _safeText(options.name || 'database', 80);
    const wrapStatement = (statement, sql) => new Proxy(statement, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, target);
        if (typeof value !== 'function' || !['get', 'all', 'run', 'iterate'].includes(String(property))) return value;
        return (...args) => contract.runSync('sync_db', `${databaseName}.${String(property)}:${_safeText(sql, 100)}`, () => value.apply(target, args), options);
      },
    });
    const wrapTransaction = (transaction, label) => {
      const wrapped = (...args) => contract.runSync('sync_db', label, () => transaction(...args), options);
      for (const variant of ['deferred', 'immediate', 'exclusive']) {
        if (typeof transaction[variant] === 'function') {
          wrapped[variant] = (...args) => contract.runSync(
            'sync_db', `${label}.${variant}`, () => transaction[variant](...args), options
          );
        }
      }
      return wrapped;
    };
    const wrappedDatabase = new Proxy(database, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, target);
        if (property === 'prepare' && typeof value === 'function') {
          return (sql, ...args) => {
            const statement = contract.runSync(
              'sync_db', `${databaseName}.prepare`, () => value.call(target, sql, ...args), options
            );
            return wrapStatement(statement, sql);
          };
        }
        if (property === 'transaction' && typeof value === 'function') {
          return (fn) => wrapTransaction(value.call(target, fn), `${databaseName}.transaction`);
        }
        if (typeof value === 'function' && ['exec', 'pragma', 'backup', 'serialize'].includes(String(property))) {
          return (...args) => contract.runSync('sync_db', `${databaseName}.${String(property)}`, () => value.apply(target, args), options);
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    this._databaseWrappers.set(database, wrappedDatabase);
    return wrappedDatabase;
  }

  installSyncTripwires(options = {}) {
    if (this._syncTripwiresInstalled) return false;
    const fsModule = options.fsModule || require('node:fs');
    const childProcessModule = options.childProcessModule || require('node:child_process');
    const patchMethod = (target, method, kind, prefix) => {
      const original = target?.[method];
      if (typeof original !== 'function' || original.__memdaForegroundTripwire) return;
      const contract = this;
      const wrapped = function foregroundTripwire(...args) {
        return contract.runSync(kind, `${prefix}.${method}`, () => original.apply(this, args));
      };
      // Preserve the original function's own properties (e.g. fs.realpathSync.native)
      // on the wrapper so callers that reach through it keep working. These stay
      // references to the ORIGINAL unpatched values — calling `.native` never
      // re-enters the tripwire.
      for (const propertyName of Object.getOwnPropertyNames(original)) {
        if (['length', 'name', 'prototype', 'arguments', 'caller'].includes(propertyName)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(original, propertyName);
        if (descriptor) Object.defineProperty(wrapped, propertyName, descriptor);
      }
      Object.defineProperty(wrapped, '__memdaForegroundTripwire', { value: true });
      target[method] = wrapped;
    };
    // Node v25.2.1 reaches through the public realpathSync binding while resolving
    // cold CommonJS modules. It is a loader primitive, not application main-loop IO.
    for (const method of Object.keys(fsModule).filter((name) => (
      name.endsWith('Sync') && name !== 'realpathSync'
    ))) {
      patchMethod(fsModule, method, 'sync_io', 'fs');
    }
    for (const method of ['execFileSync', 'execSync', 'spawnSync']) {
      patchMethod(childProcessModule, method, 'sync_process', 'child_process');
    }
    this._syncTripwiresInstalled = true;
    return true;
  }

  // Attribute the last foreground op by ACTUAL overlap with the
  // caller's measurement window, not a fixed "ended within the last 15s"
  // guess. The old check only looked at how long ago the op ENDED — an op
  // that started well before the window but happened to end inside it (or
  // one that ended just outside a 15s cutoff despite blocking the entire
  // window) attributed incorrectly either way. `windowMs` should be the
  // caller's actual measurement interval (e.g. the event-loop monitor's
  // sampleMs — see event-loop-monitor.js passing it through to
  // agent.js's getContext()); `recentMs` is kept as a back-compat alias for
  // callers (server.js /healthz, api-memda.js /api/memda/health) that just
  // want "did anything happen recently" and don't have a natural window.
  snapshot(options = {}) {
    // `Number(x) || fallback` treats an
    // EXPLICIT 0 the same as "not provided" and silently falls through to
    // `recentMs`/15000 — a caller that deliberately passes `windowMs: 0`
    // (e.g. "only attribute an op still actively running right now, zero
    // grace") must have that respected, not overridden. Resolve with
    // explicit Number.isFinite checks instead of `||` so 0 wins.
    let windowMs;
    if (Number.isFinite(Number(options.windowMs))) windowMs = Number(options.windowMs);
    else if (Number.isFinite(Number(options.recentMs))) windowMs = Number(options.recentMs);
    else windowMs = 15000;
    windowMs = Math.max(0, windowMs);
    const nowMs = Date.now();
    const windowStartMs = nowMs - windowMs;
    let recent = null;
    const lastOp = this._lastOperation;
    if (lastOp) {
      const startedAtMs = Date.parse(lastOp.started_at || '');
      const endedAtMs = Date.parse(lastOp.ended_at || '');
      if (Number.isFinite(startedAtMs) && Number.isFinite(endedAtMs)) {
        const overlapMs = Math.max(0, Math.min(endedAtMs, nowMs) - Math.max(startedAtMs, windowStartMs));
        if (overlapMs > 0) recent = { ...lastOp, overlap_ms: Math.round(overlapMs) };
      }
    }
    const result = {
      mode: this.mode,
      active: this._active ? { ...this._active } : null,
      last_operation: recent ? { ...recent } : null,
      last_violation: this._violations.length > 0
        ? { ...this._violations[this._violations.length - 1] }
        : null,
      violation_count: this._violations.length,
      violation_recorded: this._recordedViolations,
      exemption_count: this._exemptions.size,
      ledger_error: this._ledgerError || null,
    };
    if (options.compact !== true) result.violations = this._violations.map((event) => ({ ...event }));
    return result;
  }
}

let shared = null;

function _defaultForegroundMode() {
  if (process.env.MEMDA_MAIN_CONTRACT) return process.env.MEMDA_MAIN_CONTRACT;
  return process.env.NODE_ENV === 'test' ? 'throw' : 'report';
}

function getForegroundContract(options = {}) {
  if (!shared) shared = new ForegroundContract({
    mode: _defaultForegroundMode(),
    ...(options || {}),
  });
  return shared;
}

function resetForegroundContractForTests() {
  shared = null;
}

module.exports = {
  ForegroundContract,
  getForegroundContract,
  resetForegroundContractForTests,
  validateExemptions,
};
