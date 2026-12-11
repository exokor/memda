'use strict';

// The readiness runner — "is backend X authenticated?", answered by running a plugin-declared
// probe command and reading its EXIT CODE. It is a probe, never a login: the registration guard in
// `./harness-registry.js` refuses a login command, stdin is closed, and the child's stdout/stderr are
// drained and DISCARDED (never stored, logged or returned — `reason` is a fixed vocabulary:
// `exit_<n>`, `timeout`, `enoent`, `spawn_error`). The environment suppresses any browser so nothing
// can open a sign-in page.

const { spawn: nodeSpawn } = require('node:child_process');
const registry = require('./harness-registry');

const DEFAULT_MAX_AGE_MS = 600000;
// Appended to every probe's env: no probe may pop a browser tab.
const SUPPRESS_ENV = Object.freeze({ BROWSER: '/usr/bin/false', CI: '1', NO_BROWSER: '1' });

// A probe CLI is third-party code. The process env in CTM carries runtime bearers (CTM_*), the
// Memda API token (MEMDA_*), a GitHub token and provider keys — none of which a readiness probe has
// any business reading. The child env is therefore a FILTERED copy: the runtime namespaces and the
// secret-shaped keys below are dropped; HOME / PATH / USER / LANG / TMPDIR / XDG_* and everything
// else are kept (a CLI needs its own config and a PATH to find it).
const RUNTIME_NAMESPACE_RE = /^(CTM_|MEMDA_)/;
const SECRET_KEY_RE = /(^|_)(TOKEN|SECRET|PASSWORD|API_KEY|AUTH_TOKEN)$/i;
const PROVIDER_PREFIX_RE = /^(ANTHROPIC_|OPENAI_)/i;

// The last completed run, and the single in-flight refresh (never two concurrent runs).
let cache = null; // { at, result }
let refreshing = false;

function nowValue(now) {
  if (typeof now === 'function') return now();
  if (now === undefined) return new Date().toISOString();
  return now;
}

/**
 * `probeEnv(env)` → the env a probe child may see: the given env (default `process.env`) MINUS the
 * runtime namespaces (`CTM_*`, `MEMDA_*`), the secret-shaped keys and the provider prefixes, PLUS the
 * browser-suppression keys. Pure; no I/O.
 */
function probeEnv(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const out = {};
  for (const key of Object.keys(source)) {
    if (RUNTIME_NAMESPACE_RE.test(key)) continue;
    if (SECRET_KEY_RE.test(key)) continue;
    if (PROVIDER_PREFIX_RE.test(key)) continue;
    out[key] = source[key];
  }
  return { ...out, ...SUPPRESS_ENV };
}

/** Run one probe; always resolves to one record. Never surfaces the child's output. */
function runProbe(probe, { spawn, env, now }) {
  return new Promise((resolve) => {
    const checkedAt = nowValue(now);
    const finish = (state, reason) => resolve({ key: probe.key, label: probe.label, state, reason, checkedAt });
    let child;
    try {
      child = spawn(probe.command, probe.args, {
        stdio: ['ignore', 'pipe', 'pipe'], // stdin closed: a probe cannot be fed an answer
        env: probeEnv(env),
        windowsHide: true,
      });
    } catch {
      // A spawn that throws synchronously is still a probe outcome, never a rejected runner.
      finish('error', 'spawn_error');
      return;
    }
    if (!child || typeof child.on !== 'function') {
      finish('error', 'spawn_error');
      return;
    }
    // Drain and DISCARD the pipes: the child must not block on a full pipe, and its bytes are never kept.
    try { if (child.stdout) child.stdout.resume(); } catch { /* expected: a pipe that cannot be resumed is simply not drained */ }
    try { if (child.stderr) child.stderr.resume(); } catch { /* expected: a pipe that cannot be resumed is simply not drained */ }
    let settled = false;
    const settle = (state, reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish(state, reason);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* expected: the child may already be gone */ }
      settle('error', 'timeout');
    }, probe.timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.on('error', (error) => {
      const code = error && error.code;
      if (code === 'ENOENT') settle('not_installed', 'enoent');
      else settle('error', 'spawn_error');
    });
    child.on('close', (code) => {
      const mapped = probe.exitMap[String(code)];
      settle(mapped || 'error', `exit_${code}`);
    });
  });
}

/**
 * `runHarnessReadiness({ spawn?, env?, now? })` → one record per registered probe, in registration
 * order. `spawn` is injectable so tests use a fake; `env` replaces the process env (the suppression
 * keys are always added); `now` is a clock (a function, or a fixed value for tests).
 */
async function runHarnessReadiness({ spawn, env, now } = {}) {
  const spawnFn = spawn || nodeSpawn;
  const envValue = env || process.env;
  const results = [];
  for (const probe of registry.listReadinessProbes()) {
    results.push(await runProbe(probe, { spawn: spawnFn, env: envValue, now }));
  }
  return results;
}

/**
 * `getHarnessReadiness({ maxAgeMs = 600000 })` → the last result immediately, starting at most one
 * background refresh when it is stale (or absent). Never blocks and never runs two refreshes at once;
 * a refresh failure keeps the previous result.
 */
function getHarnessReadiness({ maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  const age = cache ? Date.now() - cache.at : Infinity;
  if (!cache || age > maxAgeMs) startRefresh();
  return cache ? cache.result : [];
}

function startRefresh() {
  if (refreshing) return;
  refreshing = true;
  Promise.resolve()
    .then(() => runHarnessReadiness())
    .then((result) => { cache = { at: Date.now(), result }; })
    .catch(() => {
      // runHarnessReadiness is written to never reject, so this is a belt-and-braces tail: report it
      // once (a fixed line, never the child's output) and keep the previous result in place.
      console.warn('[plugin-host] harness readiness refresh failed; keeping the previous result');
    })
    .finally(() => { refreshing = false; });
}

/** Test seam: true while a background refresh is in flight. */
function isRefreshing() {
  return refreshing;
}

/** Drop the cached result and any in-flight marker (called by resetPluginHost()). */
function resetCache() {
  cache = null;
  refreshing = false;
}

module.exports = { runHarnessReadiness, getHarnessReadiness, probeEnv, isRefreshing, resetCache, DEFAULT_MAX_AGE_MS };
