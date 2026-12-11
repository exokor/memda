'use strict';

// The durable identity of a
// LIVE model proxy, and the four paths it lives on. The supervisor binds the child's stdout/stderr to
// proxyLogPath() (the proxy never writes into a CTM-owned pipe -- an orphaned child dies on
// its second write with EPIPE); the child publishes instance.json after listen and removes it on an
// explicit stop; CTM writes the per-spawn admin secret BEFORE the spawn, so a CTM that dies between the
// spawn and its own exit still leaves a readable secret for the next boot -- which is also the CTM that
// adopts the survivor. Both processes must agree on these paths byte-for-byte, so they are
// defined once, here.
//
// Publications are atomic in the shape lib/host-registry.js uses (a nonce-scoped tmp file created with
// flag 'wx' and mode 0600, renamed over the final path), and the directory is 0700 -- the same tree the
// native mTLS authority already lives in. The same 0600 secret authenticates loopback admin calls only;
// nothing here is a transport credential.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { computeClosure } = require('../host-closure-hash');

// lib/host-closure-hash.js resolves its own default repo root from ITS __dirname (packages/ctm/lib
// -> the repo root). This module sits one level deeper, so the same root is re-stated explicitly: the
// file list the PROXY hashes and the file list CTM hashes from disk must name the same files.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

const RECORD_VERSION = 1;
const PROXY_PROTOCOL = 'proxy-v1';
const PROXY_FLOOR_VERSION = 0;
const PROXY_SCRIPT_NAME = 'oauth-proxy.js';
// One generation of log is kept. The cap is sized for many weeks of request lines.
// The rotation is a rename, not a truncation, so the previous generation stays readable.
const LOG_ROTATE_BYTES = 64 * 1024 * 1024;
const LOG_ROTATE_SUFFIX = '.1';
const PS_TIMEOUT_MS = 2000;

function proxyDir(dataDir) {
  return path.join(dataDir, 'oauth-proxy');
}

function instanceRecordPath(dataDir) {
  return path.join(proxyDir(dataDir), 'instance.json');
}

function adminSecretPath(dataDir) {
  return path.join(proxyDir(dataDir), 'admin-secret');
}

function proxyLogPath(dataDir) {
  return path.join(proxyDir(dataDir), 'oauth-proxy.log');
}

// 0700, created on demand. Synchronous because the spawn-time log descriptor below needs the directory to
// exist before the child does; one call per spawn and one per publication, never a request path.
function ensureProxyDir(dataDir) {
  const dir = proxyDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function _writeAtomic0600Sync(target, text) {
  const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, target);
  return target;
}

function _unlinkQuiet(target) {
  try {
    fs.unlinkSync(target);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    // REPORT: a file that cannot be removed is stale truth on disk; the caller's decision still stands.
    process.stderr.write(`[model-proxy] record not removed: ${path.basename(target)} ${(err && err.code) || 'unknown'}\n`);
    return false;
  }
}

/**
 * The record the proxy publishes after listen. Written before the first request is answered, so
 * a CTM that restarts immediately afterwards still finds the exact identity of what is listening.
 * @returns {object} the record written
 */
function writeInstanceRecord({ dataDir, record }) {
  ensureProxyDir(dataDir);
  _writeAtomic0600Sync(instanceRecordPath(dataDir), `${JSON.stringify(record)}\n`);
  return record;
}

/**
 * Compute this process's loaded-code hash ONCE, publish the record, and hand the same two
 * fields to the accounting the /_health answer reports from -- so identity and the published record can
 * never describe different code. A handoff successor publishes `generation: n+1` and the
 * predecessor it took over from, so the record names the LIVE socket owner and who handed it over.
 */
function publishInstanceRecord({ dataDir, port, nativePort = null, accounting = null, generation = 1, predecessorPid = null }) {
  const { closureHash, closureFiles } = computeClosure({ repoRoot: REPO_ROOT });
  const record = writeInstanceRecord({
    dataDir,
    record: {
      v: RECORD_VERSION,
      pid: process.pid,
      port,
      nativePort,
      protocol: PROXY_PROTOCOL,
      floorVersion: PROXY_FLOOR_VERSION,
      closureHash,
      closureFiles,
      generation,
      predecessorPid,
      startedAt: new Date().toISOString(),
      draining: false,
    },
  });
  if (accounting && typeof accounting.setIdentity === 'function') {
    accounting.setIdentity({ closureHash, closureFiles, generation, draining: false });
  }
  return record;
}

/**
 * Step 2: rewrite the published record in place with one patch (today: `draining`). Written
 * BEFORE the successor is spawned, so a predecessor that dies mid-handoff leaves a truthful record --
 * and rewritten with `draining:false` on any abort, because the predecessor kept serving.
 * @returns {object|null} the rewritten record, or null when this process published none
 */
function updateInstanceRecord({ dataDir, patch }) {
  const current = readInstanceRecord({ dataDir });
  if (!current) return null;
  return writeInstanceRecord({ dataDir, record: { ...current, ...patch } });
}

/**
 * @returns {object|null} the published record, or null when there is none. A truncated, hand-edited or
 * unusable record is reported as absent AND removed: writes are atomic via rename, so it can only be
 * leftover garbage, and leaving it behind would make the next boot re-read the same lie.
 */
function readInstanceRecord({ dataDir }) {
  let raw;
  try {
    raw = fs.readFileSync(instanceRecordPath(dataDir), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null; // expected: no proxy has published one
    throw err;
  }
  try {
    const record = JSON.parse(raw);
    if (record && typeof record === 'object' && Number.isSafeInteger(record.pid) && record.pid > 0) return record;
  } catch {
    // expected: an unparseable record is not evidence -- fall through and remove it
  }
  // Say so, BEFORE the unlink. Until now this was the one record removal with no
  // line anywhere, so a record that vanished left no trace
  // in CTM's journal -- the next boot only saw `record_missing`.
  console.error(`[proxy-instance-record] unparseable record unlinked path=${instanceRecordPath(dataDir)} bytes=${Buffer.byteLength(raw)}`);
  unlinkInstanceRecord({ dataDir });
  return null;
}

function unlinkInstanceRecord({ dataDir }) {
  return _unlinkQuiet(instanceRecordPath(dataDir));
}

/** Written before each fresh spawn, read back when CTM adopts a proxy it did not spawn. */
function writeAdminSecret({ dataDir, secret }) {
  ensureProxyDir(dataDir);
  _writeAtomic0600Sync(adminSecretPath(dataDir), `${String(secret)}\n`);
  return secret;
}

/** @returns {string|null} the current secret, or null when there is none to authenticate with. */
function readAdminSecret({ dataDir }) {
  let raw;
  try {
    raw = fs.readFileSync(adminSecretPath(dataDir), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null; // expected: this CTM never spawned a proxy here
    throw err;
  }
  const secret = raw.trim();
  return secret || null;
}

// The secret files are the OTHER half of the proxy's on-disk identity, and their
// REMOVAL was silent -- so a boot that found the record naming a different, short-lived pid on another
// port and then `proxy record rejected: admin_secret_missing` could not be attributed: nothing
// anywhere said the admin secret had been deleted, or by which pid. A removal that actually happened is
// named, with the path and the pid that did it; a file that was already gone logs nothing (the ENOENT case
// is not a removal). Failures keep their own `[model-proxy] record not removed` line from _unlinkQuiet.
function _unlinkSecretLogged(target, label) {
  const removed = _unlinkQuiet(target);
  if (removed) console.error(`[proxy-instance-record] ${label} unlinked path=${target} pid=${process.pid}`);
  return removed;
}

function unlinkAdminSecret({ dataDir }) {
  return _unlinkSecretLogged(adminSecretPath(dataDir), 'admin secret');
}

// ── the LEGACY caller secret ─────────────────────────────────────────────────────
// The admin secret above authenticates CTM -> proxy on `/_admin/...`. This one authenticates the
// legacy OAuth relay's callers (Memda's oauth_proxy provider) -> proxy on the passthrough lane, so
// that a local process -- or a browser page via DNS rebinding -- can no longer have the user's OAuth
// Bearer attached to its request. It is generated per FRESH spawn, next to the admin secret, written
// 0600 before the child exists, and handed to the child on stdin. An ADOPTED proxy keeps the secret
// it was spawned with (no rotation on adoption); only a fresh spawn rotates it, atomically.
function clientSecretPath(dataDir) {
  return path.join(proxyDir(dataDir), 'client-secret');
}

/** Written before each fresh spawn, read per request by every legacy client. */
function writeClientSecret({ dataDir, secret }) {
  ensureProxyDir(dataDir);
  _writeAtomic0600Sync(clientSecretPath(dataDir), `${String(secret)}\n`);
  return secret;
}

/** @returns {string|null} the current client secret, or null when there is none to authenticate with. */
function readClientSecret({ dataDir }) {
  let raw;
  try {
    raw = fs.readFileSync(clientSecretPath(dataDir), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null; // expected: this CTM never spawned a proxy here
    throw err;
  }
  const secret = raw.trim();
  return secret || null;
}

/**
 * Upgrade path: a proxy spawned by a build without the client secret is adopted as
 * `upgrade-pending` and handed off to a successor from disk. Its handoff message carries no client
 * secret and no secret file exists, so the supervisor calls this BEFORE the handoff: an existing file is
 * kept (never rotated on adoption); a missing one is created (32 random bytes, 0600, atomic). The
 * successor then reads it from disk (proxy-cli.js), and every legacy client reads the same file. A
 * refused handoff leaves the old proxy serving, which ignores the header, so clients keep working.
 */
function ensureClientSecret({ dataDir }) {
  const existing = readClientSecret({ dataDir });
  if (existing) return existing;
  return writeClientSecret({ dataDir, secret: crypto.randomBytes(32).toString('hex') });
}

function unlinkClientSecret({ dataDir }) {
  return _unlinkSecretLogged(clientSecretPath(dataDir), 'client secret');
}

/**
 * Both per-spawn secrets are ONE lifecycle unit: a proxy is spawned with a pair, and an explicit stop
 * removes the pair (the same `endOwned` custody rule stop() applies to the record). Writing/removing
 * them through one call is what keeps that pair from drifting apart as more per-spawn material is
 * added.
 */
function writeInstanceSecrets({ dataDir, adminSecret, clientSecret }) {
  writeAdminSecret({ dataDir, secret: adminSecret });
  writeClientSecret({ dataDir, secret: clientSecret });
  return { adminSecret, clientSecret };
}

function unlinkInstanceSecrets({ dataDir }) {
  unlinkAdminSecret({ dataDir });
  unlinkClientSecret({ dataDir });
}

/**
 * The descriptor the child's stdout and stderr are bound to. One synchronous open per spawn
 * (never a request path), rotating one generation at 64 MiB first: every proxy generation passes through
 * this spawn, including the handoff successor, so this is the one place rotation has to happen.
 */
function openProxyLogFd(dataDir) {
  ensureProxyDir(dataDir);
  const target = proxyLogPath(dataDir);
  const fd = fs.openSync(target, 'a');
  if (fs.fstatSync(fd).size <= LOG_ROTATE_BYTES) return fd;
  fs.closeSync(fd);
  fs.renameSync(target, `${target}${LOG_ROTATE_SUFFIX}`);
  return fs.openSync(target, 'a');
}

/** The supervisor's own copy of the descriptor; the child holds its own. */
function closeProxyLogFd(fd) {
  try {
    fs.closeSync(fd);
  } catch (err) {
    // expected: a descriptor that is already closed costs nothing -- the child has its own copy
    void err;
  }
}

/**
 * The ps probe that decides whether a pid is a live proxy, REPORTING why it
 * came out the way it did. The old boolean swallowed a ps timeout into `false`, which is
 * indistinguishable from "a real process that is not the proxy" -- exactly the ambiguity that once left
 * a lost `instance.json` unanswerable (a boot-load ps timeout under PS_TIMEOUT_MS reads as
 * "not a proxy", so the record is reaped and a second proxy spawned over a healthy one).
 * @returns {{isProxy:boolean, command:string|null, psMs:number, error:string|null}} `error` is the
 *   ps failure code (`err.code || 'nonzero_exit'`) or null; `command` is the trimmed ps output.
 */
function probeProxyProcess(pid, { execFileImpl = null, timeoutMs = PS_TIMEOUT_MS } = {}) {
  if (!Number.isSafeInteger(pid) || pid < 1) return { isProxy: false, command: null, psMs: 0, error: 'invalid_pid' };
  const startedAt = Date.now();
  try {
    // The literal execFileSync call stays visible to main-thread-lint; `execFileImpl` is a test-only override.
    const psArgs = ['-o', 'command=', '-p', String(pid)];
    const out = execFileImpl ? execFileImpl('ps', psArgs, { encoding: 'utf8', timeout: timeoutMs })
      : execFileSync('ps', psArgs, { encoding: 'utf8', timeout: timeoutMs });
    const command = String(out).trim();
    return { isProxy: command.includes(PROXY_SCRIPT_NAME), command, psMs: Date.now() - startedAt, error: null };
  } catch (err) {
    // expected: ps exits non-zero for a pid that is gone, and a failed probe is never a proxy
    return { isProxy: false, command: null, psMs: Date.now() - startedAt, error: (err && err.code) || 'nonzero_exit' };
  }
}

/** Is this pid a live proxy? `ps` is the authority -- a recycled pid must never be signalled. */
function isProxyProcess(pid) {
  return probeProxyProcess(pid).isProxy;
}

/**
 * Is this pid THE PROXY OF THIS
 * CHECKOUT? `isProxyProcess` only asks whether the command mentions the script NAME, which any other
 * checkout's (or a tmp fixture's) `oauth-proxy.js` does too. The adoption authority needs the absolute
 * path this process would spawn, resolved against this module's own __dirname -- a pid that fails this
 * is a foreign holder and is never signalled or adopted.
 */
function isCheckoutProxy(pid, proxyScript, opts) {
  const { command } = probeProxyProcess(pid, opts);
  return typeof command === 'string' && command.includes(path.resolve(proxyScript));
}

/** Step 1: `process.kill(pid, 0)` -- EPERM means alive but not ours, which is still alive. */
function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

module.exports = {
  RECORD_VERSION,
  PROXY_PROTOCOL,
  PROXY_FLOOR_VERSION,
  LOG_ROTATE_BYTES,
  proxyDir,
  instanceRecordPath,
  adminSecretPath,
  proxyLogPath,
  ensureProxyDir,
  publishInstanceRecord,
  updateInstanceRecord,
  writeInstanceRecord,
  readInstanceRecord,
  unlinkInstanceRecord,
  writeAdminSecret,
  readAdminSecret,
  unlinkAdminSecret,
  clientSecretPath,
  writeClientSecret,
  readClientSecret,
  ensureClientSecret,
  unlinkClientSecret,
  writeInstanceSecrets,
  unlinkInstanceSecrets,
  openProxyLogFd,
  closeProxyLogFd,
  probeProxyProcess,
  isProxyProcess,
  isCheckoutProxy,
  isProcessAlive,
};
