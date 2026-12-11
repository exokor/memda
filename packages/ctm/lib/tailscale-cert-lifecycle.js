'use strict';

const crypto = require('node:crypto');
const { execFile: execFileCb } = require('node:child_process');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const fsp = fs.promises;
// The one atomic-write implementation lives in the platform seam.
const { writeFileAtomic } = require('@memda/shared/platform/fs-replace.js');

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_RENEWAL_WINDOW_MS = 7 * DAY_MS;
const MAX_RENEWAL_WINDOW_MS = 30 * DAY_MS;
const BACKOFF_MS = [15 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000, 24 * 60 * 60 * 1000];
const inFlight = new Map();

function lifecycleDir(options = {}) {
  return options.lifecycleDir || path.join(options.configDir || process.cwd(), 'tailscale-certs');
}

function statePath(options = {}) {
  return path.join(lifecycleDir(options), 'recovery-state.json');
}

function nowMs(options = {}) {
  return typeof options.now === 'function' ? Number(options.now()) : Date.now();
}

function evaluateCertificateLifecycle(certificate, now = Date.now()) {
  const validFrom = Date.parse(certificate && (certificate.valid_from || certificate.validFrom) || '');
  const validTo = Date.parse(certificate && (certificate.valid_to || certificate.validTo) || '');
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || validTo <= validFrom) {
    return { state: 'invalid', renewal_due: false, renewal_window_ms: 0, valid_from_ms: validFrom, valid_to_ms: validTo };
  }
  const lifetime = validTo - validFrom;
  const renewalWindow = Math.min(MAX_RENEWAL_WINDOW_MS, Math.max(MIN_RENEWAL_WINDOW_MS, Math.floor(lifetime / 3)));
  const state = now < validFrom ? 'not_yet_valid' : (now >= validTo ? 'expired' : (validTo - now <= renewalWindow ? 'renewal_due' : 'ok'));
  return {
    state,
    renewal_due: state === 'renewal_due' || state === 'expired',
    renewal_window_ms: renewalWindow,
    valid_from_ms: validFrom,
    valid_to_ms: validTo,
    remaining_ms: validTo - now,
  };
}

async function isManagedCertificatePath(candidatePath, managedRoot) {
  if (!candidatePath || !managedRoot) return false;
  const root = path.resolve(managedRoot);
  const candidate = path.resolve(candidatePath);
  if (candidate === root || !candidate.startsWith(`${root}${path.sep}`)) return false;
  try {
    const stat = await fsp.lstat(candidate);
    if (stat.isSymbolicLink()) return false;
    const [realRoot, realCandidate] = await Promise.all([fsp.realpath(root), fsp.realpath(candidate)]);
    return realCandidate.startsWith(`${realRoot}${path.sep}`);
  } catch {
    return false;
  }
}

// Pre-listen bootstrap only: HTTPS must resolve the last atomic manifest before
// server creation, where the CommonJS entrypoint cannot await filesystem I/O.
function isManagedCertificatePathSync(candidatePath, managedRoot) {
  if (!candidatePath || !managedRoot) return false;
  const root = path.resolve(managedRoot);
  const candidate = path.resolve(candidatePath);
  if (candidate === root || !candidate.startsWith(`${root}${path.sep}`)) return false;
  try {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink()) return false;
    const realRoot = fs.realpathSync(root);
    const realCandidate = fs.realpathSync(candidate);
    return realCandidate.startsWith(`${realRoot}${path.sep}`);
  } catch {
    return false;
  }
}

function stableJitterMs(seed, maxMs) {
  const bound = Math.max(0, Math.floor(Number(maxMs) || 0));
  if (!bound) return 0;
  const digest = crypto.createHash('sha256').update(String(seed || '')).digest();
  return digest.readUInt32BE(0) % bound;
}

function defaultKeyMatches(x509, keyPem) {
  const privateKey = crypto.createPrivateKey(keyPem);
  const privatePublic = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const certificatePublic = x509.publicKey.export({ type: 'spki', format: 'der' });
  return Buffer.compare(privatePublic, certificatePublic) === 0;
}

async function validateCertificateCandidate(candidate, options = {}) {
  const certPath = candidate && candidate.cert_path;
  const keyPath = candidate && candidate.key_path;
  const dnsName = String(candidate && candidate.dns_name || '').replace(/\.$/, '');
  if (!certPath || !keyPath || !dnsName) throw new Error('Certificate, key, and hostname are required.');
  const [certPem, keyPem, keyStat] = await Promise.all([
    fsp.readFile(certPath),
    fsp.readFile(keyPath),
    fsp.stat(keyPath),
  ]);
  const keyMode = keyStat.mode & 0o777;
  if ((keyMode & 0o077) !== 0) throw new Error('Certificate private key permissions must not allow group or other access.');
  const x509 = typeof options.x509Factory === 'function'
    ? options.x509Factory(certPem)
    : new crypto.X509Certificate(certPem);
  if (!x509.checkHost(dnsName)) throw new Error('Certificate hostname does not match the Tailscale MagicDNS name.');
  const validFrom = x509.validFrom || x509.validFromDate;
  const validTo = x509.validTo || x509.validToDate;
  const lifecycle = evaluateCertificateLifecycle({ valid_from: validFrom, valid_to: validTo }, nowMs(options));
  if (options.allowInvalidValidity !== true && (lifecycle.state === 'invalid' || lifecycle.state === 'expired' || lifecycle.state === 'not_yet_valid')) {
    throw new Error(`Certificate validity is ${lifecycle.state}.`);
  }
  const keyMatches = typeof options.keyMatches === 'function'
    ? options.keyMatches(x509, keyPem)
    : defaultKeyMatches(x509, keyPem);
  if (!keyMatches) throw new Error('Certificate does not match its private key.');
  return {
    cert_path: certPath,
    key_path: keyPath,
    dns_name: dnsName,
    fingerprint: x509.fingerprint256 || x509.fingerprint || '',
    valid_from: new Date(Date.parse(validFrom)).toISOString(),
    valid_to: new Date(Date.parse(validTo)).toISOString(),
    ...lifecycle,
  };
}

async function inspectTailscaleCertificate(options = {}) {
  const setup = options.setup || {};
  const active = await resolveActiveTailscaleCertificatePaths(options);
  const certPath = active && active.cert_path || setup.cert_path || '';
  const keyPath = active && active.key_path || setup.key_path || '';
  const root = lifecycleDir(options);
  if (!await isManagedCertificatePath(certPath, root) || !await isManagedCertificatePath(keyPath, root)) {
    return { state: 'unmanaged', managed: false, renewal_due: false, cert_path: certPath, key_path: keyPath };
  }
  try {
    const validate = options.validateCandidate || validateCertificateCandidate;
    const evidence = await validate(
      { cert_path: certPath, key_path: keyPath, dns_name: setup.dns_name || options.dnsName },
      { ...options, allowInvalidValidity: true }
    );
    const lifecycle = evaluateCertificateLifecycle(evidence, nowMs(options));
    return { ...evidence, ...lifecycle, managed: true, cert_path: certPath, key_path: keyPath };
  } catch (err) {
    return {
      state: 'invalid',
      managed: true,
      renewal_due: false,
      cert_path: certPath,
      key_path: keyPath,
      error: String(err && err.message || err).slice(0, 500),
    };
  }
}

async function loadTailscaleCertificateState(options = {}) {
  try {
    return JSON.parse(await fsp.readFile(statePath(options), 'utf8'));
  } catch {
    return { version: 1, consecutive_failures: 0, attempts: [] };
  }
}

async function atomicWriteFile(filePath, data, options = {}) {
  await writeFileAtomic(filePath, data, { mode: options.mode });
}

async function writeState(state, options = {}) {
  const dir = lifecycleDir(options);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await atomicWriteFile(statePath(options), `${JSON.stringify({ version: 1, ...state }, null, 2)}\n`, { mode: 0o600 });
}

function defaultExecFile(file, args, execOptions = {}) {
  return new Promise((resolve, reject) => {
    execFileCb(file, args, execOptions, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function issueTailscaleCertificateCandidate(options = {}) {
  const dnsName = String(options.dnsName || options.dns_name || '').trim().replace(/\.$/, '');
  if (!/^[a-z0-9.-]+\.ts\.net$/i.test(dnsName) && !options.allowTestDnsName) {
    if (!/\.tail\.test$/i.test(dnsName)) throw new Error('A valid Tailscale MagicDNS name is required.');
  }
  const root = lifecycleDir(options);
  const generationId = options.generationId || `${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
  const generationDir = path.join(root, 'generations', generationId);
  await fsp.mkdir(generationDir, { recursive: true, mode: 0o700 });
  await fsp.chmod(generationDir, 0o700);
  const certPath = path.join(generationDir, 'tls.crt');
  const keyPath = path.join(generationDir, 'tls.key');
  const execFile = options.execFile || defaultExecFile;
  await execFile('tailscale', ['cert', '--cert-file', certPath, '--key-file', keyPath, dnsName], {
    encoding: 'utf8',
    timeout: Number(options.issueTimeoutMs) || 120000,
    maxBuffer: 512 * 1024,
  });
  await fsp.chmod(keyPath, 0o600);
  const validate = options.validateCandidate || validateCertificateCandidate;
  const evidence = await validate({ cert_path: certPath, key_path: keyPath, dns_name: dnsName }, options);
  return { ...evidence, cert_path: certPath, key_path: keyPath, dns_name: dnsName, generation_id: generationId };
}

function manifestPath(options = {}) {
  return path.join(lifecycleDir(options), 'active.json');
}

async function readManifest(options = {}) {
  try { return JSON.parse(await fsp.readFile(manifestPath(options), 'utf8')); } catch { return null; }
}

async function writeManifest(manifest, options = {}) {
  await fsp.mkdir(lifecycleDir(options), { recursive: true, mode: 0o700 });
  await atomicWriteFile(manifestPath(options), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}

async function resolveActiveTailscaleCertificatePaths(options = {}) {
  const manifest = await readManifest(options);
  const active = manifest && manifest.active;
  if (!active) return null;
  const root = lifecycleDir(options);
  if (!await isManagedCertificatePath(active.cert_path, root) || !await isManagedCertificatePath(active.key_path, root)) return null;
  return {
    cert_path: active.cert_path,
    key_path: active.key_path,
    fingerprint: active.fingerprint || '',
    valid_to: active.valid_to || '',
    previous: manifest.previous || null,
  };
}

function resolveActiveTailscaleCertificatePathsSync(options = {}) {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath(options), 'utf8')); } catch { return null; }
  const active = manifest && manifest.active;
  if (!active) return null;
  const root = lifecycleDir(options);
  if (!isManagedCertificatePathSync(active.cert_path, root) || !isManagedCertificatePathSync(active.key_path, root)) return null;
  return { ...active, previous: manifest.previous || null };
}

async function activateTailscaleCertificateCandidate(candidate, options = {}) {
  const root = lifecycleDir(options);
  if (!await isManagedCertificatePath(candidate.cert_path, root) || !await isManagedCertificatePath(candidate.key_path, root)) {
    throw new Error('Candidate certificate paths are outside the CTM-managed root.');
  }
  const oldManifest = await readManifest(options);
  const active = {
    cert_path: candidate.cert_path,
    key_path: candidate.key_path,
    fingerprint: candidate.fingerprint || '',
    valid_to: candidate.valid_to || '',
    activated_at: new Date(nowMs(options)).toISOString(),
  };
  await writeManifest({ version: 1, active, previous: oldManifest && oldManifest.active || null }, options);
  return {
    ...candidate,
    activated: true,
    previous: oldManifest && oldManifest.active || null,
    rollback: async () => {
      if (oldManifest) await writeManifest(oldManifest, options);
      else await writeManifest({ version: 1, active: null, previous: null }, options);
    },
  };
}

function reloadSecureListeners(listeners, tlsOptions) {
  let count = 0;
  for (const listener of listeners || []) {
    if (!listener || listener.secure !== true || typeof listener.server?.setSecureContext !== 'function') continue;
    listener.server.setSecureContext(tlsOptions);
    count += 1;
  }
  return { ok: true, listener_count: count };
}

function strictTailscaleTlsProbe(target, options = {}) {
  const dnsName = String(target && target.dns_name || '').replace(/\.$/, '');
  const expectedFingerprint = String(target && target.fingerprint || '').toUpperCase();
  const request = options.request || https.request;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = request({
      hostname: dnsName,
      servername: dnsName,
      port: Number(target && target.port) || 3456,
      path: '/m/',
      method: 'HEAD',
      rejectUnauthorized: true,
      agent: false,
      timeout: Number(options.timeoutMs) || 6000,
    }, (res) => {
      const peer = res.socket && typeof res.socket.getPeerCertificate === 'function'
        ? res.socket.getPeerCertificate()
        : null;
      const fingerprint = String(peer && (peer.fingerprint256 || peer.fingerprint) || '').toUpperCase();
      if (typeof res.resume === 'function') res.resume();
      if (expectedFingerprint && fingerprint !== expectedFingerprint) {
        finish({ ok: false, error_code: 'fingerprint_mismatch', fingerprint, status: Number(res.statusCode) || 0 });
        return;
      }
      const status = Number(res.statusCode) || 0;
      finish(status >= 200 && status < 300
        ? { ok: true, fingerprint, status }
        : { ok: false, error_code: 'http_probe_failed', fingerprint, status });
    });
    req.on('timeout', () => {
      if (typeof req.destroy === 'function') req.destroy(new Error('TLS probe timed out.'));
      finish({ ok: false, error_code: 'probe_timeout' });
    });
    req.on('error', (err) => finish({ ok: false, error_code: 'tls_probe_failed', error: String(err && err.message || err).slice(0, 300) }));
    req.end();
  });
}

function appendAttempt(state, attempt) {
  return [...(Array.isArray(state.attempts) ? state.attempts : []), attempt].slice(-20);
}

async function runRecovery(request, options) {
  const now = nowMs(options);
  const state = await loadTailscaleCertificateState(options);
  const force = request && request.force === true;
  const nextAttemptMs = Date.parse(state.next_attempt_at || '');
  if (!force && Number.isFinite(nextAttemptMs) && now < nextAttemptMs) {
    return { ok: false, skipped: true, reason: 'backoff', next_attempt_at: state.next_attempt_at };
  }

  const inspect = options.inspect;
  if (typeof inspect !== 'function') {
    return { ok: false, error_code: 'inspect_unavailable', error: 'Tailscale certificate inspection is unavailable.' };
  }
  const evidence = await inspect(options);
  if (evidence.managed !== true) {
    return { ok: false, skipped: true, reason: 'unmanaged_certificate', evidence };
  }
  const mustRecover = evidence.renewal_due === true
    || ['expired', 'invalid', 'not_yet_valid'].includes(evidence.state);
  if (!force && !mustRecover) {
    const probe = typeof options.probe === 'function'
      ? await options.probe(evidence, options)
      : { ok: false, error_code: 'probe_unavailable' };
    const checkedAt = new Date(nowMs(options)).toISOString();
    const lastProbe = {
      at: checkedAt,
      ok: probe && probe.ok === true,
      fingerprint: probe && probe.fingerprint || '',
      status: Number(probe && probe.status) || 0,
      error_code: probe && probe.error_code || '',
    };
    await writeState({ ...state, last_probe: lastProbe }, options);
    if (!lastProbe.ok) {
      return { ok: false, skipped: true, reason: 'public_probe_failed', evidence, probe: lastProbe };
    }
    if (evidence.fingerprint && lastProbe.fingerprint
      && String(evidence.fingerprint).toUpperCase() !== String(lastProbe.fingerprint).toUpperCase()) {
      return { ok: false, skipped: true, reason: 'fingerprint_mismatch', evidence, probe: lastProbe };
    }
    return { ok: true, skipped: true, reason: 'healthy', evidence, probe: lastProbe };
  }

  const startedAt = new Date(now).toISOString();
  let activated = null;
  try {
    if (typeof options.issue !== 'function') throw new Error('Certificate issuer is unavailable.');
    const candidate = await options.issue(options);
    activated = typeof options.activate === 'function' ? await options.activate(candidate, options) : candidate;
    const probe = typeof options.probe === 'function' ? await options.probe(activated, options) : { ok: true, fingerprint: activated.fingerprint };
    if (!probe || probe.ok !== true) throw new Error(probe && probe.error || 'Strict served-certificate probe failed.');
    if (candidate.fingerprint && probe.fingerprint
      && String(candidate.fingerprint).toUpperCase() !== String(probe.fingerprint).toUpperCase()) {
      throw new Error('Served certificate fingerprint does not match the activated candidate.');
    }
    const success = {
      at: new Date(nowMs(options)).toISOString(),
      reason: request && request.reason || 'manual',
      fingerprint: candidate.fingerprint || probe.fingerprint || '',
      valid_to: candidate.valid_to || '',
    };
    await writeState({
      ...state,
      consecutive_failures: 0,
      next_attempt_at: '',
      last_success: success,
      last_probe: {
        at: new Date(nowMs(options)).toISOString(),
        ok: true,
        fingerprint: probe.fingerprint || success.fingerprint,
        status: Number(probe.status) || 0,
        error_code: '',
      },
      attempts: appendAttempt(state, { started_at: startedAt, outcome: 'success', reason: success.reason }),
    }, options);
    return { ok: true, recovered: true, fingerprint: success.fingerprint, valid_to: success.valid_to, probe };
  } catch (err) {
    if (activated && typeof activated.rollback === 'function') {
      try { await activated.rollback(); } catch (rollbackError) {
        options.logger?.warn?.(`[tailscale-cert] activation rollback failed: ${rollbackError.message}`);
      }
    }
    const failures = Math.max(0, Number(state.consecutive_failures) || 0) + 1;
    const delay = BACKOFF_MS[Math.min(failures - 1, BACKOFF_MS.length - 1)];
    const nextAttemptAt = new Date(now + delay).toISOString();
    const error = String(err && err.message || err || 'Certificate issuance failed.').slice(0, 500);
    await writeState({
      ...state,
      consecutive_failures: failures,
      next_attempt_at: nextAttemptAt,
      last_error: { at: new Date(now).toISOString(), code: 'issuance_failed', message: error },
      attempts: appendAttempt(state, { started_at: startedAt, outcome: 'failure', error_code: 'issuance_failed' }),
    }, options);
    return { ok: false, recovered: false, error_code: 'issuance_failed', error, next_attempt_at: nextAttemptAt };
  }
}

function recoverTailscaleCertificate(request = {}, options = {}) {
  const key = statePath(options);
  const active = inFlight.get(key);
  if (active) return active;
  const promise = runRecovery(request, options).finally(() => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}

module.exports = {
  evaluateCertificateLifecycle,
  isManagedCertificatePath,
  isManagedCertificatePathSync,
  stableJitterMs,
  loadTailscaleCertificateState,
  recoverTailscaleCertificate,
  issueTailscaleCertificateCandidate,
  activateTailscaleCertificateCandidate,
  resolveActiveTailscaleCertificatePaths,
  resolveActiveTailscaleCertificatePathsSync,
  reloadSecureListeners,
  validateCertificateCandidate,
  inspectTailscaleCertificate,
  strictTailscaleTlsProbe,
};
