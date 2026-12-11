'use strict';

// Setup-network-access route stub, extracted verbatim from
// scenarios/setup-network-access.spec.js (WP-P4d) so that frozen spec shrinks and the
// plugin-access spec (scenarios/setup-plugin-access.spec.js) can share one stub.
// Pure move: same code, no behaviour change.

function networkPayload(options = {}) {
  const ready = options.ready !== false;
  const cloudflareManaged = options.cloudflareManaged !== false;
  return {
    host: ready ? '100.64.0.1' : '127.0.0.1',
    requested_host: ready ? '100.64.0.1' : '127.0.0.1',
    port: 3456,
    scheme: ready ? 'https' : 'http',
    current_origin: ready ? 'https://example-host.tail0000.ts.net:3456' : 'http://127.0.0.1:3456',
    candidates: [
      { value: '127.0.0.1', label: 'Localhost only', family: 'IPv4', interface: 'lo0', kind: 'loopback' },
      { value: '100.64.0.1', label: 'utun0 100.64.0.1', family: 'IPv4', interface: 'utun0', kind: 'tailscale' },
    ],
    tls: ready
      ? { enabled: true, configured: true, cert_path: '/tmp/ctm.crt', key_path: '/tmp/ctm.key' }
      : { enabled: false, configured: false, cert_path: '', key_path: '' },
    allowed_origins: ready ? ['https://example-host.tail0000.ts.net:3456'] : [],
    microsoft_dev_tunnel: {
      installed: true,
      available: true,
      signed_in: true,
      account: { display: 'owner@example.com' },
      version: 'Microsoft Dev Tunnel 1.0.0',
      origin: 'https://ctmtest-3456.usw2.devtunnels.ms',
      mobile_url: 'https://ctmtest-3456.usw2.devtunnels.ms/m/',
      inspect_url: 'https://ctmtest-3456-inspect.usw2.devtunnels.ms/',
      tunnel_id: 'ctmtest',
      commands: {
        login: { display: 'devtunnel user login' },
        host_temporary: { display: 'devtunnel host -p 3456 --protocol http --expiration 30d' },
      },
      managed_tunnel: {
        configured: true,
        desired_running: true,
        running: true,
        pid: 1234,
        tunnel_id: 'ctmtest',
        origin: 'https://ctmtest-3456.usw2.devtunnels.ms',
        mobile_url: 'https://ctmtest-3456.usw2.devtunnels.ms/m/',
        inspect_url: 'https://ctmtest-3456-inspect.usw2.devtunnels.ms/',
        run_command: 'devtunnel host ctmtest',
        access: {
          mode: 'ctm_authenticated',
          status: 'ctm_authenticated',
          anonymous_connect: true,
          stale_anonymous_access: false,
          needs_private_reset: false,
          port: 3456,
        },
      },
      keep_awake: {
        configured: false,
        enabled: false,
        running: false,
        supported: true,
      },
      traffic: {
        entries: [
          { at: '2026-05-09T12:00:00.000Z', method: 'GET', path: '/m/', status: 200, duration_ms: 14, host: 'ctmtest-3456.usw2.devtunnels.ms' },
        ],
      },
    },
    tailscale: {
      installed: true,
      available: true,
      dns_name: 'example-host.tail0000.ts.net',
      host: '100.64.0.1',
      origin: 'https://example-host.tail0000.ts.net:3456',
      mobile_url: 'https://example-host.tail0000.ts.net:3456/m/',
      cert_path: '/tmp/ctm.crt',
      key_path: '/tmp/ctm.key',
      cert_exists: ready,
      key_exists: ready,
      cert_command_display: 'tailscale cert --cert-file /tmp/ctm.crt --key-file /tmp/ctm.key example-host.tail0000.ts.net',
    },
    cloudflare_access: {
      enabled: true,
      configured: true,
      hosts: ['ctm.example.com'],
      team_domain: 'team.cloudflareaccess.com',
      aud: 'aud-ctm-phone',
      allowed_emails: ['owner@example.com'],
      jwks_url: 'https://team.cloudflareaccess.com/cdn-cgi/access/certs',
    },
    cloudflare_automation: {
      installed: true,
      available: true,
      version: 'cloudflared version 2026.4.0',
      login_cert_exists: true,
      login_command: {
        display: 'cloudflared tunnel login',
      },
      managed_tunnel: cloudflareManaged
        ? {
            configured: true,
            running: true,
            mode: 'launchd',
            label: 'com.memda.ctm-cloudflared.ctm-ctm-example-com',
            hostname: 'ctm.example.com',
            origin: 'https://ctm.example.com',
            mobile_url: 'https://ctm.example.com/m/',
            tunnel_id: '5e558a02-5e55-4b78-8d7b-f620dc57b7a0',
            run_command: 'cloudflared tunnel --config /tmp/cloudflared/ctm-ctm-example-com.yml run 5e558a02-5e55-4b78-8d7b-f620dc57b7a0',
          }
        : { configured: false, running: false },
    },
    ...(options.network || {}),
  };
}

async function routeSetupBase(page, options = {}) {
  await page.route('**/api/auth/owner/status', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ configured: false, enabled: false, loginAvailable: false, state: 'unconfigured' }),
  }));
  let networkReady = options.ready !== false;
  let savedNetwork = {};
  let microsoftState = options.network && options.network.microsoft_dev_tunnel
    ? JSON.parse(JSON.stringify(options.network.microsoft_dev_tunnel))
    : null;
  let networkSaveRequests = 0;
  let lastNetworkSavePayload = null;
  let tailscaleAutoRequests = 0;
  let deviceClaimRequests = 0;
  let lastDeviceClaimPayload = null;
  let deviceClaimPatchRequests = 0;
  let lastDeviceClaimPatchPayload = null;
  let deviceDeleteRequests = 0;
  let duplicateRevokeRequests = 0;
  let remoteClaimRequests = 0;
  let microsoftInstallRequests = 0;
  let microsoftLoginRequests = 0;
  let microsoftLoginCheckRequests = 0;
  let microsoftLogoutRequests = 0;
  let microsoftStartRequests = 0;
  let microsoftProgressRequests = 0;
  let microsoftKeepAwakeRequests = 0;
  let microsoftRecoverRequests = 0;
  let microsoftResetPrivateRequests = 0;
  let microsoftProbeRequests = 0;
  let gwsAccountsRequests = 0;
  let lastMicrosoftLoginPayload = null;
  let microsoftInstallProgress = options.microsoftInstallProgress
    ? JSON.parse(JSON.stringify(options.microsoftInstallProgress))
    : { running: false, configured: false, tail: '' };
  let microsoftLoginProgress = options.microsoftLoginProgress
    ? JSON.parse(JSON.stringify(options.microsoftLoginProgress))
    : { running: false, configured: false, tail: '' };
  const settings = { ...(options.settings || {}) };
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const defaultAuthDevices = () => [
    {
      id: 'device_1',
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      authorization_status: 'authorized',
      connection_status: 'connected',
      connected_now: true,
      device_hint: 'iPhone Safari',
      credential_origins: ['https://ctm.example.com'],
      duplicate_count: 2,
      last_used_at: Date.now(),
    },
    {
      id: 'device_old',
      label: 'Owner iPhone',
      scopes: ['read', 'respond'],
      authorization_status: 'authorized',
      connection_status: 'offline',
      connected_now: false,
      device_hint: 'iPhone Safari',
      credential_origins: ['https://old.example.com'],
      duplicate_count: 2,
      duplicate_of: 'device_1',
      superseded_by: 'device_1',
      last_used_at: Date.now() - 86400000,
    },
  ];
  const defaultRemoteDevices = () => [{
    id: 'device_1',
    label: 'Owner iPhone',
    scopes: ['read', 'respond'],
    authorization_status: 'authorized',
    connection_status: 'connected',
    connected_now: true,
    device_hint: 'iPhone Safari',
    last_used_at: Date.now(),
  }];
  let authDevices = clone(options.authDevices || defaultAuthDevices());
  let remoteDevices = clone(options.remoteDevices || defaultRemoteDevices());
  const markDeviceRemoved = (deviceId) => {
    const removedAt = Date.now();
    for (const collection of [authDevices, remoteDevices]) {
      for (const device of collection) {
        if (device.id !== deviceId) continue;
        device.authorization_status = 'revoked';
        device.connection_status = 'revoked';
        device.connected_now = false;
        device.revoked_at = device.revoked_at || removedAt;
      }
    }
  };
  let microsoftKeepAwake = (options.microsoftKeepAwake && JSON.parse(JSON.stringify(options.microsoftKeepAwake))) || {
    configured: false,
    enabled: false,
    running: false,
    supported: true,
  };
  const microsoftReadyState = () => {
    const origin = 'https://ctmtest-3456.usw2.devtunnels.ms';
    return {
      installed: true,
      available: true,
      signed_in: true,
      account: { display: 'owner@example.com' },
      version: 'Microsoft Dev Tunnel 1.0.0',
      origin,
      mobile_url: `${origin}/m/`,
      inspect_url: 'https://ctmtest-3456-inspect.usw2.devtunnels.ms/',
      tunnel_id: 'ctmtest',
      commands: {
        install: { display: 'brew install --cask devtunnel' },
        login: { display: 'devtunnel user login' },
        host_temporary: { display: 'devtunnel host -p 3456 --protocol http --expiration 30d' },
      },
      managed_tunnel: {
        configured: true,
        desired_running: true,
        running: true,
        pid: 1234,
        tunnel_id: 'ctmtest',
        origin,
        mobile_url: `${origin}/m/`,
        inspect_url: 'https://ctmtest-3456-inspect.usw2.devtunnels.ms/',
        run_command: 'devtunnel host ctmtest',
        access: {
          mode: 'ctm_authenticated',
          status: 'ctm_authenticated',
          anonymous_connect: true,
          stale_anonymous_access: false,
          needs_private_reset: false,
          port: 3456,
        },
      },
      keep_awake: microsoftKeepAwake,
      traffic: { entries: [] },
    };
  };
  const microsoftBaseState = () => ({
    installed: true,
    available: false,
    signed_in: false,
    account: null,
    version: 'Microsoft Dev Tunnel 1.0.0',
    origin: '',
    mobile_url: '',
    inspect_url: '',
    tunnel_id: '',
    commands: {
      install: { display: 'brew install --cask devtunnel' },
      login: { display: 'devtunnel user login' },
      host_temporary: { display: 'devtunnel host -p 3456 --protocol http --expiration 30d' },
    },
    managed_tunnel: { configured: false, running: false },
    keep_awake: microsoftKeepAwake,
    traffic: { entries: [] },
  });
  await page.route('**/api/settings**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'PUT') {
      Object.assign(settings, JSON.parse(request.postData() || '{}'));
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
      return;
    }
    const key = url.searchParams.get('key');
    if (key) {
      if (options.settingsDelayMs) await delay(options.settingsDelayMs);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ key, value: settings[key] ?? null }) });
      return;
    }
    const prefix = url.searchParams.get('prefix');
    if (prefix) {
      if (options.settingsDelayMs) await delay(options.settingsDelayMs);
      const body = {};
      for (const [k, v] of Object.entries(settings)) {
        if (k.startsWith(prefix)) body[k] = v;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(settings) });
  });
  await page.route('**/api/updates/check**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        currentVersion: '0.0.0-test',
        latestVersion: '0.0.0-test',
        updateAvailable: false,
      }),
    });
  });
  await page.route('**/api/setup/status', async (route) => {
    if (options.setupStatusDelayMs) await delay(options.setupStatusDelayMs);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        has_api_key: true,
        memda_provider: 'anthropic',
        memda_model: 'claude-haiku-4-5-20251001',
        owner_name: '',
        version: 'test',
        device_label: settings.ui_setup_device_label || 'Owner iPhone',
      }),
    });
  });
  await page.route('**/api/setup/providers', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        default_provider: 'anthropic',
        providers: [{ type: 'anthropic', enabled: true, has_key: true, model: 'claude-haiku-4-5-20251001', auth_method: 'api_key' }],
      }),
    });
  });
  await page.route('**/api/setup/network', async (route) => {
    if (route.request().method() === 'POST') {
      networkSaveRequests += 1;
      const payload = JSON.parse(route.request().postData() || '{}');
      lastNetworkSavePayload = payload;
      const origins = String(payload.allowed_origins || '')
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean);
      const tlsConfigured = !!(payload.tls_cert && payload.tls_key);
      const cloudflare = payload.cloudflare_access || {};
      savedNetwork = {
        host: payload.host || '127.0.0.1',
        requested_host: payload.host || '127.0.0.1',
        scheme: tlsConfigured ? 'https' : 'http',
        tls: {
          enabled: tlsConfigured,
          configured: tlsConfigured,
          cert_path: payload.tls_cert || '',
          key_path: payload.tls_key || '',
        },
        allowed_origins: origins,
        cloudflare_access: {
          enabled: !!cloudflare.enabled,
          configured: !!(cloudflare.enabled && cloudflare.hosts && cloudflare.team_domain && cloudflare.aud && cloudflare.allowed_emails),
          hosts: String(cloudflare.hosts || '').split(',').map((host) => host.trim()).filter(Boolean),
          team_domain: cloudflare.team_domain || '',
          aud: cloudflare.aud || '',
          allowed_emails: String(cloudflare.allowed_emails || '').split(',').map((email) => email.trim()).filter(Boolean),
          jwks_url: cloudflare.jwks_url || '',
        },
      };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, restart_scheduled: payload.restart !== false, restart_required: true }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(networkPayload({
        ready: networkReady,
        cloudflareManaged: options.cloudflareManaged,
        network: { ...(options.network || {}), ...(microsoftState ? { microsoft_dev_tunnel: microsoftState } : {}), ...savedNetwork },
      })),
    });
  });
  await page.route('**/api/setup/connection-health', async (route) => {
    const microsoftOrigin = 'https://ctmtest-3456.usw2.devtunnels.ms';
    const tailscaleOrigin = 'https://example-host.tail0000.ts.net:3456';
    const methods = networkReady ? [
      { method: 'microsoft', state: 'ok', detail: 'Connected.', origin: microsoftOrigin, pairable: true },
      { method: 'memda', state: options.remoteConnected ? 'ok' : 'not_configured', detail: '', origin: options.remoteConnected ? 'https://box-b.relay.example.test' : '', pairable: !!options.remoteConnected },
      { method: 'tailscale', state: 'ok', detail: 'Reachable on your tailnet with a verified HTTPS certificate.', origin: tailscaleOrigin, pairable: true },
    ] : [
      { method: 'microsoft', state: 'not_configured', detail: 'Tunnel not started yet.', origin: '', pairable: false },
      { method: 'memda', state: 'not_configured', detail: 'Memda Remote is not set up.', origin: '', pairable: false },
      { method: 'tailscale', state: 'not_configured', detail: 'Run auto setup to enable HTTPS for phones.', origin: '', pairable: false },
    ];
    const payload = options.connectionHealth || {
      ok: true,
      recommended: networkReady ? 'microsoft' : null,
      recommended_origin: networkReady ? microsoftOrigin : '',
      pairable_origins: networkReady ? [microsoftOrigin, tailscaleOrigin] : [],
      methods,
      transitions: [],
    };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(payload) });
  });
  await page.route('**/api/setup/network/tailscale-auto', async (route) => {
    tailscaleAutoRequests += 1;
    const payload = JSON.parse(route.request().postData() || '{}');
    if (options.markReadyAfterTailscaleAuto !== false) networkReady = true;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        payload,
        restart_scheduled: true,
        values: {
          host: '100.64.0.1',
          tls_cert: '/tmp/ctm.crt',
          tls_key: '/tmp/ctm.key',
          allowed_origins: ['https://example-host.tail0000.ts.net:3456'],
          mobile_url: 'https://example-host.tail0000.ts.net:3456/m/',
        },
      }),
    });
  });
  await page.route('**/api/setup/network/microsoft-dev-tunnel/start', async (route) => {
    microsoftStartRequests += 1;
    const payload = JSON.parse(route.request().postData() || '{}');
    const accessMode = payload.access_mode === 'private_microsoft' ? 'private_microsoft' : 'ctm_authenticated';
    const origin = 'https://ctmtest-3456.usw2.devtunnels.ms';
    microsoftState = microsoftReadyState();
    microsoftState.managed_tunnel.access = {
      mode: accessMode,
      status: accessMode,
      anonymous_connect: accessMode === 'ctm_authenticated',
      stale_anonymous_access: false,
      needs_private_reset: false,
      port: 3456,
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        restart_scheduled: false,
        values: {
          allowed_origins: ['https://example-host.tail0000.ts.net:3456', origin],
          origin,
          mobile_url: `${origin}/m/`,
          inspect_url: 'https://ctmtest-3456-inspect.usw2.devtunnels.ms/',
          tunnel_id: 'ctmtest',
          managed_tunnel: {
            configured: true,
            desired_running: true,
            running: true,
            origin,
            mobile_url: `${origin}/m/`,
            inspect_url: 'https://ctmtest-3456-inspect.usw2.devtunnels.ms/',
            run_command: 'devtunnel host ctmtest',
            access: microsoftState.managed_tunnel.access,
          },
          keep_awake: microsoftKeepAwake,
        },
        microsoft_dev_tunnel: microsoftState,
      }),
    });
  });
  await page.route('**/api/setup/network/microsoft-dev-tunnel/install', async (route) => {
    microsoftInstallRequests += 1;
    microsoftInstallProgress = {
      configured: true,
      running: false,
      exit_code: 0,
      command: 'brew install --cask devtunnel',
      tail: '==> Installing Microsoft Dev Tunnels\n==> Linking devtunnel',
      finished_at: '2026-05-10T12:00:00.000Z',
    };
    microsoftState = microsoftBaseState();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        install: microsoftInstallProgress,
        microsoft_dev_tunnel: microsoftState,
        progress: { install: microsoftInstallProgress, login: microsoftLoginProgress },
      }),
    });
  });
  await page.route('**/api/setup/network/microsoft-dev-tunnel/login', async (route) => {
    microsoftLoginRequests += 1;
    lastMicrosoftLoginPayload = JSON.parse(route.request().postData() || '{}');
    const deviceCode = lastMicrosoftLoginPayload.force_new ? 'NEW1-CODE' : 'TEST-CODE';
    microsoftState = microsoftState || microsoftBaseState();
    microsoftLoginProgress = {
      configured: true,
      running: options.microsoftLoginCompletes === false,
      provider: 'github',
      provider_label: 'GitHub',
      command: 'devtunnel user login -g -d',
      login_url: 'https://github.com/login/device',
      device_code: deviceCode,
      tail: 'Browse to https://github.com/login/device and enter the code: ' + deviceCode,
      finished_at: options.microsoftLoginCompletes === false ? '' : '2026-05-10T12:00:01.000Z',
      exit_code: options.microsoftLoginCompletes === false ? undefined : 0,
    };
    if (options.microsoftLoginCompletes !== false) {
      microsoftState = {
        ...microsoftState,
        available: true,
        signed_in: true,
        account: { display: 'owner@example.com' },
      };
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        login: { provider: 'github', provider_label: 'GitHub', command: 'devtunnel user login -g -d', running: true, pid: 1235 },
        progress: { install: microsoftInstallProgress, login: microsoftLoginProgress },
      }),
    });
  });
  await page.route('**/api/setup/network/microsoft-dev-tunnel/login/check', async (route) => {
    microsoftLoginCheckRequests += 1;
    microsoftState = {
      ...(microsoftState || microsoftBaseState()),
      available: true,
      signed_in: true,
      account: { display: 'owner@example.com' },
    };
    microsoftLoginProgress = {
      ...(microsoftLoginProgress || {}),
      configured: true,
      running: false,
      signed_in: true,
      account: { display: 'owner@example.com' },
      login_checked_at: '2026-05-10T12:00:02.000Z',
      verified_at: '2026-05-10T12:00:02.000Z',
      error: '',
      error_code: '',
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        signed_in: true,
        account: { display: 'owner@example.com' },
        setup: microsoftState,
        microsoft_dev_tunnel: microsoftState,
        login: microsoftLoginProgress,
        progress: { install: microsoftInstallProgress, login: microsoftLoginProgress },
      }),
    });
  });
  await page.route('**/api/setup/network/microsoft-dev-tunnel/logout', async (route) => {
    microsoftLogoutRequests += 1;
    microsoftState = {
      ...(microsoftState || microsoftReadyState()),
      available: false,
      signed_in: false,
      account: null,
    };
    microsoftLoginProgress = {
      configured: true,
      running: false,
      provider: 'github',
      provider_label: 'GitHub',
      command: 'devtunnel user logout',
      tail: 'Logged out',
      signed_out_at: '2026-05-10T12:00:00.500Z',
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        logout: microsoftLoginProgress,
        microsoft_dev_tunnel: microsoftState,
        setup: microsoftState,
        progress: { install: microsoftInstallProgress, login: microsoftLoginProgress },
      }),
    });
  });
  await page.route('**/api/setup/network/microsoft-dev-tunnel/progress', async (route) => {
    microsoftProgressRequests += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, progress: { install: microsoftInstallProgress, login: microsoftLoginProgress } }),
    });
  });
  await page.route('**/api/setup/network/microsoft-dev-tunnel/probe', async (route) => {
    microsoftProbeRequests += 1;
    const accessMode = (microsoftState && microsoftState.managed_tunnel && microsoftState.managed_tunnel.access && microsoftState.managed_tunnel.access.mode) || 'ctm_authenticated';
    const probe = options.microsoftProbe || {
      ok: true,
      checked: true,
      checked_at: '2026-05-10T12:00:02.000Z',
      url: 'https://ctmtest-3456.usw2.devtunnels.ms/m/',
      status: accessMode === 'private_microsoft' ? 401 : 200,
      reachable: true,
      ctm_reachable: accessMode !== 'private_microsoft',
      blocked_by_tunnel_auth: accessMode === 'private_microsoft',
      diagnosis: accessMode === 'private_microsoft' ? 'tunnel_auth_required' : 'ctm_reachable',
      message: accessMode === 'private_microsoft'
        ? 'Microsoft Dev Tunnels is reachable, but a provider gate is requiring browser sign-in before CTM receives the request.'
        : 'The tunnel URL reached CTM from this Mac.',
    };
    microsoftState = { ...(microsoftState || microsoftReadyState()), public_probe: probe };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, probe, microsoft_dev_tunnel: microsoftState }),
    });
  });
  await page.route('**/api/setup/network/microsoft-dev-tunnel/keep-awake', async (route) => {
    microsoftKeepAwakeRequests += 1;
    const payload = JSON.parse(route.request().postData() || '{}');
    microsoftKeepAwake = {
      configured: true,
      enabled: !!payload.enabled,
      running: !!payload.enabled,
      supported: true,
      command: payload.enabled ? 'caffeinate -i -m -s -w 1234' : '',
    };
    microsoftState = { ...(microsoftState || microsoftReadyState()), keep_awake: microsoftKeepAwake };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, keep_awake: microsoftKeepAwake }),
    });
  });
  await page.route('**/api/setup/network/microsoft-dev-tunnel/recover', async (route) => {
    microsoftRecoverRequests += 1;
    microsoftState = {
      ...(microsoftState || microsoftReadyState()),
      managed_tunnel: {
        ...((microsoftState && microsoftState.managed_tunnel) || microsoftReadyState().managed_tunnel),
        configured: true,
        desired_running: true,
        running: true,
        watchdog_error: '',
        last_watchdog_recovered_at: '2026-05-10T12:00:03.000Z',
      },
      keep_awake: microsoftKeepAwake,
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, recovered: true, managed_tunnel: microsoftState.managed_tunnel, keep_awake: microsoftKeepAwake }),
    });
  });
  await page.route('**/api/setup/network/microsoft-dev-tunnel/reset-private', async (route) => {
    microsoftResetPrivateRequests += 1;
    const privateAccess = {
      mode: 'private_microsoft',
      status: 'private_microsoft',
      anonymous_connect: false,
      stale_anonymous_access: false,
      needs_private_reset: false,
      reset: true,
      port: 3456,
      checked_at: '2026-05-10T12:00:04.000Z',
    };
    microsoftState = {
      ...(microsoftState || microsoftReadyState()),
      managed_tunnel: {
        ...((microsoftState && microsoftState.managed_tunnel) || microsoftReadyState().managed_tunnel),
        access: privateAccess,
      },
      access: privateAccess,
    };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        access: privateAccess,
        managed_tunnel: microsoftState.managed_tunnel,
        microsoft_dev_tunnel: microsoftState,
      }),
    });
  });
  await page.route('**/api/setup/network/microsoft-dev-tunnel/stop', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, stopped: true }) });
  });
  await page.route('**/api/setup/network/microsoft-dev-tunnel/traffic/clear', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, traffic: { entries: [] } }) });
  });
  await page.route('**/api/remote/status', async (route) => {
    const activeRemoteDevices = remoteDevices.filter((device) => device.authorization_status === 'authorized');
    const connectedRemoteDevices = activeRemoteDevices.filter((device) => device.connection_status === 'connected' || device.connected_now);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        mode: 'memda_relay',
        recommended: true,
        configured: true,
        connected: !!options.remoteConnected,
        current_origin: 'http://localhost:4459',
        active_device_count: activeRemoteDevices.length,
        authorized_device_count: activeRemoteDevices.length,
        connected_device_count: connectedRemoteDevices.length,
        instance: {
          id: 'ctm_test',
          display_name: 'Test Mac CTM',
          relay_url: 'https://relay.memda.sh',
          mobile_url: 'https://m.memda.sh',
          enabled: true,
        },
        relay: {
          url: 'https://relay.memda.sh',
          mobile_url: 'https://m.memda.sh',
          connected: !!options.remoteConnected,
          status: options.remoteConnected ? 'connected' : 'local_ready',
          outbound_only: true,
        },
        capabilities: {
          local_pairing: true,
          hosted_pairing: !!options.remoteHostedPairing,
          typed_messages: true,
          generic_proxy: false,
          high_risk_remote_actions: false,
        },
        devices: remoteDevices,
        registry: [
          { type: 'session.send_message', scope: 'respond', risk: 'low', enabled: true },
          { type: 'approval.respond', scope: 'respond', risk: 'high', stepUp: true, enabled: true },
        ],
      }),
    });
  });
  await page.route('**/api/phone/admin-health', async (route) => {
    if (options.phoneAdminHealth) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(options.phoneAdminHealth) });
      return;
    }
    const authorizedDevices = authDevices.filter((device) => device.authorization_status === 'authorized');
    const connectedDevices = authorizedDevices.filter((device) => device.connection_status === 'connected' || device.connected_now);
    const origin = 'http://localhost:4459';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        updated_at: Date.now(),
        current: {
          ok: true,
          level: 'warning',
          state: 'degraded',
          title: 'Phone access needs attention',
          message: 'Push alerts are not enabled for the setup browser.',
          current_origin: origin,
          sections: [],
        },
        devices: {
          total: authDevices.length,
          authorized: authorizedDevices.length,
          connected: connectedDevices.length,
          revoked: authDevices.filter((device) => device.authorization_status === 'revoked').length,
          expired: authDevices.filter((device) => device.authorization_status === 'expired').length,
          repair_soon: 0,
          rows: authDevices,
        },
        push: {
          subscription_count: 0,
          active_subscription_count: 0,
          disabled_subscription_count: 0,
          failing_subscription_count: 0,
          last_delivery: null,
          last_failure: null,
          last_failure_reason: '',
        },
        websocket: {
          client_count: connectedDevices.length,
          remote_client_count: connectedDevices.length,
          connected_device_ids: connectedDevices.map((device) => device.id),
        },
        remote: { ok: true, current_origin: origin },
        recent_auth_denials: [],
      }),
    });
  });
  await page.route('**/api/remote/pairing-claims', async (route) => {
    remoteClaimRequests += 1;
    const payload = JSON.parse(route.request().postData() || '{}');
    const origin = String(payload.origin || 'http://localhost:4459').replace(/\/+$/, '');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        payload,
        claim: {
          id: 'claim_remote',
          claimUrl: `${origin}/m/claim?claim=claim_remote&secret=claim_secret_remote`,
          local_pair_url: `${origin}/m/claim?claim=claim_remote&secret=claim_secret_remote`,
          pairing_url: `${origin}/m/claim?claim=claim_remote&secret=claim_secret_remote`,
          hosted_pair_url: 'https://m.memda.sh/pair/claim_remote?secret=claim_secret_remote&instance=ctm_test',
          qr_data_url: 'data:image/png;base64,remote123',
        },
      }),
    });
  });
  await page.route('**/api/remote/devices/*/revoke', async (route) => {
    const match = new URL(route.request().url()).pathname.match(/\/api\/remote\/devices\/([^/]+)\/revoke$/);
    if (match) markDeviceRemoved(decodeURIComponent(match[1]));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.route('**/api/auth/device-duplicates/revoke', async (route) => {
    duplicateRevokeRequests += 1;
    const payload = JSON.parse(route.request().postData() || '{}');
    const keep = String(payload.keep_device_id || payload.device_id || '');
    let revoked = 0;
    const keepDevice = authDevices.find((device) => device.id === keep);
    const group = keepDevice && keepDevice.duplicate_group_id;
    for (const device of authDevices) {
      const sameGroup = group
        ? device.duplicate_group_id === group
        : Number(device.duplicate_count || 0) > 1 && device.id !== keep;
      if (device.id !== keep && sameGroup && device.authorization_status === 'authorized') {
        markDeviceRemoved(device.id);
        revoked += 1;
      }
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, revoked }) });
  });
  await page.route('**/api/auth/devices/*', async (route) => {
    if (route.request().method() !== 'DELETE') {
      await route.fallback();
      return;
    }
    deviceDeleteRequests += 1;
    const match = new URL(route.request().url()).pathname.match(/\/api\/auth\/devices\/([^/]+)$/);
    if (match) markDeviceRemoved(decodeURIComponent(match[1]));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await page.route('**/api/auth/device-claims/*', async (route) => {
    if (route.request().method() !== 'PATCH') {
      await route.fallback();
      return;
    }
    deviceClaimPatchRequests += 1;
    lastDeviceClaimPatchPayload = JSON.parse(route.request().postData() || '{}');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        claim: {
          id: 'claim_123',
          scopes: lastDeviceClaimPatchPayload.scopes || ['read', 'respond'],
        },
      }),
    });
  });
  await page.route('**/api/auth/device-claims', async (route) => {
    deviceClaimRequests += 1;
    const payload = JSON.parse(route.request().postData() || '{}');
    lastDeviceClaimPayload = payload;
    const origin = String(payload.origin || 'https://ctm.example.com').replace(/\/+$/, '');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        payload,
        claim: {
          id: 'claim_123',
          scopes: payload.scopes || ['read', 'respond'],
          claimUrl: `${origin}/m/claim?claim=claim_123&secret=claim_secret_example`,
          qr_data_url: 'data:image/png;base64,abc123',
        },
      }),
    });
  });
  await page.route('**/api/auth/devices', async (route) => {
    const authorizedDevices = authDevices.filter((device) => device.authorization_status === 'authorized');
    const connectedDevices = authorizedDevices.filter((device) => device.connection_status === 'connected' || device.connected_now);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        devices: authDevices,
        authorized_device_count: authorizedDevices.length,
        connected_device_count: connectedDevices.length,
        revoked_device_count: authDevices.filter((device) => device.authorization_status === 'revoked').length,
      }),
    });
  });
  await page.route('**/api/setup/detect-key?**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ found: false }) });
  });
  await page.route('**/api/setup/embeddings', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ providers: [], activeProvider: null }) });
  });
  await page.route('**/api/hooks/status?**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ global: {} }) });
  });
  await page.route('**/api/memda/mcp/integrations', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [], memdaPort: 4121 }) });
  });
  await page.route(/\/api\/memda\/gws\/accounts(?:\?.*)?$/, async (route) => {
    gwsAccountsRequests += 1;
    const configured = typeof options.gwsAccounts === 'function'
      ? await options.gwsAccounts(gwsAccountsRequests, route)
      : options.gwsAccounts;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify(configured || { accounts: [] }),
    });
  });
  return {
    networkSaveRequests: () => networkSaveRequests,
    lastNetworkSavePayload: () => lastNetworkSavePayload,
    tailscaleAutoRequests: () => tailscaleAutoRequests,
    deviceClaimRequests: () => deviceClaimRequests,
    lastDeviceClaimPayload: () => lastDeviceClaimPayload,
    deviceClaimPatchRequests: () => deviceClaimPatchRequests,
    lastDeviceClaimPatchPayload: () => lastDeviceClaimPatchPayload,
    deviceDeleteRequests: () => deviceDeleteRequests,
    duplicateRevokeRequests: () => duplicateRevokeRequests,
    remoteClaimRequests: () => remoteClaimRequests,
    microsoftInstallRequests: () => microsoftInstallRequests,
    microsoftLoginRequests: () => microsoftLoginRequests,
    microsoftLoginCheckRequests: () => microsoftLoginCheckRequests,
    microsoftStartRequests: () => microsoftStartRequests,
    microsoftProgressRequests: () => microsoftProgressRequests,
    microsoftLogoutRequests: () => microsoftLogoutRequests,
    microsoftKeepAwakeRequests: () => microsoftKeepAwakeRequests,
    microsoftRecoverRequests: () => microsoftRecoverRequests,
    microsoftResetPrivateRequests: () => microsoftResetPrivateRequests,
    microsoftProbeRequests: () => microsoftProbeRequests,
    gwsAccountsRequests: () => gwsAccountsRequests,
    lastMicrosoftLoginPayload: () => lastMicrosoftLoginPayload,
    settings: () => ({ ...settings }),
    setNetworkReady(value) { networkReady = !!value; },
  };
}

module.exports = {
  networkPayload,
  routeSetupBase,
};
