'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  applyCloudflareFallbackSetup,
  buildCloudflareFallbackSetup,
  checkCloudflareTunnelSignin,
  cloudflaredLoginCertCandidates,
  detectCloudflareTunnelSetup,
  detectCloudflaredLoginProcess,
  detectCloudflaredSetup,
  parseCloudflaredLoginProcesses,
  probeCloudflarePublicAccess,
  provisionCloudflareAccess,
  resolveCloudflareZone,
  stopCloudflaredTunnel,
} = require('../lib/cloudflare-setup');

function writeManagedState(configDir, state) {
  const statePath = path.join(configDir, 'cloudflared', 'managed-tunnel.json');
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ version: 1, ...state }, null, 2));
  return statePath;
}

test('buildCloudflareFallbackSetup builds exact tunnel config and CTM settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-'));
  const setup = buildCloudflareFallbackSetup({
    hostname: 'https://ctm.example.com/m/',
    team_domain: 'team.cloudflareaccess.com',
    aud: 'aud-ctm-phone',
    allowed_email: 'Owner@Example.com',
    tunnel_id: '5e558a02-5e55-4b78-8d7b-f620dc57b7a0',
  }, {
    configDir: dir,
    port: 4265,
    homeDir: path.join(dir, 'home'),
  });

  assert.equal(setup.hostname, 'ctm.example.com');
  assert.equal(setup.origin, 'https://ctm.example.com');
  assert.equal(setup.mobile_url, 'https://ctm.example.com/m/');
  assert.equal(setup.local_service, 'http://127.0.0.1:4265');
  assert.equal(setup.tunnel_name, 'ctm-ctm-example-com');
  assert.match(setup.config_path, /cloudflared\/ctm-ctm-example-com\.yml$/);
  assert.equal(setup.access.enabled, true);
  assert.equal(setup.access.team_domain, 'team.cloudflareaccess.com');
  assert.equal(setup.access.aud, 'aud-ctm-phone');
  assert.deepEqual(setup.access.allowed_emails, ['owner@example.com']);
  assert.deepEqual(setup.env.CTM_ALLOWED_ORIGINS, 'https://ctm.example.com');
  assert.deepEqual(setup.commands.route_dns.argv, [
    'cloudflared',
    'tunnel',
    'route',
    'dns',
    '5e558a02-5e55-4b78-8d7b-f620dc57b7a0',
    'ctm.example.com',
  ]);
  assert.match(setup.config_content, /hostname: ctm\.example\.com/);
  assert.match(setup.config_content, /service: http:\/\/127\.0\.0\.1:4265/);
});

test('buildCloudflareFallbackSetup keeps remote token files inside cloudflared config dir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-token-'));
  const tunnelId = '5e558a02-5e55-4b78-8d7b-f620dc57b7a0';
  const setup = buildCloudflareFallbackSetup({
    hostname: 'ctm.example.com',
    team_domain: 'team.cloudflareaccess.com',
    aud: 'aud-ctm-phone',
    allowed_email: 'owner@example.com',
    tunnel_id: tunnelId,
    remote_config: true,
    tunnel_token_file: '/tmp/cloudflared-token-escape',
  }, {
    configDir: dir,
    homeDir: path.join(dir, 'home'),
  });

  const expectedTokenFile = path.join(dir, 'cloudflared', `${tunnelId}.token`);
  assert.equal(setup.token_file, expectedTokenFile);
  assert.deepEqual(setup.commands.run.argv, [
    'cloudflared',
    'tunnel',
    '--no-autoupdate',
    'run',
    '--token-file',
    expectedTokenFile,
  ]);
});

test('detectCloudflaredSetup handles missing CLI without throwing', async () => {
  const setup = await detectCloudflaredSetup({
    execFile: async () => {
      const err = new Error('missing');
      err.code = 'ENOENT';
      throw err;
    },
  });

  assert.equal(setup.installed, false);
  assert.equal(setup.available, false);
  assert.equal(setup.error_code, 'cloudflared_cli_missing');
});

test('detectCloudflaredSetup reports Cloudflare login cert paths', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-home-'));
  const envCert = path.join(dir, 'custom-origin-cert.pem');
  const setup = await detectCloudflaredSetup({
    homeDir: dir,
    env: { TUNNEL_ORIGIN_CERT: envCert },
    execFile: async () => ({ stdout: 'cloudflared version 2026.4.0' }),
    fs: {
      ...fs,
      existsSync(file) {
        return String(file) === envCert;
      },
    },
  });

  assert.equal(setup.login_cert_exists, true);
  assert.equal(setup.login_cert_path, envCert);
  assert.deepEqual(setup.login_cert_checked_paths, [
    envCert,
    path.join(dir, '.cloudflared', 'cert.pem'),
  ]);
  assert.deepEqual(cloudflaredLoginCertCandidates(dir, { TUNNEL_ORIGIN_CERT: '~/cf-cert.pem' }), [
    path.join(dir, 'cf-cert.pem'),
    path.join(dir, '.cloudflared', 'cert.pem'),
  ]);
});

test('detectCloudflaredSetup reports an active cloudflared login process', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-home-'));
  const setup = await detectCloudflaredSetup({
    homeDir: dir,
    execFile: async (bin) => {
      if (bin === 'pgrep') {
        return {
          stdout: [
            '123 cloudflared tunnel login',
            '124 cloudflared tunnel list',
            '125 /bin/zsh -c something else',
          ].join('\n'),
        };
      }
      return { stdout: 'cloudflared version 2026.4.0' };
    },
  });

  assert.equal(setup.login_cert_exists, false);
  assert.equal(setup.login_process_running, true);
  assert.equal(setup.login_process_count, 1);
  assert.deepEqual(parseCloudflaredLoginProcesses('123 cloudflared tunnel login\n124 cloudflared tunnel list'), [
    '123 cloudflared tunnel login',
  ]);
});

test('detectCloudflaredLoginProcess ignores unavailable process scanners', async () => {
  const result = await detectCloudflaredLoginProcess({
    execFile: async () => {
      const err = new Error('missing pgrep');
      err.code = 'ENOENT';
      throw err;
    },
  });

  assert.deepEqual(result, { running: false, count: 0 });
});

test('provisionCloudflareAccess creates self-hosted app and owner email policy', async () => {
  const calls = [];
  const result = await provisionCloudflareAccess({
    api_token: 'cf-test-token',
    account_id: 'account123',
    hostname: 'ctm.example.com',
    allowed_email: 'owner@example.com',
  }, {
    fetch: async (url, options) => {
      calls.push({ url: String(url), options });
      assert.equal(options.headers.Authorization, 'Bearer cf-test-token');
      if (String(url).endsWith('/access/apps')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            result: { id: 'app123', aud: 'aud-from-api', domain: 'ctm.example.com' },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          success: true,
          result: { id: 'policy123' },
        }),
      };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.app_id, 'app123');
  assert.equal(result.policy_id, 'policy123');
  assert.equal(result.aud, 'aud-from-api');
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    domain: 'ctm.example.com',
    type: 'self_hosted',
    name: 'CTM Phone',
    app_launcher_visible: false,
    session_duration: '24h',
  });
  assert.deepEqual(JSON.parse(calls[1].options.body), {
    name: 'CTM owner',
    decision: 'allow',
    include: [{ email: { email: 'owner@example.com' } }],
    precedence: 1,
    session_duration: '24h',
  });
});

test('resolveCloudflareZone explains missing parent domain prerequisite', async () => {
  const result = await resolveCloudflareZone({
    api_token: 'cf-test-token',
    hostname: 'ctm.memda.sh',
  }, {
    fetch: async () => ({
      ok: true,
      json: async () => ({ success: true, result: [] }),
    }),
  });

  assert.equal(result.ok, false);
  assert.equal(result.error_code, 'cloudflare_zone_not_found');
  assert.match(result.error, /memda\.sh for ctm\.memda\.sh/);
  assert.match(result.error, /automatic domain add/);
  assert.match(result.error, /registrar nameservers/);
});

test('applyCloudflareFallbackSetup uses fixed cloudflared argv and writes local config', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-'));
  const calls = [];
  const result = await applyCloudflareFallbackSetup({
    hostname: 'ctm.example.com',
    team_domain: 'team.cloudflareaccess.com',
    aud: 'aud-ctm-phone',
    allowed_email: 'owner@example.com',
    run_cloudflared: true,
    route_dns: true,
  }, {
    configDir: dir,
    port: 4265,
    homeDir: path.join(dir, 'home'),
    platform: 'darwin',
    where: () => '/opt/homebrew/bin/cloudflared',
    execFile: async (file, args) => {
      calls.push([file, args]);
      if (file === 'launchctl') return { stdout: 'OK' };
      if (args[0] === '--version') return { stdout: 'cloudflared version 2026.4.0' };
      if (args[0] === 'tunnel' && args[1] === 'create') {
        return { stdout: 'Created tunnel ctm-ctm-example-com with id 5e558a02-5e55-4b78-8d7b-f620dc57b7a0' };
      }
      if (args[0] === 'tunnel' && args[1] === 'route') return { stdout: 'OK' };
      throw new Error('unexpected command');
    },
    fs: {
      ...fs,
      existsSync(file) {
        if (String(file).endsWith(path.join('.cloudflared', 'cert.pem'))) return true;
        return fs.existsSync(file);
      },
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.tunnel_id, '5e558a02-5e55-4b78-8d7b-f620dc57b7a0');
  assert.equal(result.config_written, true);
  assert.equal(result.managed_tunnel.running, true);
  assert.equal(result.managed_tunnel.mode, 'launchd');
  assert.deepEqual(calls.map((call) => call[1]), [
    ['-fl', 'cloudflared'],
    ['--version'],
    ['tunnel', 'create', 'ctm-ctm-example-com'],
    ['tunnel', 'route', 'dns', '5e558a02-5e55-4b78-8d7b-f620dc57b7a0', 'ctm.example.com'],
    ['unload', result.managed_tunnel.plist_path],
    ['load', result.managed_tunnel.plist_path],
  ]);
  assert.equal(fs.existsSync(result.config_path), true);
  assert.match(fs.readFileSync(result.config_path, 'utf8'), /tunnel: 5e558a02-5e55-4b78-8d7b-f620dc57b7a0/);
  assert.equal(fs.existsSync(result.managed_tunnel.plist_path), true);
  assert.match(fs.readFileSync(result.managed_tunnel.plist_path, 'utf8'), /KeepAlive/);
  assert.equal(fs.existsSync(path.join(dir, 'cloudflared', 'managed-tunnel.json')), true);
});

test('applyCloudflareFallbackSetup supervises cloudflared via a systemd user unit on Linux', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-linux-'));
  const homeDir = path.join(dir, 'home');
  const calls = [];
  const result = await applyCloudflareFallbackSetup({
    hostname: 'ctm.example.com',
    team_domain: 'team.cloudflareaccess.com',
    aud: 'aud-ctm-phone',
    allowed_email: 'owner@example.com',
    run_cloudflared: true,
    route_dns: true,
  }, {
    configDir: dir,
    port: 4265,
    homeDir,
    platform: 'linux',
    execFile: async (file, args) => {
      calls.push([file, args]);
      if (file === 'which') return { stdout: '/usr/local/bin/cloudflared\n' };
      if (file === 'systemctl') return { stdout: args.includes('is-active') ? 'active\n' : '' };
      if (args[0] === '--version') return { stdout: 'cloudflared version 2026.4.0' };
      if (args[0] === 'tunnel' && args[1] === 'create') {
        return { stdout: 'Created tunnel ctm-ctm-example-com with id 5e558a02-5e55-4b78-8d7b-f620dc57b7a0' };
      }
      if (args[0] === 'tunnel' && args[1] === 'route') return { stdout: 'OK' };
      throw new Error('unexpected command');
    },
    fs: {
      ...fs,
      existsSync(file) {
        if (String(file).endsWith(path.join('.cloudflared', 'cert.pem'))) return true;
        return fs.existsSync(file);
      },
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.tunnel_id, '5e558a02-5e55-4b78-8d7b-f620dc57b7a0');
  assert.equal(result.managed_tunnel.mode, 'systemd-user');
  assert.equal(result.managed_tunnel.running, true);
  assert.match(result.managed_tunnel.unit_path, /\.config\/systemd\/user\/ctm-cloudflared-ctm-ctm-example-com\.service$/);
  const systemctlCalls = calls.filter(([file]) => file === 'systemctl').map(([, args]) => args);
  assert.deepEqual(systemctlCalls, [
    ['--user', 'daemon-reload'],
    ['--user', 'enable', '--now', 'ctm-cloudflared-ctm-ctm-example-com.service'],
    ['--user', 'is-active', 'ctm-cloudflared-ctm-ctm-example-com.service'],
  ]);
  assert.equal(fs.existsSync(result.managed_tunnel.unit_path), true);
  const unitContent = fs.readFileSync(result.managed_tunnel.unit_path, 'utf8');
  assert.match(unitContent, /ExecStart=.*cloudflared/);
  assert.match(unitContent, /Restart=on-failure/);
  assert.match(unitContent, /WantedBy=default\.target/);
  assert.equal(fs.existsSync(path.join(dir, 'cloudflared', 'managed-tunnel.json')), true);
});

test('applyCloudflareFallbackSetup provisions remote tunnel via API without login cert', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-api-'));
  const calls = [];
  const fetchCalls = [];
  const result = await applyCloudflareFallbackSetup({
    hostname: 'ctm.example.com',
    team_domain: 'team.cloudflareaccess.com',
    allowed_email: 'owner@example.com',
    api_token: 'cf-test-token',
    account_id: 'account123',
    provision_access: true,
    run_cloudflared: true,
    route_dns: true,
  }, {
    configDir: dir,
    port: 4265,
    homeDir: path.join(dir, 'home'),
    platform: 'darwin',
    execFile: async (file, args) => {
      calls.push([file, args]);
      if (file === 'pgrep') return { stdout: '' };
      if (file === 'which') return { stdout: '/opt/homebrew/bin/cloudflared\n' };
      if (file === 'launchctl') return { stdout: 'OK' };
      if (args[0] === '--version') return { stdout: 'cloudflared version 2026.4.0' };
      throw new Error(`unexpected command ${file} ${args.join(' ')}`);
    },
    fetch: async (url, options) => {
      fetchCalls.push({ url: String(url), options });
      const u = String(url);
      if (u.endsWith('/access/apps')) {
        return { ok: true, json: async () => ({ success: true, result: { id: 'app123', aud: 'aud-ctm-phone' } }) };
      }
      if (u.endsWith('/access/apps/app123/policies')) {
        return { ok: true, json: async () => ({ success: true, result: { id: 'policy123' } }) };
      }
      if (u.endsWith('/accounts/account123/cfd_tunnel')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            result: {
              id: '5e558a02-5e55-4b78-8d7b-f620dc57b7a0',
              account_tag: 'account123',
              token: 'remote-tunnel-token',
            },
          }),
        };
      }
      if (u.endsWith('/accounts/account123/cfd_tunnel/5e558a02-5e55-4b78-8d7b-f620dc57b7a0/configurations')) {
        return { ok: true, json: async () => ({ success: true, result: { id: 'config123' } }) };
      }
      if (u.includes('/zones?')) {
        return { ok: true, json: async () => ({ success: true, result: [{ id: 'zone123', name: 'example.com' }] }) };
      }
      if (u.includes('/zones/zone123/dns_records?')) {
        return { ok: true, json: async () => ({ success: true, result: [] }) };
      }
      if (u.endsWith('/zones/zone123/dns_records')) {
        return { ok: true, json: async () => ({ success: true, result: { id: 'dns123' } }) };
      }
      throw new Error(`unexpected fetch ${u}`);
    },
    fs: {
      ...fs,
      existsSync(file) {
        if (String(file).endsWith(path.join('.cloudflared', 'cert.pem'))) return false;
        return fs.existsSync(file);
      },
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.remote_config, true);
  assert.equal(result.tunnel_id, '5e558a02-5e55-4b78-8d7b-f620dc57b7a0');
  assert.equal(result.token_file_written, true);
  assert.match(result.commands.run.display, /--token-file/);
  assert.doesNotMatch(result.commands.run.display, /remote-tunnel-token/);
  assert.equal(fs.readFileSync(result.token_file, 'utf8').trim(), 'remote-tunnel-token');
  assert.equal(result.managed_tunnel.running, true);
  assert.equal(result.provisioned_tunnel.dns_record.record_id, 'dns123');
  assert.equal(fetchCalls.some((call) => call.url.includes('/cfd_tunnel/5e558a02-5e55-4b78-8d7b-f620dc57b7a0/configurations')), true);
  assert.equal(calls.some((call) => call[1][0] === 'tunnel' && call[1][1] === 'create'), false);
});

test('applyCloudflareFallbackSetup auto-discovers account id and team domain from Cloudflare API', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-api-discover-'));
  const fetchCalls = [];
  const result = await applyCloudflareFallbackSetup({
    hostname: 'ctm.example.com',
    allowed_email: 'owner@example.com',
    api_token: 'cf-test-token',
    provision_access: true,
    run_cloudflared: true,
    route_dns: true,
  }, {
    configDir: dir,
    port: 4265,
    homeDir: path.join(dir, 'home'),
    platform: 'darwin',
    execFile: async (file, args) => {
      if (file === 'pgrep') return { stdout: '' };
      if (file === 'which') return { stdout: '/opt/homebrew/bin/cloudflared\n' };
      if (file === 'launchctl') return { stdout: 'OK' };
      if (args[0] === '--version') return { stdout: 'cloudflared version 2026.4.0' };
      throw new Error(`unexpected command ${file} ${args.join(' ')}`);
    },
    fetch: async (url, options) => {
      fetchCalls.push({ url: String(url), options });
      const u = String(url);
      if (u.includes('/zones?')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            result: [{ id: 'zone123', name: 'example.com', account: { id: 'account123', name: 'Example Account' } }],
          }),
        };
      }
      if (u.endsWith('/accounts/account123/access/organizations')) {
        return { ok: true, json: async () => ({ success: true, result: { auth_domain: 'team.cloudflareaccess.com', name: 'Example Team' } }) };
      }
      if (u.endsWith('/access/apps')) {
        return { ok: true, json: async () => ({ success: true, result: { id: 'app123', aud: 'aud-ctm-phone' } }) };
      }
      if (u.endsWith('/access/apps/app123/policies')) {
        return { ok: true, json: async () => ({ success: true, result: { id: 'policy123' } }) };
      }
      if (u.endsWith('/accounts/account123/cfd_tunnel')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            result: {
              id: '5e558a02-5e55-4b78-8d7b-f620dc57b7a0',
              account_tag: 'account123',
              token: 'remote-tunnel-token',
            },
          }),
        };
      }
      if (u.endsWith('/accounts/account123/cfd_tunnel/5e558a02-5e55-4b78-8d7b-f620dc57b7a0/configurations')) {
        return { ok: true, json: async () => ({ success: true, result: { id: 'config123' } }) };
      }
      if (u.includes('/zones/zone123/dns_records?')) {
        return { ok: true, json: async () => ({ success: true, result: [] }) };
      }
      if (u.endsWith('/zones/zone123/dns_records')) {
        return { ok: true, json: async () => ({ success: true, result: { id: 'dns123' } }) };
      }
      throw new Error(`unexpected fetch ${u}`);
    },
    fs: {
      ...fs,
      existsSync(file) {
        if (String(file).endsWith(path.join('.cloudflared', 'cert.pem'))) return false;
        return fs.existsSync(file);
      },
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.cloudflare_context.account_id, 'account123');
  assert.equal(result.cloudflare_context.team_domain, 'team.cloudflareaccess.com');
  assert.equal(result.access.team_domain, 'team.cloudflareaccess.com');
  assert.equal(result.env.CTM_CF_ACCESS_TEAM_DOMAIN, 'team.cloudflareaccess.com');
  assert.equal(result.provisioned_access.aud, 'aud-ctm-phone');
  assert.equal(result.provisioned_tunnel.dns_record.record_id, 'dns123');
  assert.equal(fetchCalls.some((call) => call.url.endsWith('/accounts/account123/access/organizations')), true);
  assert.equal(fetchCalls.filter((call) => call.url.includes('/zones?')).length, 1);
});

test('applyCloudflareFallbackSetup creates missing Cloudflare zone and reports nameservers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-api-zone-'));
  const fetchCalls = [];
  const result = await applyCloudflareFallbackSetup({
    hostname: 'ctm.memda.sh',
    allowed_email: 'owner@example.com',
    api_token: 'cf-test-token',
    provision_access: true,
    run_cloudflared: true,
    route_dns: true,
    auto_create_zone: true,
  }, {
    configDir: dir,
    port: 4265,
    homeDir: path.join(dir, 'home'),
    platform: 'darwin',
    execFile: async (file, args) => {
      if (file === 'pgrep') return { stdout: '' };
      if (file === 'which') return { stdout: '/opt/homebrew/bin/cloudflared\n' };
      if (file === 'launchctl') return { stdout: 'OK' };
      if (args[0] === '--version') return { stdout: 'cloudflared version 2026.4.0' };
      throw new Error(`unexpected command ${file} ${args.join(' ')}`);
    },
    fetch: async (url, options) => {
      fetchCalls.push({ url: String(url), options });
      const u = String(url);
      if (u.includes('/zones?')) {
        return { ok: true, json: async () => ({ success: true, result: [] }) };
      }
      if (u.endsWith('/accounts?per_page=2')) {
        return { ok: true, json: async () => ({ success: true, result: [{ id: 'account123', name: 'Example Account' }] }) };
      }
      if (u.endsWith('/zones') && options.method === 'POST') {
        assert.deepEqual(JSON.parse(options.body), {
          name: 'memda.sh',
          account: { id: 'account123' },
          type: 'full',
        });
        return {
          ok: true,
          json: async () => ({
            success: true,
            result: {
              id: 'zone-memda',
              name: 'memda.sh',
              status: 'pending',
              name_servers: ['amy.ns.cloudflare.com', 'bob.ns.cloudflare.com'],
              account: { id: 'account123', name: 'Example Account' },
            },
          }),
        };
      }
      if (u.endsWith('/accounts/account123/access/organizations')) {
        return { ok: true, json: async () => ({ success: true, result: { auth_domain: 'team.cloudflareaccess.com', name: 'Example Team' } }) };
      }
      if (u.endsWith('/access/apps')) {
        return { ok: true, json: async () => ({ success: true, result: { id: 'app123', aud: 'aud-ctm-phone' } }) };
      }
      if (u.endsWith('/access/apps/app123/policies')) {
        return { ok: true, json: async () => ({ success: true, result: { id: 'policy123' } }) };
      }
      if (u.endsWith('/accounts/account123/cfd_tunnel')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            result: {
              id: '5e558a02-5e55-4b78-8d7b-f620dc57b7a0',
              account_tag: 'account123',
              token: 'remote-tunnel-token',
            },
          }),
        };
      }
      if (u.endsWith('/accounts/account123/cfd_tunnel/5e558a02-5e55-4b78-8d7b-f620dc57b7a0/configurations')) {
        return { ok: true, json: async () => ({ success: true, result: { id: 'config123' } }) };
      }
      if (u.includes('/zones/zone-memda/dns_records?')) {
        return { ok: true, json: async () => ({ success: true, result: [] }) };
      }
      if (u.endsWith('/zones/zone-memda/dns_records')) {
        return { ok: true, json: async () => ({ success: true, result: { id: 'dns123' } }) };
      }
      throw new Error(`unexpected fetch ${u}`);
    },
    fs: {
      ...fs,
      existsSync(file) {
        if (String(file).endsWith(path.join('.cloudflared', 'cert.pem'))) return false;
        return fs.existsSync(file);
      },
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.cloudflare_context.zone_id, 'zone-memda');
  assert.equal(result.cloudflare_context.zone_name, 'memda.sh');
  assert.equal(result.cloudflare_context.created_zone.name, 'memda.sh');
  assert.equal(result.cloudflare_context.created_zone.status, 'pending');
  assert.deepEqual(result.cloudflare_context.created_zone.name_servers, ['amy.ns.cloudflare.com', 'bob.ns.cloudflare.com']);
  assert.equal(result.cloudflare_context.team_domain, 'team.cloudflareaccess.com');
  assert.equal(result.provisioned_tunnel.dns_record.zone_id, 'zone-memda');
  assert.equal(result.provisioned_tunnel.dns_record.record_id, 'dns123');
  assert.equal(fetchCalls.filter((call) => call.url.includes('/zones?')).length, 2);
  assert.equal(fetchCalls.some((call) => call.url.endsWith('/accounts?per_page=2')), true);
});

// ---------------------------------------------------------------------------
// Teardown (stopCloudflaredTunnel) — both supervision modes + process
// ---------------------------------------------------------------------------

test('stopCloudflaredTunnel: no managed state -> a clean no-op, not an error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-stop-none-'));
  const result = await stopCloudflaredTunnel({ configDir: dir });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'none');
});

test('stopCloudflaredTunnel: launchd mode boots out the label and clears the state file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-stop-launchd-'));
  writeManagedState(dir, { mode: 'launchd', label: 'com.memda.ctm-cloudflared.test', hostname: 'ctm.example.com' });
  const calls = [];
  const result = await stopCloudflaredTunnel({
    configDir: dir,
    execFile: async (file, args) => {
      calls.push([file, args]);
      return { stdout: '', stderr: '' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'launchd');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'launchctl');
  assert.equal(calls[0][1][0], 'bootout');
  assert.match(calls[0][1][1], /^gui\/\d+\/com\.memda\.ctm-cloudflared\.test$/);
  assert.equal(fs.existsSync(path.join(dir, 'cloudflared', 'managed-tunnel.json')), false);
});

test('stopCloudflaredTunnel: launchd bootout on an already-stopped job still reports ok', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-stop-launchd-gone-'));
  writeManagedState(dir, { mode: 'launchd', label: 'com.memda.ctm-cloudflared.gone' });
  const result = await stopCloudflaredTunnel({
    configDir: dir,
    execFile: async () => {
      const err = new Error('Could not find service');
      err.stderr = 'Could not find service "com.memda.ctm-cloudflared.gone" in domain for user';
      throw err;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.already_stopped, true);
});

test('stopCloudflaredTunnel: systemd-user mode disables --now the unit and clears state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-stop-systemd-'));
  writeManagedState(dir, { mode: 'systemd-user', label: 'ctm-cloudflared-test', hostname: 'ctm.example.com' });
  const calls = [];
  const result = await stopCloudflaredTunnel({
    configDir: dir,
    execFile: async (file, args) => {
      calls.push([file, args]);
      return { stdout: '', stderr: '' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'systemd-user');
  assert.deepEqual(calls, [['systemctl', ['--user', 'disable', '--now', 'ctm-cloudflared-test.service']]]);
  assert.equal(fs.existsSync(path.join(dir, 'cloudflared', 'managed-tunnel.json')), false);
});

test('stopCloudflaredTunnel: systemd-user failure is reported without throwing and state is kept', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-stop-systemd-fail-'));
  writeManagedState(dir, { mode: 'systemd-user', label: 'ctm-cloudflared-test' });
  const result = await stopCloudflaredTunnel({
    configDir: dir,
    execFile: async () => { throw new Error('no such unit'); },
  });
  assert.equal(result.ok, false);
  assert.equal(fs.existsSync(path.join(dir, 'cloudflared', 'managed-tunnel.json')), true);
});

test('stopCloudflaredTunnel: process mode sends SIGTERM via the injected killProcess hook', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-stop-process-'));
  writeManagedState(dir, { mode: 'process', pid: 4242 });
  const killed = [];
  const result = await stopCloudflaredTunnel({
    configDir: dir,
    killProcess: (pid) => killed.push(pid),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(killed, [4242]);
  assert.equal(fs.existsSync(path.join(dir, 'cloudflared', 'managed-tunnel.json')), false);
});

test('stopCloudflaredTunnel: process mode treats ESRCH (already dead) as success', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-stop-process-dead-'));
  writeManagedState(dir, { mode: 'process', pid: 4242 });
  const result = await stopCloudflaredTunnel({
    configDir: dir,
    killProcess: () => { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); },
  });
  assert.equal(result.ok, true);
  assert.equal(result.already_stopped, true);
});

// ---------------------------------------------------------------------------
// probeCloudflarePublicAccess — self-probe parity with the Microsoft
// Dev Tunnel probe (bounded GET, manual redirects, structured diagnosis)
// ---------------------------------------------------------------------------

test('probeCloudflarePublicAccess: not_configured when no hostname is given', async () => {
  const result = await probeCloudflarePublicAccess('', {});
  assert.equal(result.ok, false);
  assert.equal(result.diagnosis, 'not_configured');
});

test('probeCloudflarePublicAccess: ctm_reachable on a normal 200 response', async () => {
  const result = await probeCloudflarePublicAccess('ctm.example.com', {
    fetch: async (url) => {
      assert.equal(String(url), 'https://ctm.example.com/m/');
      return { status: 200, statusText: 'OK', headers: { get: () => '' } };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.diagnosis, 'ctm_reachable');
  assert.equal(result.ctm_reachable, true);
});

test('probeCloudflarePublicAccess: access_auth_required when Cloudflare Access redirects to its login', async () => {
  const result = await probeCloudflarePublicAccess('ctm.example.com', {
    fetch: async () => ({
      status: 302,
      statusText: 'Found',
      headers: { get: (name) => (name === 'location' ? 'https://team.cloudflareaccess.com/cdn-cgi/access/login' : '') },
    }),
  });
  assert.equal(result.diagnosis, 'access_auth_required');
  assert.equal(result.blocked_by_access, true);
  assert.equal(result.ctm_reachable, false);
});

test('probeCloudflarePublicAccess: network_error on a fetch rejection', async () => {
  const result = await probeCloudflarePublicAccess('ctm.example.com', {
    fetch: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.diagnosis, 'network_error');
  assert.match(result.error, /ECONNREFUSED/);
});

test('probeCloudflarePublicAccess: unexpected_http_status on an unrecognized status', async () => {
  const result = await probeCloudflarePublicAccess('ctm.example.com', {
    fetch: async () => ({ status: 500, statusText: 'Internal Server Error', headers: { get: () => '' } }),
  });
  assert.equal(result.diagnosis, 'unexpected_http_status');
  assert.equal(result.ctm_reachable, false);
});

// ---------------------------------------------------------------------------
// signin/setup adapters for lib/golive-plan.js's method:'cloudflare'
// ---------------------------------------------------------------------------

test('checkCloudflareTunnelSignin: signed_in via an API token even without a login cert', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-signin-token-'));
  const result = await checkCloudflareTunnelSignin(
    { api_token: 'cf-test-token' },
    { homeDir: dir, configDir: dir, execFile: async () => ({ stdout: 'cloudflared version 2026.4.0' }) },
  );
  assert.equal(result.signed_in, true);
  assert.equal(result.method, 'api_token');
});

test('checkCloudflareTunnelSignin: not signed in with no token, cert, or managed tunnel token file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-signin-none-'));
  const result = await checkCloudflareTunnelSignin({}, {
    homeDir: dir,
    configDir: dir,
    execFile: async () => ({ stdout: 'cloudflared version 2026.4.0' }),
  });
  assert.equal(result.signed_in, false);
  assert.match(result.error, /No Cloudflare/);
});

test('checkCloudflareTunnelSignin: reports the cloudflared-missing error rather than claiming signed out', async () => {
  const result = await checkCloudflareTunnelSignin({}, {
    execFile: async () => {
      const err = new Error('missing');
      err.code = 'ENOENT';
      throw err;
    },
  });
  assert.equal(result.signed_in, false);
  assert.match(result.error, /not installed/);
});

test('detectCloudflareTunnelSetup: mirrors devtunnel detectSetup shape (signed_in + managed_tunnel)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-detect-'));
  writeManagedState(dir, { mode: 'systemd-user', label: 'ctm-cloudflared-test', running: true, origin: 'https://ctm.example.com' });
  const result = await detectCloudflareTunnelSetup(
    { api_token: 'cf-test-token' },
    {
      homeDir: dir,
      configDir: dir,
      execFile: async (file, args) => {
        if (file === 'systemctl') return { stdout: 'active\n' };
        return { stdout: 'cloudflared version 2026.4.0' };
      },
    },
  );
  assert.equal(result.signed_in, true);
  assert.equal(result.managed_tunnel.configured, true);
  assert.equal(result.managed_tunnel.running, true);
});

// ---------------------------------------------------------------------------
// Access-app-first ordering
// ---------------------------------------------------------------------------

test('applyCloudflareFallbackSetup: refuses to publish a hostname route without Access configured first', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-access-first-'));
  const result = await applyCloudflareFallbackSetup({
    hostname: 'ctm.example.com',
    allowed_email: 'owner@example.com',
    run_cloudflared: true,
    route_dns: true,
  }, {
    configDir: dir,
    homeDir: path.join(dir, 'home'),
    execFile: async () => { throw new Error('no command should run before the Access-app-first gate'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'access_app_required_first');
  assert.equal(result.error_code, 'access_app_required_first');
  assert.match(result.error, /Access application/);
});

test('applyCloudflareFallbackSetup: proceeds normally once team_domain/aud are present', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-cf-access-ok-'));
  const result = await applyCloudflareFallbackSetup({
    hostname: 'ctm.example.com',
    team_domain: 'team.cloudflareaccess.com',
    aud: 'aud-ctm-phone',
    allowed_email: 'owner@example.com',
  }, {
    configDir: dir,
    homeDir: path.join(dir, 'home'),
  });
  assert.equal(result.ok, true);
});
