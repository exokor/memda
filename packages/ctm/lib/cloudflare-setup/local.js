// @a4-section cloudflare-setup/local mode=plain -- moved verbatim from ../cloudflare-setup.js (V lines 14-732) by tools/split-section.js.
// An ordinary module: edit freely; if you change what the entry imports from it, run
// `node tools/split-section.js rebuild <entry>` (docs/contributing/split-files.md).
'use strict';
const { execFile: execFileCb, spawn: spawnCb } = require('child_process');
const { hostIdentityAccessAllowed, notInstalledError, missingBinaryChild } = require('../host-identity-access');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { atomicWriteFileSync } = require('../../atomic-write');
const {
  normalizeCloudflareAccessSettings,
} = require('../cloudflare-access');
const platformService = require('../platform-service');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');
const { getDataDir } = require('../data-dir');
// @a4-prelude-end
const { where: whereOnPath } = require('@memda/shared/platform/shell.js');
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/i;

function defaultExecFile(file, args, options = {}) {
  if (!hostIdentityAccessAllowed()) return Promise.reject(notInstalledError(file));
  return new Promise((resolve, reject) => {
    execFileCb(file, args, options, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stdout, stderr }));
      resolve({ stdout, stderr });
    });
  });
}

function splitList(raw) {
  if (Array.isArray(raw)) return raw.map(String).map((s) => s.trim()).filter(Boolean);
  return String(raw || '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

function normalizeHostname(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let host = raw;
  try {
    const asUrl = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(`https://${raw}`);
    host = asUrl.hostname;
  } catch {
    host = raw.split('/')[0].split(':')[0];
  }
  host = host.toLowerCase().replace(/\.+$/, '');
  if (!HOST_RE.test(host)) return '';
  if (host === 'localhost' || host.endsWith('.localhost') || net.isIP(host)) return '';
  return host;
}

function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return '';
  return email;
}

function normalizeAccountId(value) {
  const id = String(value || '').trim();
  return /^[A-Za-z0-9_-]{4,64}$/.test(id) ? id : '';
}

function normalizeZoneId(value) {
  const id = String(value || '').trim();
  return /^[A-Za-z0-9_-]{4,64}$/.test(id) ? id : '';
}

function normalizeTunnelId(value) {
  const id = String(value || '').trim().toLowerCase();
  return UUID_RE.test(id) ? id.match(UUID_RE)[0].toLowerCase() : '';
}

function safeTunnelName(hostname) {
  const base = `ctm-${hostname.replace(/[^a-z0-9]+/g, '-')}`.replace(/-+/g, '-').replace(/^-|-$/g, '');
  return base.slice(0, 54) || 'ctm-phone';
}

function resolveCloudflaredTokenFile(rawTokenFile, defaultTokenFile, cfDir) {
  const fallback = defaultTokenFile ? path.resolve(defaultTokenFile) : '';
  const raw = String(rawTokenFile || '').trim();
  if (!raw) return fallback;
  const resolved = path.resolve(raw);
  const root = path.resolve(cfDir);
  return resolved.startsWith(`${root}${path.sep}`) ? resolved : fallback;
}

function errMessage(err) {
  return (err && err.message) ? err.message : String(err || 'unknown error');
}

function shellQuote(value) {
  const s = String(value || '');
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function command(file, args) {
  const argv = [file, ...args];
  return { argv, display: argv.map(shellQuote).join(' ') };
}

function xmlEscape(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function safeLabelPart(value) {
  return String(value || 'ctm-phone')
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80) || 'ctm-phone';
}

function managedStatePath(options = {}) {
  const configDir = path.resolve(options.configDir || getDataDir());
  return path.join(configDir, 'cloudflared', 'managed-tunnel.json');
}

function loadManagedTunnelState(options = {}) {
  const fsImpl = options.fs || fs;
  try {
    const raw = fsImpl.readFileSync(managedStatePath(options), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeManagedTunnelState(state, options = {}) {
  const fsImpl = options.fs || fs;
  const statePath = managedStatePath(options);
  fsImpl.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
  try { fsImpl.chmodSync(path.dirname(statePath), 0o700); } catch {}
  const body = JSON.stringify({ version: 1, ...state }, null, 2) + '\n';
  if (options.atomicWriteFileSync || fsImpl === fs) {
    (options.atomicWriteFileSync || atomicWriteFileSync)(statePath, body, { mode: 0o600 });
  } else {
    fsImpl.writeFileSync(statePath, body, { mode: 0o600 });
  }
  try { fsImpl.chmodSync(statePath, 0o600); } catch {}
}

function pidIsRunning(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

async function launchdLabelIsRunning(label, options = {}) {
  if (!label) return false;
  const platform = options.platform || process.platform;
  if (platform !== 'darwin') return false;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid == null) return false;
  const execFile = options.execFile || defaultExecFile;
  try {
    await execFile('launchctl', ['print', `gui/${uid}/${label}`], {
      encoding: 'utf8',
      timeout: options.statusTimeoutMs || 1500,
      maxBuffer: 512 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

async function detectManagedCloudflaredTunnel(options = {}) {
  const state = loadManagedTunnelState(options);
  if (!state) return { configured: false, running: false };
  const managed = {
    configured: true,
    running: false,
    mode: state.mode || '',
    label: state.label || '',
    pid: state.pid || null,
    hostname: state.hostname || '',
    origin: state.origin || '',
    mobile_url: state.mobile_url || '',
    tunnel_name: state.tunnel_name || '',
    tunnel_id: state.tunnel_id || '',
    remote_config: !!state.remote_config,
    token_file: state.token_file || '',
    config_path: state.config_path || '',
    plist_path: state.plist_path || '',
    unit_path: state.unit_path || '',
    log_path: state.log_path || '',
    error_log_path: state.error_log_path || '',
    run_command: state.run_command || '',
    started_at: state.started_at || '',
    state_path: managedStatePath(options),
  };
  if (managed.mode === 'process') managed.running = pidIsRunning(managed.pid);
  if (managed.mode === 'launchd') managed.running = await launchdLabelIsRunning(managed.label, options);
  if (managed.mode === 'systemd-user') managed.running = await platformService.systemdUserUnitIsActive(managed.label, options);
  return managed;
}

// ---------------------------------------------------------------------------
// Teardown (rollback): an earlier review flagged that cloudflared supervision was
// start-only; both supervision modes this file writes (launchd, systemd-user)
// plus the unsupervised process-mode fallback all need a matching stop path
// so the wizard's rollback ladder can actually tear a tunnel down.
// ---------------------------------------------------------------------------

async function stopLaunchdCloudflaredTunnel(state, options = {}) {
  const execFile = options.execFile || defaultExecFile;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid == null || !state.label) {
    return { ok: false, mode: 'launchd', label: state.label || '', error: 'no launchd label or uid available to bootout' };
  }
  try {
    await execFile('launchctl', ['bootout', `gui/${uid}/${state.label}`], {
      encoding: 'utf8',
      timeout: options.timeoutMs || 10000,
      maxBuffer: 512 * 1024,
    });
    return { ok: true, mode: 'launchd', label: state.label };
  } catch (err) {
    // `launchctl bootout` errors when the job is already gone/unloaded —
    // that is the desired end state, not a failure.
    const alreadyStopped = /no such process|not loaded|could not find/i.test(String(err?.stderr || err?.message || ''));
    if (alreadyStopped) return { ok: true, mode: 'launchd', label: state.label, already_stopped: true };
    return { ok: false, mode: 'launchd', label: state.label, error: String(err?.stderr || err?.message || err || 'launchctl bootout failed').slice(0, 500) };
  }
}

function stopProcessCloudflaredTunnel(state, options = {}) {
  const killFn = options.killProcess || ((pid) => process.kill(pid, 'SIGTERM'));
  if (!state.pid) return { ok: true, mode: 'process', detail: 'no pid recorded (already stopped)' };
  try {
    killFn(state.pid);
    return { ok: true, mode: 'process', pid: state.pid };
  } catch (err) {
    if (err && err.code === 'ESRCH') return { ok: true, mode: 'process', pid: state.pid, already_stopped: true };
    return { ok: false, mode: 'process', pid: state.pid, error: errMessage(err) };
  }
}

// Tears down whichever supervision mode the current managed-tunnel state
// recorded (launchd bootout / systemd-user disable --now / SIGTERM the raw
// process), then clears the state file on success so
// detectManagedCloudflaredTunnel() reports configured:false afterward — the
// same "never trust a stale done flag" principle the go-live plan uses.
async function stopCloudflaredTunnel(options = {}) {
  const state = loadManagedTunnelState(options);
  if (!state) return { ok: true, mode: 'none', detail: 'no managed cloudflared tunnel state found' };

  let result;
  if (state.mode === 'launchd') {
    result = await stopLaunchdCloudflaredTunnel(state, options);
  } else if (state.mode === 'systemd-user') {
    const stopped = await platformService.stopSystemdUserUnit(state.label, options);
    result = stopped
      ? { ok: true, mode: 'systemd-user', label: state.label }
      : { ok: false, mode: 'systemd-user', label: state.label, error: 'systemctl --user disable --now failed' };
  } else if (state.mode === 'process') {
    result = stopProcessCloudflaredTunnel(state, options);
  } else {
    result = { ok: false, mode: state.mode || 'unknown', error: `Unsupported supervision mode "${state.mode}".` };
  }

  if (result.ok) {
    // Async rm (not rmSync) — this runs off the main-thread-lint sync-call
    // list on purpose; teardown is not a hot path, but keep it non-blocking
    // rather than adding a new ledger exemption for a call that doesn't need
    // one. A failure here just means the state file is recomputed stale on
    // the next detect, which loadManagedTunnelState already tolerates.
    const fsImpl = options.fs || fs;
    const rm = fsImpl.promises && typeof fsImpl.promises.rm === 'function' ? fsImpl.promises.rm : fs.promises.rm;
    await rm(managedStatePath(options), { force: true }).catch(() => {});
  }
  return { ...result, previous_state: state };
}

async function resolveCloudflaredBinary(options = {}) {
  if (options.cloudflaredPath) return options.cloudflaredPath;
  // `where` (packages/shared/platform/shell.js) replaces the spawned `which`; the async
  // signature and the "absolute path, else the bare name" return contract are unchanged.
  const whereFn = options.where || whereOnPath;
  try {
    const resolved = String(whereFn('cloudflared', {
      platform: options.platform,
      env: options.env,
      fs: options.fs,
    }) || '').trim().split(/\r?\n/)[0];
    if (path.isAbsolute(resolved)) return resolved;
  } catch {}
  return 'cloudflared';
}

function cloudflaredLaunchdPlist({ label, binary, args, workingDir, env, logPath, errorLogPath }) {
  const programArgs = [binary, ...args]
    .map((arg) => `    <string>${xmlEscape(arg)}</string>`)
    .join('\n');
  const envLines = Object.entries(env || {})
    .filter(([, value]) => value != null && String(value) !== '')
    .map(([key, value]) => `    <key>${xmlEscape(key)}</key>\n    <string>${xmlEscape(value)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${programArgs}
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(workingDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envLines}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(errorLogPath)}</string>
</dict>
</plist>`;
}

function cloudflaredConfigContent(setup) {
  const credentialLine = setup.credentials_file ? `credentials-file: ${JSON.stringify(setup.credentials_file)}` : '';
  return [
    `tunnel: ${setup.tunnel_id || setup.tunnel_name}`,
    credentialLine,
    'ingress:',
    `  - hostname: ${setup.hostname}`,
    `    service: ${setup.local_service}`,
    '  - service: http_status:404',
    '',
  ].filter((line) => line !== '').join('\n');
}

function buildCloudflareFallbackSetup(input = {}, options = {}) {
  const hostname = normalizeHostname(input.hostname || input.host || input.cf_host || input.cloudflare_host);
  if (!hostname) {
    return { ok: false, error_code: 'cloudflare_hostname_invalid', error: 'Enter a valid public Cloudflare hostname.' };
  }
  const allowedEmail = normalizeEmail(
    input.allowed_email
    || input.allowedEmail
    || splitList(input.allowed_emails || input.allowedEmails || input.emails)[0]
    || '',
  );
  if (!allowedEmail) {
    return { ok: false, error_code: 'cloudflare_email_invalid', error: 'Enter the owner email allowed by Cloudflare Access.' };
  }
  const teamDomain = normalizeHostname(input.team_domain || input.teamDomain || '');
  const aud = String(input.aud || input.audience || '').replace(/[\r\n]/g, '').trim();
  const tunnelId = normalizeTunnelId(input.tunnel_id || input.tunnelId || '');
  const tunnelName = String(input.tunnel_name || input.tunnelName || safeTunnelName(hostname))
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 54) || safeTunnelName(hostname);

  const configDir = path.resolve(options.configDir || getDataDir());
  const homeDir = path.resolve(options.homeDir || homeDirectory() || process.cwd());
  const port = Number.isFinite(Number(options.port)) ? Number(options.port) : 3456;
  const origin = `https://${hostname}`;
  const localService = `http://127.0.0.1:${port}`;
  const cfDir = path.join(configDir, 'cloudflared');
  const configPath = path.join(cfDir, `${tunnelName}.yml`);
  const tunnelToken = String(input.tunnel_token || input.tunnelToken || '').trim();
  const remoteConfig = !!(input.remote_config || input.remoteConfig || tunnelToken || input.tunnel_token_file || input.tunnelTokenFile);
  const defaultTokenFile = remoteConfig && tunnelId ? path.join(cfDir, `${tunnelId}.token`) : '';
  const tokenFile = resolveCloudflaredTokenFile(input.tunnel_token_file || input.tunnelTokenFile, defaultTokenFile, cfDir);
  const credentialsFile = tunnelId ? path.join(homeDir, '.cloudflared', `${tunnelId}.json`) : '';
  const jwksUrl = teamDomain ? `https://${teamDomain}/cdn-cgi/access/certs` : '';

  const access = {
    enabled: !!(teamDomain && aud),
    configured: !!(teamDomain && aud),
    host: hostname,
    team_domain: teamDomain,
    aud,
    allowed_emails: [allowedEmail],
    jwks_url: jwksUrl,
  };
  const env = access.configured
    ? normalizeCloudflareAccessSettings({
      enabled: true,
      hosts: hostname,
      team_domain: teamDomain,
      aud,
      allowed_emails: allowedEmail,
      jwks_url: jwksUrl,
    }).env
    : {};
  if (access.configured) env.CTM_ALLOWED_ORIGINS = origin;

  const setup = {
    ok: true,
    hostname,
    origin,
    mobile_url: `${origin}/m/`,
    local_service: localService,
    tunnel_name: tunnelName,
    tunnel_id: tunnelId,
    remote_config: remoteConfig,
    token_file: tokenFile,
    credentials_file: credentialsFile,
    config_path: configPath,
    config_written: false,
    token_file_written: false,
    access,
    env,
    commands: {
      login: command('cloudflared', ['tunnel', 'login']),
      create_tunnel: command('cloudflared', ['tunnel', 'create', tunnelName]),
      route_dns: command('cloudflared', ['tunnel', 'route', 'dns', tunnelId || tunnelName, hostname]),
      run: remoteConfig && tokenFile
        ? command('cloudflared', ['tunnel', '--no-autoupdate', 'run', '--token-file', tokenFile])
        : command('cloudflared', ['tunnel', '--config', configPath, 'run', tunnelId || tunnelName]),
    },
  };
  Object.defineProperty(setup, 'tunnel_token', {
    value: tunnelToken,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  setup.config_content = cloudflaredConfigContent(setup);
  return setup;
}

function cloudflaredLoginCertCandidates(homeDir, env = process.env) {
  const candidates = [];
  const add = (value) => {
    const raw = String(value || '').trim();
    if (!raw) return;
    const expanded = raw.replace(/^~(?=$|\/|\\)/, homeDir);
    const resolved = path.resolve(expanded);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };
  add(env.TUNNEL_ORIGIN_CERT);
  add(path.join(homeDir, '.cloudflared', 'cert.pem'));
  return candidates;
}

function detectLoginCertPath(paths, fsImpl) {
  for (const certPath of paths) {
    if (fsImpl.existsSync?.(certPath)) return certPath;
  }
  return '';
}

function parseCloudflaredLoginProcesses(output) {
  return String(output || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /\bcloudflared\b/.test(line) && /\btunnel\b/.test(line) && /\blogin\b/.test(line));
}

async function detectCloudflaredLoginProcess(options = {}) {
  const execFile = options.execFile || defaultExecFile;
  try {
    const result = await execFile('pgrep', ['-fl', 'cloudflared'], {
      encoding: 'utf8',
      timeout: options.processTimeoutMs || 1000,
      maxBuffer: 256 * 1024,
    });
    const matches = parseCloudflaredLoginProcesses(result?.stdout || '');
    return { running: matches.length > 0, count: matches.length };
  } catch {
    return { running: false, count: 0 };
  }
}

async function detectCloudflaredSetup(options = {}) {
  const execFile = options.execFile || defaultExecFile;
  const fsImpl = options.fs || fs;
  const homeDir = path.resolve(options.homeDir || homeDirectory() || process.cwd());
  const certCandidates = cloudflaredLoginCertCandidates(homeDir, options.env || process.env);
  const foundCertPath = detectLoginCertPath(certCandidates, fsImpl);
  const loginCertPath = foundCertPath || certCandidates[0] || path.join(homeDir, '.cloudflared', 'cert.pem');
  const managedTunnel = await detectManagedCloudflaredTunnel(options);
  const loginProcess = await detectCloudflaredLoginProcess(options);
  try {
    const result = await execFile('cloudflared', ['--version'], {
      encoding: 'utf8',
      timeout: options.timeoutMs || 2500,
      maxBuffer: 1024 * 1024,
    });
    return {
      installed: true,
      available: true,
      version: String(result?.stdout || '').trim(),
      login_cert_path: loginCertPath,
      login_cert_checked_paths: certCandidates,
      login_cert_exists: !!foundCertPath,
      login_process_running: loginProcess.running,
      login_process_count: loginProcess.count,
      login_command: command('cloudflared', ['tunnel', 'login']),
      managed_tunnel: managedTunnel,
    };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        installed: false,
        available: false,
        error_code: 'cloudflared_cli_missing',
        error: 'cloudflared is not installed or not on PATH.',
        login_cert_path: loginCertPath,
        login_cert_checked_paths: certCandidates,
        login_cert_exists: false,
        login_process_running: loginProcess.running,
        login_process_count: loginProcess.count,
        login_command: command('cloudflared', ['tunnel', 'login']),
        managed_tunnel: managedTunnel,
      };
    }
    return {
      installed: true,
      available: false,
      error_code: 'cloudflared_version_failed',
      error: String(err?.stderr || err?.message || err || 'cloudflared failed').slice(0, 500),
      login_cert_path: loginCertPath,
      login_cert_checked_paths: certCandidates,
      login_cert_exists: !!foundCertPath,
      login_process_running: loginProcess.running,
      login_process_count: loginProcess.count,
      login_command: command('cloudflared', ['tunnel', 'login']),
      managed_tunnel: managedTunnel,
    };
  }
}

// ---------------------------------------------------------------------------
// Go-Live Wizard adapter — gives lib/golive-plan.js's steps 5-6 the
// SAME 5-function shape microsoft-dev-tunnel-setup.js already provides
// (checkLoginStatus / detectSetup / applySetup / probePublicAccess), but
// built from THIS file's existing detect functions so there is no duplicate
// detection logic. Cloudflare's "signed in" is credentials/token presence
// (API token, cloudflared login cert, or a tunnel token already on file) —
// there is no device-code ceremony to poll.
// ---------------------------------------------------------------------------

function cloudflareCredentialPresence(input, detected) {
  const apiToken = String(input.api_token || input.apiToken || input.cloudflare_api_token || '').trim();
  const managedToken = !!(detected?.managed_tunnel?.token_file || detected?.managed_tunnel?.remote_config);
  return { apiToken: !!apiToken, cert: !!detected?.login_cert_exists, managedToken };
}

async function checkCloudflareTunnelSignin(input = {}, options = {}) {
  const detected = await detectCloudflaredSetup(options);
  if (!detected.available) {
    return {
      signed_in: false,
      error: detected.error || 'cloudflared is not installed or not on PATH.',
      login: { login_command: detected.login_command },
      cloudflared: detected,
    };
  }
  const presence = cloudflareCredentialPresence(input, detected);
  if (!presence.apiToken && !presence.cert && !presence.managedToken) {
    return {
      signed_in: false,
      error: 'No Cloudflare API token, cloudflared login cert, or tunnel token found.',
      login: { login_command: detected.login_command },
      cloudflared: detected,
    };
  }
  const method = presence.apiToken ? 'api_token' : (presence.cert ? 'cert' : 'tunnel_token');
  const display = method === 'api_token'
    ? 'Cloudflare API token configured'
    : method === 'cert'
      ? `cloudflared login cert (${detected.login_cert_path})`
      : 'Managed tunnel token on file';
  return { signed_in: true, method, account: { display }, cloudflared: detected };
}

// tunnel_create's verify() shape: { signed_in, managed_tunnel: {running, origin} }
async function detectCloudflareTunnelSetup(input = {}, options = {}) {
  const signin = await checkCloudflareTunnelSignin(input, options);
  const managed = (signin.cloudflared && signin.cloudflared.managed_tunnel) || { configured: false, running: false };
  return { signed_in: signin.signed_in, managed_tunnel: managed, cloudflared: signin.cloudflared };
}

// ---------------------------------------------------------------------------
// Public-URL self-probe parity — mirrors
// probeMicrosoftDevTunnelPublicAccess's shape/pattern (microsoft-dev-tunnel-setup.js:1194):
// bounded HTTPS GET with manual redirects, injected fetch, structured
// diagnosis. Cloudflare's gate is an Access redirect/JWT challenge rather
// than the Microsoft tunnel-auth header, so the diagnosis heuristic differs,
// but the envelope (ok/checked/diagnosis/reachable/message) matches so the
// wizard can render both providers' probes identically.
// ---------------------------------------------------------------------------

const CLOUDFLARE_PUBLIC_PROBE_TIMEOUT_MS = 8000;

function cloudflarePublicProbeDiagnosis(status, wwwAuthenticate, location) {
  const auth = String(wwwAuthenticate || '');
  const redirect = String(location || '');
  if ((status === 302 || status === 403) && (/cloudflareaccess\.com/i.test(redirect) || /CF-Access/i.test(auth))) {
    return {
      diagnosis: 'access_auth_required',
      blocked_by_access: true,
      ctm_reachable: false,
      message: 'Cloudflare Access is gating this hostname and redirected the browser to sign in before CTM received the request.',
    };
  }
  if (status >= 200 && status < 300) {
    return {
      diagnosis: 'ctm_reachable',
      blocked_by_access: false,
      ctm_reachable: true,
      message: 'The Cloudflare hostname reached CTM.',
    };
  }
  return {
    diagnosis: status ? 'unexpected_http_status' : 'no_http_status',
    blocked_by_access: false,
    ctm_reachable: false,
    message: status
      ? `The Cloudflare hostname responded with HTTP ${status}; CTM did not confirm a normal response.`
      : 'The Cloudflare hostname did not return an HTTP status.',
  };
}

async function probeCloudflarePublicAccess(hostname, options = {}) {
  const checkedAt = new Date().toISOString();
  const host = normalizeHostname(hostname);
  if (!host) {
    return {
      ok: false,
      checked: false,
      checked_at: checkedAt,
      diagnosis: 'not_configured',
      reachable: false,
      ctm_reachable: false,
      blocked_by_access: false,
      message: 'No Cloudflare hostname is configured yet.',
    };
  }

  const url = `https://${host}/m/`;
  const fetchImpl = options.fetch || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      checked: false,
      checked_at: checkedAt,
      url,
      diagnosis: 'probe_unsupported',
      reachable: false,
      ctm_reachable: false,
      blocked_by_access: false,
      message: 'This Node runtime cannot run the Cloudflare hostname check because fetch is unavailable.',
    };
  }

  const timeoutMs = Number(options.timeoutMs || CLOUDFLARE_PUBLIC_PROBE_TIMEOUT_MS);
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;
  if (timer && typeof timer.unref === 'function') timer.unref();

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller ? controller.signal : undefined,
      headers: { Accept: 'text/html', 'Cache-Control': 'no-cache' },
    });
    try {
      if (response && response.body && typeof response.body.cancel === 'function') {
        const cancelled = response.body.cancel();
        if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(() => {});
      }
    } catch { /* best-effort body drain */ }
    const status = Number((response && response.status) || 0);
    const wwwAuthenticate = response && response.headers && typeof response.headers.get === 'function'
      ? String(response.headers.get('www-authenticate') || '')
      : '';
    const location = response && response.headers && typeof response.headers.get === 'function'
      ? String(response.headers.get('location') || '')
      : '';
    const diagnosis = cloudflarePublicProbeDiagnosis(status, wwwAuthenticate, location);
    return {
      ok: true,
      checked: true,
      checked_at: checkedAt,
      url,
      status,
      status_text: String((response && response.statusText) || ''),
      reachable: true,
      www_authenticate: wwwAuthenticate.slice(0, 160),
      location: location ? location.split('?')[0].slice(0, 240) : '',
      ...diagnosis,
    };
  } catch (err) {
    const aborted = err && err.name === 'AbortError';
    return {
      ok: false,
      checked: true,
      checked_at: checkedAt,
      url,
      diagnosis: aborted ? 'timeout' : 'network_error',
      reachable: false,
      ctm_reachable: false,
      blocked_by_access: false,
      error: String(err?.message || err || 'Cloudflare hostname check failed.').slice(0, 500),
      message: aborted
        ? 'The Cloudflare hostname check timed out before CTM could be reached.'
        : 'The Cloudflare hostname could not be reached.',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
// @a4-epilogue-begin
module.exports = {
  UUID_RE, defaultExecFile, splitList, normalizeHostname, normalizeEmail, normalizeAccountId, normalizeZoneId,
  normalizeTunnelId, safeTunnelName, safeLabelPart, managedStatePath, loadManagedTunnelState,
  writeManagedTunnelState, detectManagedCloudflaredTunnel, stopCloudflaredTunnel, resolveCloudflaredBinary,
  cloudflaredLaunchdPlist, buildCloudflareFallbackSetup, cloudflaredLoginCertCandidates,
  parseCloudflaredLoginProcesses, detectCloudflaredLoginProcess, detectCloudflaredSetup,
  checkCloudflareTunnelSignin, detectCloudflareTunnelSetup, probeCloudflarePublicAccess,
};
