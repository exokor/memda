'use strict';

// The Memda
// half of the runtime capability report.
//
// WHAT THIS IS
//   A tiny, process-local record of the memory code THIS PROCESS actually loaded, built once at
//   service startup and never re-read. `/healthz`'s `code.memory` and the System view's
//   `daemon.code.memory` are the only readers, and both read the SAME frozen object, so a report can
//   never claim a version the running process does not hold.
//
// LAYERING: THIS MODULE IS PURE
//   It imports NOTHING but Node built-ins — no brain/, no memory/, no usage component. A lib-layer
//   helper that reached up into those components created both a layering violation and a
//   require-cycle SCC through brain.js -> live-data-role-guard -> runtime-health -> health -> here
//   (found by the staged gate). The actual capability VERSIONS are therefore supplied by a
//   higher-layer bootstrap (packages/agent/memory/agent-memory-runtime-bootstrap.js), which imports the real
//   writer/recall exports at ITS module load and calls configure() — the same inversion CTM uses.
//
// TWO-STAGE BOOT IDENTITY
//   `lib/health.js` freezes this process's boot sha at ITS module load (that is why a running process
//   keeps reporting its old code after a `git pull`). Health may load BEFORE this bootstrap does, so
//   configureForHealth(bootSha) records that identity once — WITHOUT freezing a report — and
//   configure() then freezes ONCE, defaulting to the captured sha. Until configure() is called,
//   snapshot() is null, which is the honest "unknown".
//
// NEVER FABRICATE A VERSION
//   An unprovided capability stays null. Nothing here probes for, requires or assumes a component
//   that is not wired yet, and a future module appearing on disk can never upgrade an old process's
//   report. The usage/context-state parts wire their real loaded exports in the SAME bootstrap.

// The closed key set is the SHARED declaration, not a second copy — the
// pure shared compatibility module requires nothing but the pure shared contract, so it is safe to
// load from this layer and neither side can drift about which capabilities exist.
const { MEMDA_CAPABILITY_KEYS: CAPABILITY_KEYS } = require('@memda/shared/agent-memory-compatibility');

// The report's own container schema (distinct from any component's policy version).
const SCHEMA = 1;

// The one frozen snapshot. Null until configure() — a process that never configured a runtime
// reports null, never a half-built object.
let _snapshot = null;

// The boot identity lib/health.js handed us, or `undefined` while we have not been told one yet (its
// own sentinel: `null` means "health loaded and had no sha to report", which we must not overwrite).
let _capturedBootSha;

/** A version is reported only when it is a positive safe integer; anything else is unknown (null). */
function _version(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function _deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) _deepFreeze(value[key]);
  return Object.freeze(value);
}

/**
 * Pure: builds the report from the SUPPLIED values only. An unprovided capability is UNKNOWN (null) —
 * never inferred from a filename, a disk read or a HEAD sha.
 */
function buildMemoryReport({ boot_sha = null, pid = null, started_at = null, capabilities = null } = {}) {
  const source = capabilities && typeof capabilities === 'object' ? capabilities : {};
  const caps = {};
  for (const key of CAPABILITY_KEYS) caps[key] = _version(source[key]);
  return {
    schema: SCHEMA,
    pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    started_at: typeof started_at === 'string' && started_at ? started_at : null,
    boot_sha: typeof boot_sha === 'string' && boot_sha ? boot_sha : null,
    capabilities: caps,
  };
}

/** `Date.now() - uptime` — identity metadata for a report, never a timing threshold or a verdict. */
function defaultStartedAt(nowMs = Date.now(), uptimeSec = process.uptime()) {
  const startedAtMs = nowMs - (Number.isFinite(uptimeSec) ? Math.max(0, uptimeSec) * 1000 : 0);
  return new Date(startedAtMs).toISOString();
}

/**
 * Stage 1 of boot identity (call site: `lib/health.js`'s module-load `_bootSha` line). Records the
 * process's boot sha ONCE and returns the sha it was handed, so the caller's own value is unchanged.
 * It deliberately does NOT freeze a report: the capability versions are not known at this layer, and
 * a half-empty report would be worse than the honest null `snapshot()` returns until stage 2.
 */
function configureForHealth(bootSha) {
  if (_capturedBootSha === undefined) _capturedBootSha = typeof bootSha === 'string' && bootSha ? bootSha : null;
  return bootSha;
}

/**
 * Stage 2, the ONLY place a report is built (call site: the higher-layer bootstrap). The FIRST call
 * freezes the snapshot; every later call is a no-op that leaves it exactly as it was, so a
 * re-configure can never rewrite the version a running process reports. `boot_sha` defaults to the
 * identity stage 1 captured.
 */
function configure({ boot_sha, pid = null, started_at = null, capabilities = null } = {}) {
  if (_snapshot) return _snapshot;
  const sha = boot_sha === undefined ? (_capturedBootSha === undefined ? null : _capturedBootSha) : boot_sha;
  _snapshot = _deepFreeze(buildMemoryReport({
    boot_sha: sha,
    pid: pid == null ? process.pid : pid,
    started_at: started_at == null ? defaultStartedAt() : started_at,
    capabilities,
  }));
  return _snapshot;
}

/** The frozen report, or null before the first configure(). Pure: no fs, no subprocess, no git. */
function snapshot() {
  return _snapshot;
}

/**
 * HEALTH FEATURE COMPOSITION — the two `code` objects `getCodeVersionStatus()` returns.
 *
 * Appends the memory report after the existing code fields (append-only, so key order and every old
 * field are preserved) and returns a plain object. Production reads this process's own frozen
 * snapshot; `opts.memory` is the same test seam the rest of that function uses, so a fixture report
 * can be pinned without initializing — or replacing — the runtime the process booted with. An
 * unreported/absent report is null, never a fabricated one.
 */
function withMemory(code, opts = {}) {
  const injected = opts && Object.prototype.hasOwnProperty.call(opts, 'memory');
  const memory = injected ? opts.memory : snapshot();
  return { ...code, memory: memory && typeof memory === 'object' ? memory : null };
}

module.exports = {
  SCHEMA,
  CAPABILITY_KEYS,
  buildMemoryReport,
  configureForHealth,
  configure,
  snapshot,
  withMemory,
  defaultStartedAt,
};
