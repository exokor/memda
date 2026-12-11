'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SsrfGuardError,
  createSafeFetch,
  isPrivateAddress,
  validateSafeUrl,
  validateSafeUrlAsync,
} = require('../security/ssrf');
const {
  auditPluginCandidate,
  auditSecurityConfig,
  validateApprovalProfile,
} = require('../security/audit');

test('validateSafeUrl blocks localhost, private IPs, IPv6 loopback, and file URLs', () => {
  for (const url of [
    'http://localhost:3000/',
    'http://127.0.0.1/admin',
    'http://10.0.0.2/metadata',
    'http://172.16.0.2/',
    'http://192.168.0.2/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://2130706433/',
    'file:///etc/passwd',
  ]) {
    const result = validateSafeUrl(url);
    assert.equal(result.ok, false, url);
  }

  const publicResult = validateSafeUrl('https://example.com/feed.ics');
  assert.equal(publicResult.ok, true);
  assert.equal(publicResult.hostname, 'example.com');
});

test('validateSafeUrlAsync blocks DNS rebinding to private addresses', async () => {
  const result = await validateSafeUrlAsync('https://calendar.example/feed.ics', {
    resolveHostname: async () => [{ address: '127.0.0.1' }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'private-resolved-address');
});

test('createSafeFetch blocks unsafe target and redirect before fetch continues', async () => {
  let calls = 0;
  const safeFetch = createSafeFetch({
    fetchImpl: async (url) => {
      calls += 1;
      return {
        status: 302,
        url,
        headers: { get: () => 'http://127.0.0.1/private' },
        body: { cancel: async () => {} },
      };
    },
  });

  await assert.rejects(() => safeFetch('http://127.0.0.1/private'), SsrfGuardError);
  assert.equal(calls, 0);

  await assert.rejects(() => safeFetch('https://example.com/start'), SsrfGuardError);
  assert.equal(calls, 1);
});

test('isPrivateAddress covers IPv4 and IPv6 private ranges', () => {
  assert.equal(isPrivateAddress('169.254.1.2'), true);
  assert.equal(isPrivateAddress('100.64.1.2'), true);
  assert.equal(isPrivateAddress('fc00::1'), true);
  assert.equal(isPrivateAddress('fe80::1'), true);
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('2606:4700:4700::1111'), false);
});

test('isPrivateAddress judges every IPv6 spelling, including IPv4 carried inside IPv6', () => {
  for (const address of [
    '::', '::1', '0:0:0:0:0:0:0:1', '0000::0001',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '::ffff:a00:1', '::ffff:6440:1',
    '::127.0.0.1', '64:ff9b::7f00:1',
    'fc00::1', 'fdff:ffff::1', 'fe80::1', 'febf::1',
    '0.0.0.0', '0.1.2.3', '127.0.0.1', '10.0.0.1', '172.16.0.1', '172.31.255.255',
    '192.168.0.1', '169.254.169.254', '100.64.0.1', '100.127.255.255',
  ]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ['::ffff:8.8.8.8', '64:ff9b::808:808', '2001:4860:4860::8888', '100.128.0.1', '172.32.0.1', '11.0.0.1']) {
    assert.equal(isPrivateAddress(address), false, address);
  }
});

test('validateApprovalProfile rejects child permission escalation', () => {
  const result = validateApprovalProfile({
    name: 'reviewer',
    shell: { allow: ['*'] },
    network: { enabled: true, allowLocal: true },
    childAgents: true,
  }, {
    shell: { allow: ['git diff *'] },
    network: true,
  });

  assert.equal(result.ok, false);
  assert.ok(result.findings.some(item => item.code === 'approval-profile-shell-wildcard'));
  assert.ok(result.findings.some(item => item.code === 'approval-profile-local-network'));
  assert.ok(result.findings.some(item => item.details.capability === 'childAgents'));
});

test('validateApprovalProfile treats ask and deny shell values as non-escalating', () => {
  const result = validateApprovalProfile({ shell: 'ask' }, { shell: 'deny' });
  assert.equal(result.ok, true);
  assert.equal(result.child.shell.enabled, false);
});

test('auditPluginCandidate flags unsafe diagnostics and untrusted risky permissions', () => {
  const findings = auditPluginCandidate({
    source: 'user',
    manifest: { id: 'demo', permissions: { network: true, shell: true } },
    diagnostics: [{ level: 'error', message: 'plugin directory is world-writable', path: '/tmp/demo' }],
  });

  assert.ok(findings.some(item => item.code === 'unsafe-plugin-package'));
  assert.ok(findings.some(item => item.code === 'untrusted-plugin-permission' && item.details.permission === 'network'));
  assert.ok(findings.some(item => item.code === 'untrusted-plugin-permission' && item.details.permission === 'shell'));
});

test('auditSecurityConfig produces stable findings for permissions, channels, plugins, and URLs', () => {
  const result = auditSecurityConfig({
    redaction: { enabled: false },
    permissions: [{ permission: 'bash', pattern: '*', action: 'allow' }],
    approvalProfiles: {
      parent: { shell: { allow: ['git diff *'] } },
      children: [{ name: 'builder', shell: { allow: ['*'] } }],
    },
    plugins: [{ source: 'user', manifest: { id: 'net-plugin', permissions: { network: true } } }],
    channels: [{ id: 'slack', policy: { defaultOpen: true, dm: {} } }],
    urls: ['http://localhost:11434/api/tags'],
  });

  assert.equal(result.ok, false);
  assert.equal(result.summary.high >= 4, true);
  assert.ok(result.findings.some(item => item.code === 'redaction-disabled'));
  assert.ok(result.findings.some(item => item.code === 'wildcard-shell-allow'));
  assert.ok(result.findings.some(item => item.code === 'channel-group-open'));
  assert.ok(result.findings.some(item => item.code === 'unsafe-network-endpoint'));
});

// ── Skill tools (skills/tool-executor.js): http_fetch refuses local and private network
// targets on every hop, and read_file stays inside the home directory. fetch and DNS
// are stubbed, so nothing here touches the network.
const nodePath = require('node:path');
const { executeTool, _internal } = require('../skills/tool-executor');
const { homeDir } = require('@memda/shared/platform/fs-path.js');

function stubNetwork({ addresses = {}, responses = {} } = {}) {
  const calls = [];
  _internal.setDeps({
    resolveHostname: async (host) => {
      const answer = addresses[host];
      if (!answer) throw new Error(`no stub address for ${host}`);
      return answer.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    },
    fetch: async (url, init) => {
      calls.push({ url, init });
      const stub = responses[url] || { status: 200, body: 'ok' };
      return new Response(stub.body || '', { status: stub.status, headers: stub.headers || {} });
    },
  });
  return calls;
}

test.afterEach(() => _internal.resetDeps());

test('http_fetch refuses loopback, private, link-local and CGNAT literals without sending a request', async () => {
  const calls = stubNetwork();
  for (const url of [
    'http://127.0.0.1:3456/',
    'http://localhost/',
    'http://[::1]/',
    'http://169.254.169.254/',
    'http://10.0.0.2/',
    'http://100.100.1.1/',
    'http://[::ffff:127.0.0.1]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://0.0.0.0/',
    'http://api.localhost/',
  ]) {
    const result = await executeTool('http_fetch', { url });
    assert.equal(result.success, false, url);
    assert.match(result.error, /local|private/i, url);
  }
  assert.equal(calls.length, 0, 'no request may be sent for a refused URL');
});

test('http_fetch refuses a hostname that resolves to loopback', async () => {
  const calls = stubNetwork({ addresses: { 'rebind.example': ['127.0.0.1'] } });
  const result = await executeTool('http_fetch', { url: 'http://rebind.example/' });
  assert.equal(result.success, false);
  assert.match(result.error, /private/i);
  assert.equal(calls.length, 0);
});

test('http_fetch re-checks a redirect hop and refuses one that points at loopback', async () => {
  const calls = stubNetwork({
    addresses: { 'public.example': ['93.184.216.34'] },
    responses: {
      'http://public.example/start': { status: 302, headers: { location: 'http://127.0.0.1:3456/api/sessions' } },
    },
  });
  const result = await executeTool('http_fetch', { url: 'http://public.example/start' });
  assert.equal(result.success, false);
  assert.match(result.error, /private/i);
  assert.deepEqual(calls.map((call) => call.url), ['http://public.example/start']);
});

test('http_fetch allows a public address and keeps the 50,000-character truncation', async () => {
  const big = 'x'.repeat(50010);
  const calls = stubNetwork({
    addresses: { 'public.example': ['93.184.216.34'] },
    responses: { 'http://public.example/data': { status: 200, body: big } },
  });
  const result = await executeTool('http_fetch', { url: 'http://public.example/data' });
  assert.equal(result.success, true, result.error);
  assert.equal(result.result.status, 200);
  assert.equal(result.result.body, 'x'.repeat(50000) + '...[truncated]');
  assert.equal(calls.length, 1);
});

test('http_fetch still refuses non-http schemes', async () => {
  stubNetwork();
  const result = await executeTool('http_fetch', { url: 'file:///etc/passwd' });
  assert.equal(result.success, false);
  assert.match(result.error, /Only http\/https/);
});

test('read_file refuses a sibling directory that only shares the home prefix', async () => {
  const home = homeDir();
  const sibling = `${home}-other${nodePath.sep}notes.txt`;
  const result = await executeTool('read_file', { file_path: sibling });
  assert.equal(result.success, false);
  assert.match(result.error, /home directory/);
});
