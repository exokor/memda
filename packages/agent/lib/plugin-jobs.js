'use strict';

/**
 * Plugin jobs (`packages/shared/plugin-host` `api.jobs.register`).
 *
 * Every plugin registered job (`listJobs()`, key `plugin:<id>:<name>`) runs on Memda's
 * own daemon scheduler, so it inherits the existing admission, network-class and timeout
 * machinery instead of inventing a second loop. Core stays plugin-agnostic: with no
 * plugin loaded `listJobs()` is empty and this module registers nothing.
 *
 * The run context also carries read-only seams onto Memda's own knowledge —
 * `ctx.people`, `ctx.memories` and `ctx.llm`. They are the only way a plugin reaches the
 * brain, and they are built lazily: nothing is required (or opened) until the job calls
 * one of them, and every failure is a rejected promise the scheduler already reports
 * through `onError` — a plugin can never take the daemon down.
 */

const os = require('os');

// This process runs plugin tools/providers, so it is one of the entry points that must
// install the remote-op caller (`api.remote.call`). One line, idempotent; a failure here is
// reported and must never stop the daemon from loading its jobs. The machine resolver is PUSHED IN
// rather than required back from plugin-remote (which would close a require cycle: this module is
// reached from plugin-search-fanout.js via derivation-home.js -> hub-bridge-client.js).
try {
  require('./plugin-remote').install({ deps: { defaultMachine } });
} catch (error) {
  console.warn('[plugin-remote] install failed:', error && error.message); // REPORT: remote ops degrade to remote_unavailable, plugin jobs still register
}

// Caps for the ctx.llm seam. They are contract, not tuning: a plugin job may ask
// for less, never more.
const MAX_LLM_TOKENS = 1024;
const MAX_PROMPT_CHARS = 8000;
const MAX_MEMORY_LIMIT = 100;
const DEFAULT_MEMORY_LIMIT = 20;
const DEFAULT_LLM_TASK = 'knowledge-extraction';
const LLM_TIMEOUT_MS = 60000;
const PERSON_FOUND_CONFIDENCE = 0.9;

// `machine()` is handed to every job run; it resolves the host identity once and memoizes
// it for a minute so a fast job cadence never re-probes CTM on every tick.
const MACHINE_MEMO_MS = 60 * 1000;
let _machineMemo = null;

/** `{ instanceId, displayName, role }` for the machine this Memda runs on. Memoized 60 s. */
async function defaultMachine() {
  const at = Date.now();
  if (_machineMemo && (at - _machineMemo.at) < MACHINE_MEMO_MS) return _machineMemo.value;
  const instanceId = require('@memda/shared/host-identity').defaultInstanceId();
  let role = 'unknown';
  try {
    const placement = await require('./derivation-home').resolvePlacement();
    if (placement && placement.home) role = 'hub';
    else if (placement && (placement.role === 'box' || placement.role === 'member')) role = 'box';
  } catch { /* expected: resolvePlacement never throws by contract (an unreachable CTM is 'role_unknown'); this guards an injected seam that throws instead — the machine record keeps role 'unknown' */ }
  const value = { instanceId, displayName: os.hostname(), role };
  _machineMemo = { at, value };
  return value;
}

/** `{ info, warn, error }` writing every line under `[plugin-job <key>]`. */
function _jobLog(key, logger) {
  const base = logger || console;
  const line = (level) => (...args) => {
    const fn = (typeof base[level] === 'function' && base[level].bind(base)) || console.log.bind(console);
    fn(`[plugin-job ${key}]`, ...args);
  };
  return { info: line('info'), warn: line('warn'), error: line('error') };
}

/** A wrapped, clearly-attributed rejection for one ctx seam call. */
function _ctxError(what, err) {
  const detail = err && err.message ? err.message : String(err);
  return new Error(`plugin ctx.${what} failed: ${detail}`, { cause: err });
}

/** The brain seam: the injected fake in tests, the real singleton in production (lazy). */
function _brainOr(injected) {
  return injected || require('../brain');
}

/** The LLM seam: injected in tests, `completeForRole` in production (lazy). */
function _completeForRoleOr(injected) {
  return injected || require('../llm/model-roles').completeForRole;
}

/** `metadata` is stored as a JSON string by some writers and as an object by others. */
function _parseMetadata(value) {
  if (typeof value !== 'string') return value === undefined ? null : value;
  try {
    return JSON.parse(value);
  } catch {
    // expected: a legacy/plain-text metadata blob is handed back verbatim rather than dropped
    return value;
  }
}

/** The documented, plugin-visible shape of one memory row. */
function _memoryRow(row) {
  return {
    id: row.id,
    source: row.source ?? null,
    memory_type: row.memory_type ?? null,
    content: row.content ?? null,
    metadata: _parseMetadata(row.metadata),
    timestamp: row.timestamp ?? null,
  };
}

function _clampMemoryLimit(limit) {
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n) || n < 1) return DEFAULT_MEMORY_LIMIT;
  return Math.min(n, MAX_MEMORY_LIMIT);
}

function _clampTokens(maxTokens) {
  const n = Math.floor(Number(maxTokens));
  if (!Number.isFinite(n) || n < 1) return MAX_LLM_TOKENS;
  return Math.min(n, MAX_LLM_TOKENS);
}

/**
 * Read-only brain access for one plugin job run. Every method is async, so a throw
 * inside surfaces as a rejected promise the scheduler's `onError` reports.
 * @param {object} brain injected fake (tests) or the real `../brain` singleton
 */
function _peopleCtx(brain) {
  return {
    /** Exact/alias/entity resolution of a display name to its canonical identity. */
    async resolve(name) {
      try {
        const result = await _brainOr(brain).resolvePersonIdentities(name);
        const found = !!(result && result.found);
        const canonical = (result && result.canonical) || String(name === undefined || name === null ? '' : name);
        return { found, name: canonical, confidence: found ? PERSON_FOUND_CONFIDENCE : 0 };
      } catch (err) {
        throw _ctxError('people.resolve', err);
      }
    },
    /** The owner's configured display name, or null when the brain has none. */
    async owner() {
      try {
        const name = await _brainOr(brain).getOwnerName();
        return { name: typeof name === 'string' && name ? name : null };
      } catch (err) {
        throw _ctxError('people.owner', err);
      }
    },
  };
}

/**
 * Read-only memory search for one plugin job run. A non-empty `query` goes through
 * brain search (FTS + conversation projection); an empty one is a plain filtered listing.
 * @param {object} brain injected fake (tests) or the real `../brain` singleton
 */
function _memoriesCtx(brain) {
  return {
    async search({ query = '', source, since, until, limit = DEFAULT_MEMORY_LIMIT } = {}) {
      try {
        const b = _brainOr(brain);
        const lim = _clampMemoryLimit(limit);
        const q = typeof query === 'string' ? query.trim() : '';
        if (q) return b.searchMemories({ query: q, source, since, until, limit: lim }).map(_memoryRow);
        // listMemories has no `until` filter; the row set is already bounded by `limit`, so
        // the upper bound is applied here rather than in SQL.
        const rows = b.listMemories({ source, since, limit: lim });
        const bounded = until ? rows.filter((row) => !row.timestamp || String(row.timestamp) <= String(until)) : rows;
        return bounded.map(_memoryRow);
      } catch (err) {
        throw _ctxError('memories.search', err);
      }
    },
  };
}

/**
 * The background-LLM seam for one plugin job run: a plain prompt-in/text-out call on
 * the `knowledge-extraction` role, attributed to the plugin as its feature.
 * @param {{pluginId?: string}} job
 * @param {object} brain injected fake (tests) or the real `../brain` singleton
 * @param {Function} completeForRole injected fake (tests) or the real role router (lazy)
 * @param {AbortSignal} jobSignal the job's own timeout signal
 */
function _llmCtx(job, brain, completeForRole, jobSignal) {
  return {
    async complete({ system, prompt, maxTokens = MAX_LLM_TOKENS, signal } = {}) {
      try {
        const text = typeof prompt === 'string' ? prompt : (prompt === undefined || prompt === null ? '' : String(prompt));
        const capped = text.length > MAX_PROMPT_CHARS ? text.slice(0, MAX_PROMPT_CHARS) : text;
        const response = await _completeForRoleOr(completeForRole)({
          brain: _brainOr(brain),
          task: DEFAULT_LLM_TASK,
          feature: `plugin:${job.pluginId}`,
          maxTokens: _clampTokens(maxTokens),
          timeoutMs: LLM_TIMEOUT_MS,
          signal: signal === undefined ? jobSignal : signal,
          system,
          messages: [{ role: 'user', content: capped }],
        });
        return (response && response.content) || '';
      } catch (err) {
        throw _ctxError('llm.complete', err);
      }
    },
  };
}

/**
 * Register every plugin job on `scheduler`. A job whose registration throws (for example a
 * duplicate name) is logged and skipped; the others still register.
 *
 * @returns {string[]} the registered job keys.
 */
function registerPluginJobs(scheduler, {
  pluginHost = require('@memda/shared/plugin-host'),
  machine = defaultMachine,
  logger = console,
  brain = undefined,
  completeForRole = undefined,
} = {}) {
  const registered = [];
  let jobs = [];
  try {
    jobs = pluginHost.listJobs() || [];
  } catch (err) {
    // REPORT: a plugin host that cannot enumerate its jobs must not take the daemon down.
    logger.error('[plugin-job] listJobs failed:', err && err.message);
    return registered;
  }
  for (const job of jobs) {
    try {
      scheduler.register({
        name: job.key,
        placement: 'any',
        networkClass: job.networkClass,
        intervalMs: job.intervalMs,
        timeoutMs: job.timeoutMs,
        criticality: 'background',
        dbHeavy: false,
        worker: false,
        pool: 'io',
        startDelayMs: 30000,
        run: async () => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), job.timeoutMs);
          timer.unref?.();
          try {
            return await job.run({
              signal: controller.signal,
              log: _jobLog(job.key, logger),
              machine: await machine(),
              people: _peopleCtx(brain),
              memories: _memoriesCtx(brain),
              llm: _llmCtx(job, brain, completeForRole, controller.signal),
            });
          } finally {
            clearTimeout(timer);
          }
        },
        onError: (err) => logger.error(`[plugin-job] ${job.key} failed:`, err && err.message),
      });
      registered.push(job.key);
    } catch (err) {
      // REPORT: one bad plugin job (duplicate name, invalid descriptor) must not stop the rest.
      logger.error(`[plugin-job] ${job.key} registration failed:`, err && err.message);
    }
  }
  return registered;
}

/** Test seam: drop the memoized machine record. */
function _resetMachineCacheForTests() {
  _machineMemo = null;
}

module.exports = { registerPluginJobs, defaultMachine, _resetMachineCacheForTests };
