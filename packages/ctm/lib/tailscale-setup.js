'use strict';

const { spawn: spawnCb } = require('child_process'); const { execFile: execFileCb } = require('./process-launch');
const { hostIdentityAccessAllowed, notInstalledError, missingBinaryChild } = require('./host-identity-access');
const fs = require('fs');
const path = require('path');
const {
  getBindHostCandidates,
  isTailscaleIPv4,
  isTailscaleIPv6,
} = require('./transport-security');
const { getDataDir } = require('./data-dir');

const TS_DNS_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.ts\.net$/;
const TAILSCALE_STATUS_TIMEOUT_MS = 8000;

// tailscale 1.98.x prints this verbatim (observed) when the Serve feature has
// not been turned on for the tailnet, then BLOCKS waiting rather than exiting.
// We must parse it out of the incrementally-captured stdout/stderr and kill
// the child ourselves -- waiting for exit would hang forever.
const SERVE_NOT_ENABLED_RE = /Serve is not enabled on your tailnet\.\s*To enable, visit:\s*(\S+)/i;
// Success shape (also observed on 1.98.x) for `tailscale serve --bg <target>`:
//   Available within your tailnet:
//   https://host.tailnet.ts.net
//
//   |-- / proxy http://127.0.0.1:3000
//
//   Serve started and running in the background.
//   To disable the proxy, run: tailscale serve off
const SERVE_URL_RE = /Available within your tailnet:\s*\r?\n\s*(https:\/\/\S+)/i;
const TAILSCALE_SERVE_COMMAND_TIMEOUT_MS = 10000;

function defaultExecFile(file, args, options = {}) {
  if (!hostIdentityAccessAllowed()) return Promise.reject(notInstalledError(file));
  return new Promise((resolve, reject) => {
    execFileCb(file, args, options, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stdout, stderr }));
      resolve({ stdout, stderr });
    });
  });
}

function defaultSpawn(file, args, options = {}) {
  if (!hostIdentityAccessAllowed()) return missingBinaryChild(file);
  return spawnCb(file, args, options);
}

/**
 * Runs a `tailscale serve ...` subcommand with incremental output capture so
 * we can detect the "Serve is not enabled" prompt (which never exits on its
 * own) and kill the child instead of hanging forever. Also enforces a bounded
 * timeout for any other unexpected hang.
 *
 * Resolves (never rejects) with one of:
 *   { ok: true, stdout, stderr, raw }
 *   { ok: false, code: 'serve_not_enabled', enable_url, raw }
 *   { ok: false, code: 'tailscale_cli_missing', error }
 *   { ok: false, code: 'timeout', error, raw }
 *   { ok: false, code: 'serve_command_failed', error, raw }
 */
function execTailscaleServeCommand(args, options = {}) {
  return new Promise((resolve) => {
    const spawnFn = options.spawn || defaultSpawn;
    let child;
    try {
      child = spawnFn('tailscale', args, {});
    } catch (err) {
      resolve({
        ok: false,
        code: err && err.code === 'ENOENT' ? 'tailscale_cli_missing' : 'serve_command_failed',
        error: String(err?.message || err || 'tailscale serve command failed').slice(0, 500),
      });
      return;
    }

    if (!child || typeof child.on !== 'function') {
      resolve({
        ok: false,
        code: 'serve_command_failed',
        error: 'tailscale serve command did not return a valid child process.',
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    const killChild = () => {
      try { child.kill('SIGTERM'); } catch {}
    };

    const checkNotEnabled = () => {
      if (settled) return true;
      const combined = stdout + stderr;
      const match = combined.match(SERVE_NOT_ENABLED_RE);
      if (match) {
        killChild();
        finish({
          ok: false,
          code: 'serve_not_enabled',
          enable_url: match[1].replace(/[).,]+$/, ''),
          raw: combined,
        });
        return true;
      }
      return false;
    };

    if (child.stdout) {
      if (typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += String(chunk);
        checkNotEnabled();
      });
    }
    if (child.stderr) {
      if (typeof child.stderr.setEncoding === 'function') child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk);
        checkNotEnabled();
      });
    }

    child.on('error', (err) => {
      finish({
        ok: false,
        code: err && err.code === 'ENOENT' ? 'tailscale_cli_missing' : 'serve_command_failed',
        error: String(err?.message || err || 'tailscale serve command failed').slice(0, 500),
      });
    });

    child.on('exit', (code, signal) => {
      if (checkNotEnabled()) return;
      if (settled) return;
      if (code === 0) {
        finish({ ok: true, stdout, stderr, raw: stdout + stderr });
      } else {
        finish({
          ok: false,
          code: 'serve_command_failed',
          error: (stderr || stdout || `tailscale serve exited with code ${code}${signal ? ` (signal ${signal})` : ''}`).slice(0, 500),
          raw: stdout + stderr,
        });
      }
    });

    timer = setTimeout(() => {
      killChild();
      finish({
        ok: false,
        code: 'timeout',
        error: 'tailscale serve command did not respond in time.',
        raw: stdout + stderr,
      });
    }, options.timeoutMs || TAILSCALE_SERVE_COMMAND_TIMEOUT_MS);
  });
}

function normalizeTailscaleDnsName(value) {
  const dns = String(value || '').trim().replace(/\.+$/, '').toLowerCase();
  if (!dns || !TS_DNS_RE.test(dns)) return '';
  return dns;
}

function shellQuote(value) {
  const s = String(value || '');
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function firstTailscaleIp(values) {
  const ips = Array.isArray(values) ? values.map(String) : [];
  return ips.find(isTailscaleIPv4) || ips.find(isTailscaleIPv6) || '';
}

// Is this node on a SHARED / organization tailnet (as opposed to a personal one)?
//
// This matters because a Tailscale MagicDNS URL (`*.ts.net`) is only reachable from
// devices that are members of the same tailnet. On a personal tailnet the user simply
// adds their phone as a peer, so the URL is a fine phone URL. On a shared/organization
// tailnet (e.g. a corporate tailnet the user's Mac is logged into) the user's personal
// phone is NOT — and generally cannot become — a member, so the MagicDNS URL is a dead
// end for the phone even though the node reports itself healthy.
//
// Signals, any one sufficient:
//   - this node itself is tagged (Self.Tags) → it's an org-owned device, or
//   - there are peers and NONE of them is an untagged/personal device — i.e. every other
//     device on the tailnet is org-owned tagged infra, so no personal phone lives here.
// A brand-new/single-node tailnet (no peers) is left UNKNOWN (returns false) rather than
// assumed shared.
function isSharedTailnet(status, self) {
  const s = self || status?.Self || status?.self || {};
  if (Array.isArray(s.Tags) && s.Tags.length > 0) return true;
  const peerMap = status?.Peer || status?.peer || null;
  const peers = peerMap && typeof peerMap === 'object' ? Object.values(peerMap) : [];
  if (!peers.length) return false;
  const hasPersonalPeer = peers.some((p) => !(p && Array.isArray(p.Tags) && p.Tags.length > 0));
  return !hasPersonalPeer;
}

function buildTailscaleSetup(status, options = {}) {
  const self = status?.Self || status?.self || {};
  const dnsName = normalizeTailscaleDnsName(self.DNSName || self.dnsName || self.dns_name || '');
  if (!dnsName) {
    return {
      installed: true,
      available: false,
      error_code: 'tailscale_dns_missing',
      error: 'Tailscale is available, but MagicDNS did not report a usable *.ts.net name.',
    };
  }

  const candidates = getBindHostCandidates(options.interfaces);
  const host = firstTailscaleIp(self.TailscaleIPs || self.tailscaleIPs || self.tailscale_ips)
    || candidates.find((item) => item.kind === 'tailscale')?.value
    || '';
  if (!host) {
    return {
      installed: true,
      available: false,
      dns_name: dnsName,
      error_code: 'tailscale_ip_missing',
      error: 'Tailscale is available, but no 100.x or fd7a:115c:a1e0:: address was found.',
    };
  }

  const configDir = path.resolve(options.configDir || getDataDir());
  const port = Number.isFinite(Number(options.port)) ? Number(options.port) : 3456;
  const certDir = path.join(configDir, 'tailscale-certs');
  const certPath = path.join(certDir, `${dnsName}.crt`);
  const keyPath = path.join(certDir, `${dnsName}.key`);
  const origin = `https://${dnsName}:${port}`;
  const certCommand = ['tailscale', 'cert', '--cert-file', certPath, '--key-file', keyPath, dnsName];
  const fsImpl = options.fs || fs;

  return {
    installed: true,
    available: true,
    // Authoritative tailnet liveness for connection-health: BackendState ('Running' = up,
    // 'Stopped'/'NeedsLogin'/'Starting' = not connected) + the human-readable Health
    // reasons. More reliable than Self.Online (which can be false for the local node even
    // when healthy). Absent backend_state → treated as up (old/odd `tailscale status`).
    backend_state: status?.BackendState || status?.backend_state || '',
    health: Array.isArray(status?.Health) ? status.Health.slice(0, 4) : [],
    dns_name: dnsName,
    host,
    origin,
    mobile_url: `${origin}/m/`,
    // True when the phone almost certainly cannot reach this MagicDNS URL because the
    // node is on a shared/organization tailnet the phone isn't (and can't be) a member of.
    // Connection-health uses this so it never recommends a tailnet-only URL as the phone URL.
    shared_tailnet: isSharedTailnet(status, self),
    cert_path: certPath,
    key_path: keyPath,
    cert_exists: !!fsImpl.existsSync?.(certPath),
    key_exists: !!fsImpl.existsSync?.(keyPath),
    cert_command: certCommand,
    cert_command_display: certCommand.map(shellQuote).join(' '),
  };
}

async function detectTailscaleSetup(options = {}) {
  const execFile = options.execFile || defaultExecFile;
  try {
    const result = await execFile('tailscale', ['status', '--json'], {
      encoding: 'utf8',
      timeout: options.timeoutMs || TAILSCALE_STATUS_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    });
    const stdout = typeof result === 'string' ? result : result?.stdout;
    let parsed;
    try {
      parsed = JSON.parse(String(stdout || ''));
    } catch {
      return {
        installed: true,
        available: false,
        error_code: 'tailscale_status_invalid',
        error: 'tailscale status --json did not return valid JSON.',
      };
    }
    return buildTailscaleSetup(parsed, options);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        installed: false,
        available: false,
        error_code: 'tailscale_cli_missing',
        error: 'Tailscale CLI is not installed or not on PATH.',
      };
    }
    return {
      installed: true,
      available: false,
      error_code: 'tailscale_status_failed',
      error: String(err?.stderr || err?.message || err || 'tailscale status failed').slice(0, 500),
    };
  }
}

async function generateTailscaleCert(setup, options = {}) {
  if (!setup || !setup.available || !setup.cert_path || !setup.key_path || !setup.dns_name) {
    return { ok: false, error_code: 'tailscale_setup_unavailable', error: 'Tailscale setup details are not available.' };
  }
  const execFile = options.execFile || defaultExecFile;
  const fsImpl = options.fs || fs;
  fsImpl.mkdirSync(path.dirname(setup.cert_path), { recursive: true, mode: 0o700 });
  try {
    fsImpl.chmodSync(path.dirname(setup.cert_path), 0o700);
  } catch {}

  try {
    await execFile('tailscale', setup.cert_command.slice(1), {
      encoding: 'utf8',
      timeout: options.timeoutMs || 60 * 1000,
      maxBuffer: 2 * 1024 * 1024,
    });
  } catch (err) {
    return {
      ok: false,
      error_code: err?.code === 'ENOENT' ? 'tailscale_cli_missing' : 'tailscale_cert_failed',
      error: String(err?.stderr || err?.message || err || 'tailscale cert failed').slice(0, 500),
    };
  }

  if (!fsImpl.existsSync(setup.cert_path) || !fsImpl.existsSync(setup.key_path)) {
    return {
      ok: false,
      error_code: 'tailscale_cert_missing_outputs',
      error: 'tailscale cert completed but did not create both certificate files.',
    };
  }
  try { fsImpl.chmodSync(setup.key_path, 0o600); } catch {}
  return {
    ok: true,
    cert_path: setup.cert_path,
    key_path: setup.key_path,
  };
}

/**
 * Applies Tailscale Serve as the default private path (design D3): a single
 * loopback target is proxied through the tailnet with managed HTTPS, no cert
 * files and no tailnet-IP bind needed. Runs
 *   tailscale serve --bg http://127.0.0.1:<port>
 * Resolves with:
 *   { ok: true, serve_url, raw }
 *   { ok: false, code: 'serve_not_enabled', enable_url }  -- tailnet admin must opt in
 *   { ok: false, code: 'invalid_port'|'timeout'|'tailscale_cli_missing'|'serve_command_failed', error }
 */
async function applyTailscaleServe({ port } = {}, options = {}) {
  const portNum = Number(port);
  if (!Number.isFinite(portNum) || portNum <= 0 || portNum > 65535) {
    return { ok: false, code: 'invalid_port', error: `Invalid port: ${port}` };
  }
  const target = `http://127.0.0.1:${portNum}`;
  const result = await execTailscaleServeCommand(['serve', '--bg', target], options);
  if (!result.ok) {
    // Drop the internal 'raw'/'stdout'/'stderr' plumbing from the not-enabled
    // case's public shape; keep it for other failure codes since it's useful
    // debugging context and callers already tolerate extra fields.
    if (result.code === 'serve_not_enabled') {
      return { ok: false, code: 'serve_not_enabled', enable_url: result.enable_url };
    }
    return result;
  }
  const match = String(result.raw || '').match(SERVE_URL_RE);
  return {
    ok: true,
    serve_url: match ? match[1].trim() : '',
    raw: result.raw,
  };
}

/**
 * Wraps `tailscale serve status --json`. Tailscale returns `{}` when Serve
 * has never been configured on this node -- not an error. Derives the shape
 * the wizard needs: { configured, serve_url, proxies: [{ https_port, target }] }.
 * On failure (not enabled / CLI missing / timeout / bad JSON), returns
 * { configured: false, error_code, error?, enable_url? } -- mirrors the
 * error_code convention used by detectTailscaleSetup above.
 */
async function getTailscaleServeStatus(options = {}) {
  const result = await execTailscaleServeCommand(['serve', 'status', '--json'], options);
  if (!result.ok) {
    if (result.code === 'serve_not_enabled') {
      return { configured: false, error_code: 'serve_not_enabled', enable_url: result.enable_url };
    }
    if (result.code === 'timeout') {
      return { configured: false, error_code: 'tailscale_serve_status_timeout', error: result.error };
    }
    return {
      configured: false,
      error_code: result.code === 'tailscale_cli_missing' ? 'tailscale_cli_missing' : 'tailscale_serve_status_failed',
      error: result.error,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(String(result.stdout || '').trim() || '{}');
  } catch {
    return {
      configured: false,
      error_code: 'tailscale_serve_status_invalid',
      error: 'tailscale serve status --json did not return valid JSON.',
    };
  }
  return buildServeStatus(parsed);
}

function buildServeStatus(parsed) {
  const web = (parsed && typeof parsed === 'object' && parsed.Web) || {};
  const hostPorts = Object.keys(web);
  const proxies = [];
  let serveUrl = '';

  for (const hostPort of hostPorts) {
    const sepIdx = hostPort.lastIndexOf(':');
    const host = sepIdx >= 0 ? hostPort.slice(0, sepIdx) : hostPort;
    const httpsPort = sepIdx >= 0 ? Number(hostPort.slice(sepIdx + 1)) || 443 : 443;
    if (!serveUrl) {
      serveUrl = httpsPort === 443 ? `https://${host}` : `https://${host}:${httpsPort}`;
    }
    const handlers = (web[hostPort] && web[hostPort].Handlers) || {};
    for (const mount of Object.keys(handlers)) {
      const handler = handlers[mount] || {};
      if (handler.Proxy) {
        proxies.push({ https_port: httpsPort, target: handler.Proxy });
      }
    }
  }

  return {
    configured: proxies.length > 0,
    serve_url: serveUrl,
    proxies,
  };
}

/**
 * Runs `tailscale serve reset`, clearing any configured Serve mappings.
 * Resolves with { ok: true } or { ok: false, code, error }.
 */
async function resetTailscaleServe(options = {}) {
  const result = await execTailscaleServeCommand(['serve', 'reset'], options);
  if (!result.ok) {
    if (result.code === 'serve_not_enabled') {
      return { ok: false, code: 'serve_not_enabled', enable_url: result.enable_url };
    }
    return { ok: false, code: result.code, error: result.error };
  }
  return { ok: true };
}

/**
 * Composes the existing `tailscale status` detect flow with Serve status
 * (design D3: Serve is the default private path, cert/direct-bind is the
 * fallback for tailnets that refuse Serve). Never throws; every field is
 * best-effort so the go-live wizard can render a step even when Tailscale
 * itself is unreachable.
 *
 * Returns:
 *   {
 *     backend_state,
 *     magicdns_name,
 *     serve: { configured, serve_url, proxies }
 *          | { configured: false, not_enabled: true, enable_url }
 *          | { configured: false, unavailable: true, error_code, error },
 *     cert_fallback_available,
 *   }
 */
async function detectTailscalePrivatePath(options = {}) {
  const setup = await detectTailscaleSetup(options);
  const status = await getTailscaleServeStatus(options);

  let serve;
  if (status.error_code === 'serve_not_enabled') {
    serve = { configured: false, not_enabled: true, enable_url: status.enable_url || '' };
  } else if (status.error_code) {
    serve = {
      configured: false,
      unavailable: true,
      error_code: status.error_code,
      error: status.error || '',
    };
  } else {
    serve = {
      configured: !!status.configured,
      serve_url: status.serve_url || '',
      proxies: status.proxies || [],
    };
  }

  return {
    backend_state: setup.backend_state || '',
    magicdns_name: setup.dns_name || '',
    serve,
    cert_fallback_available: !!(setup.available && setup.cert_path && setup.key_path),
  };
}

module.exports = {
  buildTailscaleSetup,
  detectTailscaleSetup,
  generateTailscaleCert,
  normalizeTailscaleDnsName,
  isSharedTailnet,
  applyTailscaleServe,
  getTailscaleServeStatus,
  resetTailscaleServe,
  detectTailscalePrivatePath,
};
