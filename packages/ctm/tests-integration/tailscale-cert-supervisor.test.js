'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createTailscaleCertificateSupervisor } = require('../lib/tailscale-cert-supervisor');

test('supervisor renews a managed certificate, reloads secure listeners, and probes the served path', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tailcert-supervisor-test-'));
  const root = path.join(tmp, 'tailscale-certs');
  fs.mkdirSync(root, { recursive: true });
  const oldCert = path.join(root, 'example.ts.net.crt');
  const oldKey = path.join(root, 'example.ts.net.key');
  fs.writeFileSync(oldCert, 'old-cert');
  fs.writeFileSync(oldKey, 'old-key', { mode: 0o600 });
  const reloads = [];
  let recoveryOptions;
  const supervisor = createTailscaleCertificateSupervisor({
    configDir: tmp,
    port: 3456,
    detectSetup: async () => ({
      available: true,
      dns_name: 'example.ts.net',
      cert_path: oldCert,
      key_path: oldKey,
    }),
    getTlsConfig: () => ({ enabled: true, certPath: oldCert, keyPath: oldKey, options: { cert: 'old-cert', key: 'old-key' } }),
    getListeners: () => [{ secure: true, server: { setSecureContext(options) { reloads.push(options); } } }],
    setTlsConfig: () => {},
    readTlsOptions: ({ certPath, keyPath }) => ({ cert: fs.readFileSync(certPath, 'utf8'), key: fs.readFileSync(keyPath, 'utf8') }),
    recover: async (request, options) => {
      recoveryOptions = options;
      const candidateDir = path.join(root, 'generations', 'new');
      fs.mkdirSync(candidateDir, { recursive: true });
      const candidate = { cert_path: path.join(candidateDir, 'tls.crt'), key_path: path.join(candidateDir, 'tls.key'), fingerprint: 'new' };
      fs.writeFileSync(candidate.cert_path, 'new-cert');
      fs.writeFileSync(candidate.key_path, 'new-key', { mode: 0o600 });
      const activated = await options.activate(candidate);
      const probe = await options.probe(activated);
      return { ok: probe.ok, recovered: probe.ok, fingerprint: candidate.fingerprint };
    },
    inspect: async () => ({ managed: true, renewal_due: true, state: 'renewal_due' }),
    issue: async () => { throw new Error('recover stub owns candidate creation'); },
    activate: async (candidate) => ({ ...candidate, rollback: async () => {} }),
    probe: async () => ({ ok: true, fingerprint: 'new' }),
  });

  const result = await supervisor.check('startup');
  assert.equal(result.ok, true);
  assert.equal(reloads.length, 1);
  assert.deepEqual(reloads[0], { cert: 'new-cert', key: 'new-key' });
  assert.equal(typeof recoveryOptions.inspect, 'function');
  assert.equal(typeof recoveryOptions.issue, 'function');
  assert.equal(typeof recoveryOptions.activate, 'function');
  assert.equal(typeof recoveryOptions.probe, 'function');
});

test('supervisor observes but never overwrites a custom TLS certificate', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-tailcert-supervisor-custom-test-'));
  let recoverCalls = 0;
  const supervisor = createTailscaleCertificateSupervisor({
    configDir: tmp,
    detectSetup: async () => ({
      available: true,
      dns_name: 'example.ts.net',
      cert_path: path.join(tmp, 'tailscale-certs', 'example.ts.net.crt'),
      key_path: path.join(tmp, 'tailscale-certs', 'example.ts.net.key'),
    }),
    getTlsConfig: () => ({ enabled: true, certPath: path.join(tmp, 'custom.crt'), keyPath: path.join(tmp, 'custom.key') }),
    recover: async () => { recoverCalls += 1; return { ok: true }; },
  });
  const result = await supervisor.check('watchdog');
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'custom_tls_unmanaged');
  assert.equal(recoverCalls, 0);
});
