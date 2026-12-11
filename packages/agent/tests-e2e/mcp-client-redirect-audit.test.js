'use strict';
/**
 * observability-only host-check + redirect-chain audit for
 * packages/agent/skills/mcp-client.js's remote fetch/OAuth sites. This module reads
 * the REAL ~/.claude.json outside local-only mode and performs remote
 * fetches (discovery, MCP JSON-RPC, OAuth) unobserved at the application
 * layer — every fetch is tagged with a per-call-site `via` and the client audits the
 * final response.url host against the requested host for off-domain
 * redirects, WITHOUT blocking anything (anti-goal).
 *
 * Hermetic: no real network calls. Redirect-chain logic (auditRedirectChain)
 * is exercised directly against synthetic Response-shaped objects (the
 * "dependency-injected fetch" style this suite allows) since the fixture
 * hosts (mcp.example.invalid / sso.other.invalid) are deliberately
 * unresolvable — this is the whole point: no real network is touched. The
 * behavior-parity check uses a real local 127.0.0.1 HTTP
 * server (loopback only, no external egress) to prove the added audit calls
 * do not change HttpTransport's return values or control flow.
 */
const { describe, it, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const originalHome = process.env.HOME;
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-client-redirect-audit-'));
const testClaudeDir = path.join(testHome, '.claude');
fs.mkdirSync(testClaudeDir, { recursive: true });
fs.writeFileSync(path.join(testClaudeDir, 'settings.json'), JSON.stringify({ mcpServers: {} }));
fs.writeFileSync(path.join(testHome, '.claude.json'), JSON.stringify({ mcpServers: {} }));
fs.writeFileSync(path.join(testClaudeDir, 'mcp.json'), JSON.stringify({ mcpServers: {} }));
fs.writeFileSync(path.join(testClaudeDir, '.credentials.json'), JSON.stringify({ mcpOAuth: {} }));
process.env.HOME = testHome;

const {
  loadMcpConfigs,
  HttpTransport,
  auditHostCheck,
  auditRedirectChain,
  registrableDomain,
} = require('../skills/mcp-client');

after(() => {
  if (originalHome == null) delete process.env.HOME;
  else process.env.HOME = originalHome;
  fs.rmSync(testHome, { recursive: true, force: true });
});

describe('mcp-client redirect/host-check audit', () => {
  let savedMode;
  let savedGuardLog;
  let originalConsoleLog;
  let logLines;

  beforeEach(() => {
    savedMode = process.env.CTM_NETWORK_MODE;
    savedGuardLog = process.env.CTM_NETWORK_GUARD_LOG;
    delete process.env.CTM_NETWORK_GUARD_LOG;
    logLines = [];
    originalConsoleLog = console.log;
    console.log = (line) => logLines.push(line);
  });

  afterEach(() => {
    console.log = originalConsoleLog;
    if (savedMode === undefined) delete process.env.CTM_NETWORK_MODE;
    else process.env.CTM_NETWORK_MODE = savedMode;
    if (savedGuardLog === undefined) delete process.env.CTM_NETWORK_GUARD_LOG;
    else process.env.CTM_NETWORK_GUARD_LOG = savedGuardLog;
  });

  describe('registrableDomain', () => {
    it('collapses to the last two labels', () => {
      assert.equal(registrableDomain('mcp.example.invalid'), 'example.invalid');
      assert.equal(registrableDomain('sso.other.invalid'), 'other.invalid');
      assert.equal(registrableDomain('example.invalid'), 'example.invalid');
      assert.equal(registrableDomain(''), '');
    });
  });

  describe('auditHostCheck', () => {
    it('logs a [net-guard] host-check line tagged ctx=mcp-client via=<tag>', () => {
      const host = auditHostCheck('https://mcp.example.invalid/rpc', 'call');
      assert.equal(host, 'mcp.example.invalid');
      assert.equal(logLines.length, 1);
      assert.match(
        logLines[0],
        /^\[net-guard\] host-check ctx=mcp-client via=call host=mcp\.example\.invalid mode=[\w-]+ allowed=(true|false)$/
      );
    });

    it('never throws on a malformed URL and logs nothing', () => {
      const host = auditHostCheck('not a url', 'oauth');
      assert.equal(host, null);
      assert.equal(logLines.length, 0);
    });

    it('is silenced by CTM_NETWORK_GUARD_LOG=0', () => {
      process.env.CTM_NETWORK_GUARD_LOG = '0';
      auditHostCheck('https://mcp.example.invalid/rpc', 'discover');
      assert.equal(logLines.length, 0);
    });
  });

  describe('auditRedirectChain', () => {
    it('off-domain redirect produces the [net-guard] observed-redirect warn line with the chain', () => {
      auditRedirectChain('mcp.example.invalid', { url: 'https://sso.other.invalid/login?next=/mcp' }, 'call');
      assert.equal(logLines.length, 1);
      assert.match(
        logLines[0],
        /^\[net-guard\] observed-redirect ctx=mcp-client from=mcp\.example\.invalid to=sso\.other\.invalid chain=1 via=call$/
      );
    });

    it('same-domain redirect (subdomain move within the registrable domain) logs nothing', () => {
      auditRedirectChain('mcp.example.invalid', { url: 'https://auth.example.invalid/token' }, 'oauth');
      assert.equal(logLines.length, 0);
    });

    it('no redirect at all (final URL host === requested host) logs nothing', () => {
      auditRedirectChain('mcp.example.invalid', { url: 'https://mcp.example.invalid/rpc' }, 'call');
      assert.equal(logLines.length, 0);
    });

    it('never throws given a missing/malformed response.url', () => {
      assert.doesNotThrow(() => auditRedirectChain('mcp.example.invalid', {}, 'call'));
      assert.doesNotThrow(() => auditRedirectChain('mcp.example.invalid', { url: 'not a url' }, 'call'));
      assert.doesNotThrow(() => auditRedirectChain(null, { url: 'https://x.invalid/' }, 'call'));
      assert.equal(logLines.length, 0);
    });
  });

  describe('local-only skip preserved (byte-identical semantics)', () => {
    it('loadMcpConfigs still returns {} under local-only without touching real config files', () => {
      process.env.CTM_NETWORK_MODE = 'local-only';
      const configs = loadMcpConfigs();
      assert.deepEqual(configs, {});
    });
  });

  describe('behavior parity: HttpTransport._send return value unchanged with audit added', () => {
    let server;
    let baseUrl;

    beforeEach(async () => {
      server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { ok: true, echoedMethod: parsed.method } }));
        });
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      baseUrl = `http://127.0.0.1:${server.address().port}/rpc`;
    });

    afterEach(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    it('returns the same parsed JSON-RPC result as before the audit instrumentation', async () => {
      const transport = new HttpTransport({ name: 'loopback-test', url: baseUrl, type: 'http' });
      const result = await transport._send('tools/list', { foo: 'bar' });
      assert.deepEqual(result, { ok: true, echoedMethod: 'tools/list' });
      // Loopback host-check line was logged (audit runs in all modes) but is
      // exempt from any allow/deny decision — evaluateHostForPolicy marks it
      // local, and there is no redirect (same host), so no warn line fires.
      assert.ok(logLines.some((l) => l.startsWith('[net-guard] host-check ctx=mcp-client via=call')));
      assert.ok(!logLines.some((l) => l.includes('observed-redirect')));
    });
  });
});
