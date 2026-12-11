'use strict';

const fs = require('node:fs');
const path = require('node:path');
const tailscaleSetup = require('./tailscale-setup');
const lifecycle = require('./tailscale-cert-lifecycle');

const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

function samePath(a, b) {
  if (!a || !b) return false;
  return path.resolve(a) === path.resolve(b);
}

function createTailscaleCertificateSupervisor(deps = {}) {
  const configDir = deps.configDir || process.cwd();
  const detectSetup = deps.detectSetup || ((options) => tailscaleSetup.detectTailscaleSetup(options));
  const recover = deps.recover || lifecycle.recoverTailscaleCertificate;
  const inspect = deps.inspect || lifecycle.inspectTailscaleCertificate;
  const issue = deps.issue || lifecycle.issueTailscaleCertificateCandidate;
  const activate = deps.activate || lifecycle.activateTailscaleCertificateCandidate;
  const probe = deps.probe || lifecycle.strictTailscaleTlsProbe;
  const readTlsOptions = deps.readTlsOptions || (async (paths) => {
    const [cert, key] = await Promise.all([
      fs.promises.readFile(paths.certPath),
      fs.promises.readFile(paths.keyPath),
    ]);
    return { cert, key };
  });
  let timer = null;
  let delayedStart = null;

  async function check(reason = 'watchdog', request = {}) {
    const setup = await detectSetup({ configDir, port: deps.port });
    if (!setup || !setup.available || !setup.cert_path || !setup.key_path) {
      return { ok: true, skipped: true, reason: 'not_configured' };
    }
    const tlsConfig = typeof deps.getTlsConfig === 'function' ? deps.getTlsConfig() : null;
    if (!tlsConfig || tlsConfig.enabled !== true) return { ok: true, skipped: true, reason: 'tls_disabled' };
    const active = await lifecycle.resolveActiveTailscaleCertificatePaths({ configDir });
    const configuredMatchesSetup = samePath(tlsConfig.certPath, setup.cert_path) && samePath(tlsConfig.keyPath, setup.key_path);
    const configuredMatchesActive = !!active && samePath(tlsConfig.certPath, active.cert_path) && samePath(tlsConfig.keyPath, active.key_path);
    if (!configuredMatchesSetup && !configuredMatchesActive) {
      return { ok: true, skipped: true, reason: 'custom_tls_unmanaged' };
    }

    return recover({ reason, force: request.force === true }, {
      configDir,
      dnsName: setup.dns_name,
      setup,
      inspect: () => inspect({ configDir, setup }),
      issue: () => issue({ configDir, dnsName: setup.dns_name }),
      activate: async (candidate) => {
        const activated = await activate(candidate, { configDir });
        const previousTls = tlsConfig.options;
        const nextTls = await readTlsOptions({ certPath: candidate.cert_path, keyPath: candidate.key_path });
        lifecycle.reloadSecureListeners(typeof deps.getListeners === 'function' ? deps.getListeners() : [], nextTls);
        if (typeof deps.setTlsConfig === 'function') {
          deps.setTlsConfig({ enabled: true, scheme: 'https', certPath: candidate.cert_path, keyPath: candidate.key_path, options: nextTls });
        }
        return {
          ...activated,
          rollback: async () => {
            if (typeof activated.rollback === 'function') await activated.rollback();
            if (previousTls) lifecycle.reloadSecureListeners(typeof deps.getListeners === 'function' ? deps.getListeners() : [], previousTls);
            if (typeof deps.setTlsConfig === 'function') deps.setTlsConfig(tlsConfig);
          },
        };
      },
      probe: (candidate) => probe({
        dns_name: setup.dns_name,
        port: deps.port,
        fingerprint: candidate.fingerprint,
      }),
    });
  }

  function start() {
    if (timer || delayedStart) return;
    const intervalMs = Math.max(60_000, Number(deps.intervalMs) || DEFAULT_INTERVAL_MS);
    const jitter = lifecycle.stableJitterMs(deps.installationId || configDir, Math.min(intervalMs, 30 * 60 * 1000));
    delayedStart = setTimeout(() => {
      delayedStart = null;
      check('watchdog').catch((err) => deps.logger?.error?.(`[tailscale-cert] ${err.message}`));
      timer = setInterval(() => {
        check('watchdog').catch((err) => deps.logger?.error?.(`[tailscale-cert] ${err.message}`));
      }, intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
    }, jitter);
    if (typeof delayedStart.unref === 'function') delayedStart.unref();
  }

  function stop() {
    if (delayedStart) clearTimeout(delayedStart);
    if (timer) clearInterval(timer);
    delayedStart = null;
    timer = null;
  }

  return { check, start, stop };
}

module.exports = { createTailscaleCertificateSupervisor };
