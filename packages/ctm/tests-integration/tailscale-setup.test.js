'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('node:events');

const {
  buildTailscaleSetup,
  detectTailscaleSetup,
  generateTailscaleCert,
  isSharedTailnet,
  applyTailscaleServe,
  getTailscaleServeStatus,
  resetTailscaleServe,
  detectTailscalePrivatePath,
} = require('../lib/tailscale-setup');

// Fake `child_process.spawn`-shaped child: an EventEmitter with `stdout`/
// `stderr` sub-emitters and a tracked `kill()`, so tests can drive the
// incremental-capture-then-kill path the real Serve CLI needs (see
// lib/tailscale-setup.js execTailscaleServeCommand) without spawning a real
// process.
function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.killSignals = [];
  child.kill = (signal) => {
    child.killed = true;
    child.killSignals.push(signal);
  };
  return child;
}

const SERVE_SUCCESS_OUTPUT = [
  'Available within your tailnet:',
  'https://example-host.tail0000.ts.net',
  '',
  '|-- / proxy http://127.0.0.1:3456',
  '',
  'Serve started and running in the background.',
  'To disable the proxy, run: tailscale serve off',
  '',
].join('\n');

const SERVE_NOT_ENABLED_OUTPUT =
  'Serve is not enabled on your tailnet.\nTo enable, visit: https://login.tailscale.com/f/serve?node=abc123\n';

function sampleStatus(overrides = {}) {
  return {
    Self: {
      DNSName: 'example-host.tail0000.ts.net.',
      TailscaleIPs: ['100.64.0.1', 'fd7a:115c:a1e0::1234'],
      Online: true,
      ...overrides.Self,
    },
    ...overrides,
  };
}

test('buildTailscaleSetup turns tailscale status into exact CTM phone settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ts-'));
  const setup = buildTailscaleSetup(sampleStatus(), {
    configDir: dir,
    port: 4265,
  });

  assert.equal(setup.available, true);
  assert.equal(setup.dns_name, 'example-host.tail0000.ts.net');
  assert.equal(setup.host, '100.64.0.1');
  assert.equal(setup.origin, 'https://example-host.tail0000.ts.net:4265');
  assert.equal(setup.mobile_url, 'https://example-host.tail0000.ts.net:4265/m/');
  assert.equal(setup.cert_path, path.join(dir, 'tailscale-certs', 'example-host.tail0000.ts.net.crt'));
  assert.equal(setup.key_path, path.join(dir, 'tailscale-certs', 'example-host.tail0000.ts.net.key'));
  assert.deepEqual(setup.cert_command, [
    'tailscale',
    'cert',
    '--cert-file',
    setup.cert_path,
    '--key-file',
    setup.key_path,
    'example-host.tail0000.ts.net',
  ]);
  assert.match(setup.cert_command_display, /tailscale cert --cert-file/);
});

test('isSharedTailnet: personal tailnet (untagged peer phone) is NOT shared', () => {
  // The user's Mac + phone on a personal tailnet: the phone is an untagged peer.
  const status = sampleStatus({
    Peer: {
      p1: { DNSName: 'my-iphone.tail0000.ts.net.', Tags: null },
      p2: { DNSName: 'my-server.tail0000.ts.net.', Tags: ['tag:server'] },
    },
  });
  assert.equal(isSharedTailnet(status, status.Self), false);
});

test('isSharedTailnet: organization tailnet (all peers tagged, no personal device) IS shared', () => {
  // A personal-login node whose every peer is a tagged infrastructure node.
  const status = sampleStatus({
    Peer: {
      p1: { DNSName: 'exit-router-a.example.ts.net.', Tags: ['tag:infra-global'] },
      p2: { DNSName: 'exit-router-b.example.ts.net.', Tags: ['tag:infra-us'] },
    },
  });
  assert.equal(isSharedTailnet(status, status.Self), true);
});

test('isSharedTailnet: a tagged self node is shared regardless of peers', () => {
  const status = sampleStatus({ Self: { Tags: ['tag:ci'] } });
  assert.equal(isSharedTailnet(status, status.Self), true);
});

test('isSharedTailnet: a brand-new single-node tailnet (no peers) is NOT assumed shared', () => {
  const status = sampleStatus();
  assert.equal(isSharedTailnet(status, status.Self), false);
});

test('buildTailscaleSetup surfaces shared_tailnet from status', () => {
  const orgStatus = sampleStatus({
    Peer: { p1: { DNSName: 'exit-router.example.ts.net.', Tags: ['tag:infra'] } },
  });
  assert.equal(buildTailscaleSetup(orgStatus).shared_tailnet, true);
  const personalStatus = sampleStatus({
    Peer: { p1: { DNSName: 'my-iphone.tail0.ts.net.', Tags: null } },
  });
  assert.equal(buildTailscaleSetup(personalStatus).shared_tailnet, false);
});

test('buildTailscaleSetup refuses unsafe or non-ts.net DNS names', () => {
  assert.equal(buildTailscaleSetup(sampleStatus({ Self: { DNSName: 'mac.local.' } })).available, false);
  assert.equal(buildTailscaleSetup(sampleStatus({ Self: { DNSName: 'ctm;rm -rf.ts.net.' } })).available, false);
});

test('detectTailscaleSetup handles missing tailscale CLI without throwing', async () => {
  const setup = await detectTailscaleSetup({
    execFile: async () => {
      const err = new Error('missing');
      err.code = 'ENOENT';
      throw err;
    },
  });

  assert.equal(setup.installed, false);
  assert.equal(setup.available, false);
  assert.equal(setup.error_code, 'tailscale_cli_missing');
});

test('detectTailscaleSetup parses tailscale status JSON from the CLI', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ts-'));
  const calls = [];
  const setup = await detectTailscaleSetup({
    configDir: dir,
    port: 3456,
    execFile: async (file, args) => {
      calls.push([file, args]);
      return { stdout: JSON.stringify(sampleStatus()) };
    },
  });

  assert.deepEqual(calls, [['tailscale', ['status', '--json']]]);
  assert.equal(setup.installed, true);
  assert.equal(setup.available, true);
  assert.equal(setup.origin, 'https://example-host.tail0000.ts.net:3456');
});

test('generateTailscaleCert runs tailscale cert with fixed argv and verifies output files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ts-'));
  const setup = buildTailscaleSetup(sampleStatus(), { configDir: dir, port: 3456 });
  const calls = [];

  const result = await generateTailscaleCert(setup, {
    execFile: async (file, args) => {
      calls.push([file, args]);
      fs.writeFileSync(setup.cert_path, 'cert');
      fs.writeFileSync(setup.key_path, 'key');
      return { stdout: '', stderr: '' };
    },
  });

  assert.deepEqual(calls, [['tailscale', setup.cert_command.slice(1)]]);
  assert.equal(result.ok, true);
  assert.equal(result.cert_path, setup.cert_path);
  assert.equal(result.key_path, setup.key_path);
});

test('applyTailscaleServe runs `tailscale serve --bg http://127.0.0.1:<port>` and parses the serve_url on success', async () => {
  const calls = [];
  const child = makeFakeChild();

  const promise = applyTailscaleServe(
    { port: 3456 },
    {
      spawn: (file, args) => {
        calls.push([file, args]);
        return child;
      },
    }
  );

  child.stdout.emit('data', SERVE_SUCCESS_OUTPUT);
  child.emit('exit', 0, null);

  const result = await promise;
  assert.deepEqual(calls, [['tailscale', ['serve', '--bg', 'http://127.0.0.1:3456']]]);
  assert.equal(result.ok, true);
  assert.equal(result.serve_url, 'https://example-host.tail0000.ts.net');
});

test('applyTailscaleServe rejects an invalid port without spawning', async () => {
  let spawned = false;
  const result = await applyTailscaleServe(
    { port: 'not-a-port' },
    { spawn: () => { spawned = true; return makeFakeChild(); } }
  );
  assert.equal(spawned, false);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'invalid_port');
});

test('applyTailscaleServe parses the "Serve is not enabled" CLI response and kills the hung child', async () => {
  const child = makeFakeChild();

  const promise = applyTailscaleServe(
    { port: 3456 },
    { spawn: () => child }
  );

  // Real tailscale 1.98.8 prints this and then blocks forever waiting for
  // the tailnet admin to act -- it never exits on its own.
  child.stdout.emit('data', SERVE_NOT_ENABLED_OUTPUT);

  const result = await promise;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'serve_not_enabled');
  assert.equal(result.enable_url, 'https://login.tailscale.com/f/serve?node=abc123');
  assert.equal(child.killed, true);
  assert.deepEqual(child.killSignals, ['SIGTERM']);
});

test('applyTailscaleServe parses "Serve is not enabled" split across multiple stdout chunks', async () => {
  const child = makeFakeChild();
  const promise = applyTailscaleServe({ port: 3456 }, { spawn: () => child });

  child.stdout.emit('data', 'Serve is not enabled on your tailnet.\n');
  child.stdout.emit('data', 'To enable, visit: https://login.tailscale.com/f/serve?node=xyz789\n');

  const result = await promise;
  assert.equal(result.code, 'serve_not_enabled');
  assert.equal(result.enable_url, 'https://login.tailscale.com/f/serve?node=xyz789');
  assert.equal(child.killed, true);
});

test('applyTailscaleServe times out and kills the child on an unexplained hang', async (t) => {
  // Fake clock: the deadline under test is driven by tick(), so the verdict never depends on how
  // long the host takes to reach it, and the real 20 ms never has to elapse.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = makeFakeChild();
  const promise = applyTailscaleServe(
    { port: 3456 },
    { spawn: () => child, timeoutMs: 20 }
  );
  t.mock.timers.tick(20);
  const result = await promise;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'timeout');
  assert.equal(child.killed, true);
});

test('applyTailscaleServe reports tailscale_cli_missing when the binary is absent', async () => {
  const child = makeFakeChild();
  const promise = applyTailscaleServe({ port: 3456 }, { spawn: () => child });
  const err = new Error('spawn tailscale ENOENT');
  err.code = 'ENOENT';
  child.emit('error', err);

  const result = await promise;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'tailscale_cli_missing');
});

test('getTailscaleServeStatus returns configured:false for the unconfigured {} response', async () => {
  const child = makeFakeChild();
  const promise = getTailscaleServeStatus({ spawn: () => child });
  child.stdout.emit('data', '{}\n');
  child.emit('exit', 0, null);

  const result = await promise;
  assert.equal(result.configured, false);
  assert.equal(result.serve_url, '');
  assert.deepEqual(result.proxies, []);
});

test('getTailscaleServeStatus derives serve_url and proxies from a configured ServeConfig', async () => {
  const child = makeFakeChild();
  const promise = getTailscaleServeStatus({ spawn: () => child });
  const serveConfig = {
    TCP: { 443: { HTTPS: true } },
    Web: {
      'example-host.tail0000.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:3456' } },
      },
    },
    AllowFunnel: { 'example-host.tail0000.ts.net:443': false },
  };
  child.stdout.emit('data', JSON.stringify(serveConfig));
  child.emit('exit', 0, null);

  const result = await promise;
  assert.equal(result.configured, true);
  assert.equal(result.serve_url, 'https://example-host.tail0000.ts.net');
  assert.deepEqual(result.proxies, [{ https_port: 443, target: 'http://127.0.0.1:3456' }]);
});

test('getTailscaleServeStatus surfaces serve_not_enabled with the enable URL', async () => {
  const child = makeFakeChild();
  const promise = getTailscaleServeStatus({ spawn: () => child });
  child.stdout.emit('data', SERVE_NOT_ENABLED_OUTPUT);

  const result = await promise;
  assert.equal(result.configured, false);
  assert.equal(result.error_code, 'serve_not_enabled');
  assert.equal(result.enable_url, 'https://login.tailscale.com/f/serve?node=abc123');
  assert.equal(child.killed, true);
});

test('resetTailscaleServe runs `tailscale serve reset` and resolves ok on exit 0', async () => {
  const calls = [];
  const child = makeFakeChild();
  const promise = resetTailscaleServe({
    spawn: (file, args) => {
      calls.push([file, args]);
      return child;
    },
  });
  child.emit('exit', 0, null);

  const result = await promise;
  assert.deepEqual(calls, [['tailscale', ['serve', 'reset']]]);
  assert.equal(result.ok, true);
});

test('resetTailscaleServe reports failure for a non-zero exit', async () => {
  const child = makeFakeChild();
  const promise = resetTailscaleServe({ spawn: () => child });
  child.stderr.emit('data', 'some tailscale error');
  child.emit('exit', 1, null);

  const result = await promise;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'serve_command_failed');
  assert.match(result.error, /some tailscale error/);
});

test('detectTailscalePrivatePath composes status + serve into configured state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ts-'));
  const serveConfig = {
    Web: {
      'example-host.tail0000.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:3456' } },
      },
    },
  };

  const result = await detectTailscalePrivatePath({
    configDir: dir,
    port: 3456,
    execFile: async () => ({ stdout: JSON.stringify(sampleStatus()) }),
    spawn: () => {
      const child = makeFakeChild();
      // Emit synchronously-ish so the promise resolves once awaited.
      setImmediate(() => {
        child.stdout.emit('data', JSON.stringify(serveConfig));
        child.emit('exit', 0, null);
      });
      return child;
    },
  });

  assert.equal(result.backend_state, '');
  assert.equal(result.magicdns_name, 'example-host.tail0000.ts.net');
  assert.equal(result.cert_fallback_available, true);
  assert.equal(result.serve.configured, true);
  assert.equal(result.serve.serve_url, 'https://example-host.tail0000.ts.net');
  assert.deepEqual(result.serve.proxies, [{ https_port: 443, target: 'http://127.0.0.1:3456' }]);
});

test('detectTailscalePrivatePath surfaces not_enabled with enable_url when Serve is off', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ts-'));

  const result = await detectTailscalePrivatePath({
    configDir: dir,
    port: 3456,
    execFile: async () => ({ stdout: JSON.stringify(sampleStatus()) }),
    spawn: () => {
      const child = makeFakeChild();
      setImmediate(() => {
        child.stdout.emit('data', SERVE_NOT_ENABLED_OUTPUT);
      });
      return child;
    },
  });

  assert.equal(result.serve.configured, false);
  assert.equal(result.serve.not_enabled, true);
  assert.equal(result.serve.enable_url, 'https://login.tailscale.com/f/serve?node=abc123');
  assert.equal(result.cert_fallback_available, true);
});

test('detectTailscalePrivatePath surfaces unavailable when the tailscale CLI is missing', async () => {
  const result = await detectTailscalePrivatePath({
    execFile: async () => {
      const err = new Error('missing');
      err.code = 'ENOENT';
      throw err;
    },
    spawn: () => {
      const child = makeFakeChild();
      setImmediate(() => {
        const err = new Error('spawn tailscale ENOENT');
        err.code = 'ENOENT';
        child.emit('error', err);
      });
      return child;
    },
  });

  assert.equal(result.backend_state, '');
  assert.equal(result.magicdns_name, '');
  assert.equal(result.cert_fallback_available, false);
  assert.equal(result.serve.configured, false);
  assert.equal(result.serve.unavailable, true);
  assert.equal(result.serve.error_code, 'tailscale_cli_missing');
});
