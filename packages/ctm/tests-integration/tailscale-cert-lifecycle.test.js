'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');

const {
  evaluateCertificateLifecycle,
  isManagedCertificatePath,
  stableJitterMs,
  recoverTailscaleCertificate,
  loadTailscaleCertificateState,
  issueTailscaleCertificateCandidate,
  activateTailscaleCertificateCandidate,
  resolveActiveTailscaleCertificatePaths,
  reloadSecureListeners,
  validateCertificateCandidate,
  inspectTailscaleCertificate,
  strictTailscaleTlsProbe,
} = require('../lib/tailscale-cert-lifecycle');

const DAY = 24 * 60 * 60 * 1000;

test('certificate renewal window is one-third of lifetime, bounded to 7–30 days', () => {
  const now = Date.parse('2026-08-13T00:00:00Z');
  const lifecycle90 = evaluateCertificateLifecycle({
    valid_from: new Date(now - 40 * DAY).toISOString(),
    valid_to: new Date(now + 50 * DAY).toISOString(),
  }, now);
  assert.equal(lifecycle90.renewal_window_ms, 30 * DAY);
  assert.equal(lifecycle90.renewal_due, false);

  const lifecycle45 = evaluateCertificateLifecycle({
    valid_from: new Date(now - 31 * DAY).toISOString(),
    valid_to: new Date(now + 14 * DAY).toISOString(),
  }, now);
  assert.equal(lifecycle45.renewal_window_ms, 15 * DAY);
  assert.equal(lifecycle45.renewal_due, true);

  const lifecycle10 = evaluateCertificateLifecycle({
    valid_from: new Date(now - 4 * DAY).toISOString(),
    valid_to: new Date(now + 6 * DAY).toISOString(),
  }, now);
  assert.equal(lifecycle10.renewal_window_ms, 7 * DAY);
  assert.equal(lifecycle10.renewal_due, true);
});

test('certificate lifecycle fails closed for expired, not-yet-valid, and malformed evidence', () => {
  const now = Date.parse('2026-08-13T00:00:00Z');
  assert.equal(evaluateCertificateLifecycle({ valid_from: '2026-01-01', valid_to: '2026-08-12' }, now).state, 'expired');
  assert.equal(evaluateCertificateLifecycle({ valid_from: '2026-08-14', valid_to: '2026-10-01' }, now).state, 'not_yet_valid');
  assert.equal(evaluateCertificateLifecycle({ valid_from: 'garbage', valid_to: '' }, now).state, 'invalid');
});

test('managed certificate ownership rejects outside paths and symlinks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tailcert-owned-test-'));
  const root = path.join(tmp, 'managed');
  const generation = path.join(root, 'generations', 'g1');
  fs.mkdirSync(generation, { recursive: true });
  const cert = path.join(generation, 'tls.crt');
  fs.writeFileSync(cert, 'test');
  const outside = path.join(tmp, 'outside.crt');
  fs.writeFileSync(outside, 'test');
  const link = path.join(generation, 'link.crt');
  fs.symlinkSync(outside, link);

  assert.equal(await isManagedCertificatePath(cert, root), true);
  assert.equal(await isManagedCertificatePath(outside, root), false);
  assert.equal(await isManagedCertificatePath(link, root), false);
});

test('stable jitter is deterministic and bounded', () => {
  assert.equal(stableJitterMs('install-a', 60_000), stableJitterMs('install-a', 60_000));
  assert.ok(stableJitterMs('install-a', 60_000) >= 0);
  assert.ok(stableJitterMs('install-a', 60_000) < 60_000);
});

test('certificate recovery is single-flight and persists successful activation evidence', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tailcert-recover-test-'));
  let issues = 0;
  let release;
  const issued = new Promise((resolve) => { release = resolve; });
  const options = {
    configDir: tmp,
    dnsName: 'example.tail.test',
    inspect: async () => ({ state: 'expired', renewal_due: true, managed: true }),
    issue: async () => { issues += 1; await issued; return { fingerprint: 'new-fingerprint', valid_to: '2026-11-01T00:00:00Z' }; },
    activate: async (candidate) => ({ ...candidate, activated: true }),
    probe: async () => ({ ok: true, fingerprint: 'new-fingerprint' }),
  };
  const first = recoverTailscaleCertificate({ reason: 'watchdog' }, options);
  const second = recoverTailscaleCertificate({ reason: 'health' }, options);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(issues, 1);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(a.fingerprint, 'new-fingerprint');
  assert.equal((await loadTailscaleCertificateState(options)).last_success.fingerprint, 'new-fingerprint');
});

test('certificate recovery persists exponential backoff after failure', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tailcert-backoff-test-'));
  const options = {
    configDir: tmp,
    dnsName: 'example.tail.test',
    inspect: async () => ({ state: 'expired', renewal_due: true, managed: true }),
    issue: async () => { throw new Error('certificate authority unavailable'); },
    now: () => Date.parse('2026-08-13T00:00:00Z'),
  };
  const failed = await recoverTailscaleCertificate({ reason: 'watchdog' }, options);
  assert.equal(failed.ok, false);
  assert.equal(failed.error_code, 'issuance_failed');
  assert.equal(failed.next_attempt_at, '2026-08-13T00:15:00.000Z');
  const skipped = await recoverTailscaleCertificate({ reason: 'watchdog' }, options);
  assert.equal(skipped.reason, 'backoff');
});

test('healthy certificate checks still prove and persist the served TLS path', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tailcert-healthy-probe-test-'));
  const options = {
    configDir: tmp,
    inspect: async () => ({ state: 'ok', renewal_due: false, managed: true, fingerprint: 'healthy-fingerprint' }),
    probe: async () => ({ ok: true, fingerprint: 'healthy-fingerprint', status: 200 }),
  };
  const result = await recoverTailscaleCertificate({ reason: 'startup' }, options);
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'healthy');
  assert.equal(result.probe.ok, true);
  assert.equal((await loadTailscaleCertificateState(options)).last_probe.fingerprint, 'healthy-fingerprint');
});

test('invalid and not-yet-valid managed certificates enter recovery instead of the healthy probe path', async () => {
  for (const state of ['invalid', 'not_yet_valid']) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-tailcert-${state}-`));
    let issueCalls = 0;
    const result = await recoverTailscaleCertificate({ reason: 'watchdog' }, {
      configDir: tmp,
      inspect: async () => ({ managed: true, state, renewal_due: false }),
      issue: async () => { issueCalls += 1; return { fingerprint: 'AA:BB', valid_to: '2027-01-01T00:00:00.000Z' }; },
      activate: async (candidate) => candidate,
      probe: async () => ({ ok: true, fingerprint: 'AA:BB', status: 200 }),
    });
    assert.equal(result.recovered, true);
    assert.equal(issueCalls, 1);
  }
});

test('candidate issuance uses fixed argv inside a private generation directory', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tailcert-issue-test-'));
  const calls = [];
  const result = await issueTailscaleCertificateCandidate({
    configDir: tmp,
    dnsName: 'example.tail.test',
    execFile: async (file, args) => {
      calls.push([file, args]);
      fs.writeFileSync(args[args.indexOf('--cert-file') + 1], 'candidate-cert');
      fs.writeFileSync(args[args.indexOf('--key-file') + 1], 'candidate-key', { mode: 0o600 });
      return { stdout: '', stderr: '' };
    },
    validateCandidate: async ({ cert_path, key_path, dns_name }) => ({
      cert_path,
      key_path,
      dns_name,
      fingerprint: 'candidate-fingerprint',
      valid_to: '2026-11-01T00:00:00Z',
    }),
    generationId: 'generation-test',
  });
  assert.deepEqual(calls[0][1], [
    'cert', '--cert-file', result.cert_path, '--key-file', result.key_path, 'example.tail.test',
  ]);
  assert.equal(path.basename(path.dirname(result.cert_path)), 'generation-test');
  assert.equal(fs.statSync(path.dirname(result.cert_path)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(result.key_path).mode & 0o777, 0o600);
});

test('manifest activation preserves the previous generation and is restart-resolvable', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tailcert-activate-test-'));
  const root = path.join(tmp, 'tailscale-certs');
  const oldDir = path.join(root, 'generations', 'old');
  const newDir = path.join(root, 'generations', 'new');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.mkdirSync(newDir, { recursive: true });
  for (const [dir, prefix] of [[oldDir, 'old'], [newDir, 'new']]) {
    fs.writeFileSync(path.join(dir, 'tls.crt'), `${prefix}-cert`);
    fs.writeFileSync(path.join(dir, 'tls.key'), `${prefix}-key`, { mode: 0o600 });
  }
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'active.json'), JSON.stringify({
    active: { cert_path: path.join(oldDir, 'tls.crt'), key_path: path.join(oldDir, 'tls.key'), fingerprint: 'old' },
  }));
  const activated = await activateTailscaleCertificateCandidate({
    cert_path: path.join(newDir, 'tls.crt'),
    key_path: path.join(newDir, 'tls.key'),
    fingerprint: 'new',
  }, { configDir: tmp });
  const resolved = await resolveActiveTailscaleCertificatePaths({ configDir: tmp });
  assert.equal(resolved.cert_path, path.join(newDir, 'tls.crt'));
  assert.equal(resolved.previous.cert_path, path.join(oldDir, 'tls.crt'));
  await activated.rollback();
  assert.equal((await resolveActiveTailscaleCertificatePaths({ configDir: tmp })).cert_path, path.join(oldDir, 'tls.crt'));
});

test('TLS reload updates every secure listener and leaves plain HTTP alone', () => {
  const calls = [];
  const listeners = [
    { secure: true, server: { setSecureContext(options) { calls.push(options); } } },
    { secure: false, server: {} },
    { secure: true, server: { setSecureContext(options) { calls.push(options); } } },
  ];
  const result = reloadSecureListeners(listeners, { cert: 'cert', key: 'key' });
  assert.equal(result.listener_count, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { cert: 'cert', key: 'key' });
});

test('candidate validation enforces hostname, validity, and public-key match', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tailcert-validate-test-'));
  const certPath = path.join(tmp, 'tls.crt');
  const keyPath = path.join(tmp, 'tls.key');
  fs.writeFileSync(certPath, 'cert');
  fs.writeFileSync(keyPath, 'key', { mode: 0o600 });
  const validFrom = new Date(Date.now() - DAY).toISOString();
  const validTo = new Date(Date.now() + 60 * DAY).toISOString();
  const x509Factory = () => ({
    validFrom,
    validTo,
    fingerprint256: 'AA:BB',
    checkHost: (host) => host === 'example.ts.net' ? host : undefined,
  });
  const valid = await validateCertificateCandidate({ cert_path: certPath, key_path: keyPath, dns_name: 'example.ts.net' }, {
    x509Factory,
    keyMatches: () => true,
  });
  assert.equal(valid.fingerprint, 'AA:BB');
  await assert.rejects(() => validateCertificateCandidate({ cert_path: certPath, key_path: keyPath, dns_name: 'wrong.ts.net' }, {
    x509Factory,
    keyMatches: () => true,
  }), /hostname/i);
  await assert.rejects(() => validateCertificateCandidate({ cert_path: certPath, key_path: keyPath, dns_name: 'example.ts.net' }, {
    x509Factory,
    keyMatches: () => false,
  }), /private key/i);
});

test('inspection only marks CTM-managed matching certificate paths recoverable', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tailcert-inspect-test-'));
  const root = path.join(tmp, 'tailscale-certs');
  fs.mkdirSync(root, { recursive: true });
  const certPath = path.join(root, 'example.ts.net.crt');
  const keyPath = path.join(root, 'example.ts.net.key');
  fs.writeFileSync(certPath, 'cert');
  fs.writeFileSync(keyPath, 'key', { mode: 0o600 });
  const evidence = await inspectTailscaleCertificate({
    configDir: tmp,
    setup: { dns_name: 'example.ts.net', cert_path: certPath, key_path: keyPath },
    validateCandidate: async () => ({
      fingerprint: 'fingerprint',
      valid_from: new Date(Date.now() - 60 * DAY).toISOString(),
      valid_to: new Date(Date.now() + 10 * DAY).toISOString(),
    }),
  });
  assert.equal(evidence.managed, true);
  assert.equal(evidence.renewal_due, true);
  assert.equal(evidence.fingerprint, 'fingerprint');

  const outside = await inspectTailscaleCertificate({
    configDir: tmp,
    setup: { dns_name: 'example.ts.net', cert_path: path.join(tmp, 'custom.crt'), key_path: path.join(tmp, 'custom.key') },
  });
  assert.equal(outside.managed, false);
  assert.equal(outside.state, 'unmanaged');
});

test('strict served-path probe requires trusted hostname TLS, expected fingerprint, and mobile HTTP success', async () => {
  let requestOptions;
  const request = (options, callback) => {
    requestOptions = options;
    const req = new EventEmitter();
    req.end = () => callback({
      statusCode: 200,
      socket: { getPeerCertificate: () => ({ fingerprint256: 'AA:BB' }) },
      resume() {},
    });
    req.destroy = () => {};
    return req;
  };
  const result = await strictTailscaleTlsProbe({ dns_name: 'example.ts.net', port: 3456, fingerprint: 'AA:BB' }, { request });
  assert.equal(result.ok, true);
  assert.equal(result.fingerprint, 'AA:BB');
  assert.equal(requestOptions.hostname, 'example.ts.net');
  assert.equal(requestOptions.servername, 'example.ts.net');
  assert.equal(requestOptions.rejectUnauthorized, true);
  assert.equal(requestOptions.method, 'HEAD');
  assert.equal(requestOptions.path, '/m/');

  const mismatch = await strictTailscaleTlsProbe({ dns_name: 'example.ts.net', port: 3456, fingerprint: 'CC:DD' }, { request });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error_code, 'fingerprint_mismatch');
});
