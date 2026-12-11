'use strict';

// Automatic owner pairing — the Node wrapper around the `memda-presence` Secure Enclave helper.
//
// The Swift helper (bin/memda-presence.swift) owns a Secure Enclave ECDSA key whose USE needs Touch ID
// or the Mac login password. CTM never holds the private key: it stores the enclave-WRAPPED blob at
// `<dataDir>/presence/se-key.blob` (0600) and asks the helper for signatures. The ONLY test seam is
// `_deps` / the injected function options below — there is deliberately NO environment variable that
// points CTM at another helper binary (anti-goal "Do not add an env var that points CTM at
// another helper binary"); a source scan in tests/desktop-presence.test.js pins that.

const crypto = require('crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile: nodeExecFile } = require('node:child_process');

const flags = require('./env-flags');
const { getDataDir } = require('./data-dir');

const BUNDLE_NAME = 'MemdaPresence.app';
const EXEC_NAME = 'memda-presence';
const BUNDLE_ID = 'com.memda.presence';
const CF_BUNDLE_NAME = 'Memda';
// The helper SOURCE ships beside this module (`<pkg>/lib/../bin/memda-presence.swift`). It is read
// only to hash it for the rebuild stamp; the built binary is never committed.
const SOURCE_PATH = path.join(__dirname, '..', 'bin', 'memda-presence.swift');
const DEFAULT_SWIFTC = '/usr/bin/swiftc';
const SIG_TIMEOUT_MS = 60 * 1000;
const PROBE_TIMEOUT_MS = 10 * 1000;
const STATUS_TTL_MS = 10 * 60 * 1000;
const MAX_PAYLOAD_BYTES = 4096;
const MAX_REASON_CHARS = 200;

const PAYLOAD_VERSION = 'ctm-desktop-pairing-approve/v1';

let _deps = _defaultDeps();

function _defaultDeps() {
  return {
    execFile: _defaultExecFile,
    now: () => Date.now(),
    // The built-helper override tests inject so presenceSign/presencePublicKey never shell out to
    // swiftc. Production leaves it null and resolves the built bundle path through ensureHelper.
    helperPath: null,
  };
}

/** SPARSE merge: a caller hands only the seams it means to replace (tests). */
function configure(deps = {}) {
  if (deps && typeof deps === 'object') _deps = { ..._deps, ...deps };
  return _deps;
}

function _resetForTests() {
  _deps = _defaultDeps();
  _buildPromise = null;
  _statusCache = { at: 0, value: null };
}

function _nowMs() {
  return Number(_deps.now ? _deps.now() : Date.now());
}

/**
 * The production process runner. Resolves (never rejects) with `{ error, code, stdout, stderr, timedOut }`
 * so a caller can map a helper's exit code to a fixed `code` (cancelled/key_invalid/...) without a
 * try/catch around every call. `options.input` is written to the child's stdin and closed.
 */
function _defaultExecFile(file, args, options = {}) {
  return new Promise((resolve) => {
    const child = nodeExecFile(file, args, {
      timeout: options.timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const timedOut = !!(error && (error.killed === true || error.signal === 'SIGTERM') && options.timeoutMs);
      resolve({
        error: error || null,
        code: error && typeof error.code === 'number' ? error.code : (error ? 1 : 0),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        timedOut,
      });
    });
    try {
      if (options.input != null && child.stdin) child.stdin.end(options.input);
    } catch {
      // expected: the child already exited — its exit code / stdout is the outcome we report.
    }
  });
}

function _run(execFile, file, args, options = {}) {
  if (typeof execFile !== 'function') return Promise.resolve({ error: new Error('no_exec'), code: 1, stdout: '', stderr: '', timedOut: false });
  return Promise.resolve(execFile(file, args, options));
}

function _parseJson(text) {
  try {
    const value = JSON.parse(String(text || '').trim());
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** Is the presence path ON? Default ON; macOS only. One parser: lib/env-flags.js#boolFlag. */
function presenceEnabled(env) {
  if (process.platform !== 'darwin') return false;
  return flags.desktopPresenceEnabled(env);
}

/** Is the phone push fallback ON? Default ON. Same single parser. */
function pairingPushEnabled(env) {
  return flags.desktopPairingPushEnabled(env);
}

function _bundlesDir(options = {}) {
  if (options.bundlesDir) return String(options.bundlesDir);
  if (_deps.bundlesDir) return String(_deps.bundlesDir);
  return path.join(os.homedir(), '.memda', 'bundles');
}

function _keyPath(options = {}) {
  if (options.keyPath) return String(options.keyPath);
  if (_deps.keyPath) return String(_deps.keyPath);
  return path.join(getDataDir(), 'presence', 'se-key.blob');
}

function _helperPaths(options = {}) {
  const appDir = path.join(_bundlesDir(options), BUNDLE_NAME);
  return {
    appDir,
    execPath: path.join(appDir, 'Contents', 'MacOS', EXEC_NAME),
    plistPath: path.join(appDir, 'Contents', 'Info.plist'),
    stampPath: path.join(appDir, 'Contents', 'source.sha256'),
  };
}

const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${CF_BUNDLE_NAME}</string>
  <key>CFBundleDisplayName</key><string>${CF_BUNDLE_NAME}</string>
  <key>CFBundleIdentifier</key><string>${BUNDLE_ID}</string>
  <key>CFBundleExecutable</key><string>${EXEC_NAME}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSUIElement</key><true/>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
</dict>
</plist>
`;

let _buildPromise = null;
let _statusCache = { at: 0, value: null };

/**
 * Build (or reuse) the helper bundle. Rebuilds ONLY on a source-hash stamp mismatch, and the
 * build is serialised by an in-process promise so two concurrent callers run `swiftc` once.
 * Returns `{ ok:true, path }` or `{ ok:false, code:'not_darwin'|'swiftc_missing'|'build_failed' }`.
 */
function ensureHelper(options = {}) {
  if (process.platform !== 'darwin') return Promise.resolve({ ok: false, code: 'not_darwin' });
  if (_buildPromise) return _buildPromise;
  _buildPromise = _ensureHelperOnce(options).catch((error) => {
    // REPORT: a build fault is a fixed code, never a rejection that would escape as an unhandled reject.
    if (error && error.code) return { ok: false, code: error.code };
    return { ok: false, code: 'build_failed' };
  }).finally(() => {
    _buildPromise = null;
  });
  return _buildPromise;
}

async function _ensureHelperOnce(options = {}) {
  const execFile = options.execFile || _deps.execFile;
  const swiftc = options.swiftc || DEFAULT_SWIFTC;
  const { appDir, execPath, plistPath, stampPath } = _helperPaths(options);

  let source;
  try {
    source = fs.readFileSync(SOURCE_PATH);
  } catch {
    return { ok: false, code: 'build_failed' };
  }
  const digest = crypto.createHash('sha256').update(source).digest('hex');
  let stamp = '';
  try { stamp = String(fs.readFileSync(stampPath, 'utf8')).trim(); } catch { /* expected: no stamp yet — the helper has never been built here */ }
  if (stamp === digest && fs.existsSync(execPath)) return { ok: true, path: execPath };

  if (!fs.existsSync(swiftc)) return { ok: false, code: 'swiftc_missing' };

  try {
    fs.mkdirSync(path.dirname(execPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(plistPath, INFO_PLIST);
    const compiled = await _run(execFile, swiftc, ['-O', '-o', execPath, SOURCE_PATH], { timeoutMs: 120 * 1000 });
    if (compiled.error || !fs.existsSync(execPath)) return { ok: false, code: 'build_failed' };
    try { fs.chmodSync(execPath, 0o755); } catch { /* expected: chmod is best-effort — the bundle is signed right after */ }
    await _run(execFile, 'codesign', ['--force', '-s', '-', appDir], { timeoutMs: 30 * 1000 });
    fs.writeFileSync(stampPath, `${digest}\n`);
    return { ok: true, path: execPath };
  } catch {
    return { ok: false, code: 'build_failed' };
  }
}

/** The resolved helper binary path: the injected override (tests) or the built bundle (production). */
async function _resolveHelper(options = {}) {
  if (options.helperPath || _deps.helperPath) return { ok: true, path: String(options.helperPath || _deps.helperPath) };
  return ensureHelper(options);
}

/** The `probe` read, cached 10 min (`{ available, reason? }`). Never throws. */
async function presenceStatus(options = {}) {
  const at = _nowMs();
  if (_statusCache.value && (at - _statusCache.at) < STATUS_TTL_MS) return _statusCache.value;
  let value;
  try {
    const helper = await _resolveHelper(options);
    if (!helper.ok) {
      value = { available: false, reason: helper.code };
    } else {
      const r = await _run(options.execFile || _deps.execFile, helper.path, ['probe'], { timeoutMs: PROBE_TIMEOUT_MS });
      const json = _parseJson(r.stdout);
      if (json && json.ok === true && json.secure_enclave === true) {
        value = { available: true, owner_auth: json.owner_auth === true, biometry: json.biometry || 'none' };
      } else {
        value = { available: false, reason: 'probe_failed' };
      }
    }
  } catch {
    value = { available: false, reason: 'probe_failed' };
  }
  _statusCache = { at, value };
  return value;
}

/** `pubkey`: create the enclave key if missing; answer its SPKI DER + key id. Never shows UI. */
async function presencePublicKey(options = {}) {
  const helper = await _resolveHelper(options);
  if (!helper.ok) return { ok: false, code: helper.code };
  const r = await _run(options.execFile || _deps.execFile, helper.path, ['pubkey', '--key', _keyPath(options)], { timeoutMs: PROBE_TIMEOUT_MS });
  if (r.timedOut) return { ok: false, code: 'timeout' };
  const json = _parseJson(r.stdout);
  if (!json || json.ok !== true || !json.public_key) return { ok: false, code: (json && json.code) || 'pubkey_failed' };
  return { ok: true, public_key: String(json.public_key), key_id: String(json.key_id || presenceKeyIdFromSpki(json.public_key)) };
}

/**
 * `sign`: payload on stdin, one enclave signature. A timeout answers `{ok:false, code:'timeout'}`; a
 * cancelled sheet answers `{ok:false, code:'cancelled'}`.
 */
async function presenceSign(options = {}, deps = {}) {
  const d = { ...options, ...deps };
  const helper = await _resolveHelper(d);
  if (!helper.ok) return { ok: false, code: helper.code };
  const payload = String(d.payload == null ? '' : d.payload);
  if (Buffer.byteLength(payload, 'utf8') > MAX_PAYLOAD_BYTES) return { ok: false, code: 'payload_too_large' };
  const reason = String(d.reason || 'approve owner access').slice(0, MAX_REASON_CHARS);
  const r = await _run(d.execFile || _deps.execFile, helper.path, ['sign', '--key', _keyPath(d), '--reason', reason], {
    input: payload,
    timeoutMs: Number(d.timeoutMs || SIG_TIMEOUT_MS),
  });
  if (r.timedOut) return { ok: false, code: 'timeout' };
  const json = _parseJson(r.stdout);
  if (!json) return { ok: false, code: 'helper_bad_output' };
  if (json.ok !== true) return { ok: false, code: json.code || 'sign_failed' };
  return { ok: true, signature: String(json.signature || ''), key_id: String(json.key_id || '') };
}

/**
 * The exact signed bytes, SHARED by the page machine (which signs) and the coordinator (which
 * rebuilds them from its own row). Newline-joined, every field coordinator-owned.
 */
function buildPresencePayload(row, coordinatorId) {
  const r = row || {};
  return [
    PAYLOAD_VERSION,
    String(r.id || ''),
    String(r.code || ''),
    String(r.paired_via_instance_id || ''),
    String(coordinatorId || ''),
    String(r.created_at != null ? r.created_at : ''),
    String(r.expires_at != null ? r.expires_at : ''),
  ].join('\n');
}

/** `key_id` = first 32 hex chars of sha256(SPKI DER bytes). '' for an unparseable input. */
function presenceKeyIdFromSpki(spkiB64) {
  try {
    const der = Buffer.from(String(spkiB64 || ''), 'base64');
    if (!der.length) return '';
    return crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
  } catch {
    return '';
  }
}

/**
 * A create body's optional `presence_public_key` must parse as a prime256v1 SPKI DER and be ≤ 200
 * chars, else it is ignored (and the caller logs). Returns the normalized base64, or ''.
 */
function normalizePresencePublicKey(spkiB64) {
  const value = String(spkiB64 || '').trim();
  if (!value || value.length > 200) return '';
  try {
    const der = Buffer.from(value, 'base64');
    if (!der.length) return '';
    const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec') return '';
    if ((key.asymmetricKeyDetails || {}).namedCurve !== 'prime256v1') return '';
    return value;
  } catch {
    return '';
  }
}

/** The base64 SPKI DER of a public key, from any accepted shape (base64 string / pem-ish / buffer). */
function _spkiBuffer(publicKeySpkiB64) {
  return Buffer.from(String(publicKeySpkiB64 || ''), 'base64');
}

/**
 * Verify a helper signature against an enrolled prime256v1 SPKI public key. Pins `namedCurve ===
 * 'prime256v1'` so a key on another curve can never verify. Returns false on any malformed input.
 */
function verifyPresenceSignature({ publicKeySpkiB64, payload, signatureB64 } = {}) {
  try {
    const der = _spkiBuffer(publicKeySpkiB64);
    if (!der.length) return false;
    const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec') return false;
    const details = key.asymmetricKeyDetails || {};
    if (details.namedCurve !== 'prime256v1') return false;
    const signature = Buffer.from(String(signatureB64 || ''), 'base64');
    if (!signature.length) return false;
    return crypto.verify('sha256', Buffer.from(String(payload == null ? '' : payload), 'utf8'), { key, dsaEncoding: 'der' }, signature);
  } catch {
    return false;
  }
}

module.exports = {
  presenceEnabled,
  pairingPushEnabled,
  ensureHelper,
  presenceStatus,
  presencePublicKey,
  presenceSign,
  buildPresencePayload,
  verifyPresenceSignature,
  presenceKeyIdFromSpki,
  normalizePresencePublicKey,
  configure,
  _resetForTests,
  // Exported for the anti-env-seam source scan and the integration test's build path math.
  SOURCE_PATH,
  BUNDLE_NAME,
  BUNDLE_ID,
  EXEC_NAME,
};
