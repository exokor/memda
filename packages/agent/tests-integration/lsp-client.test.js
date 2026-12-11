const { describe, it } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { waitFor } = require('../../../tools/wait-for');

// ── Server definitions tests (Task 2) ──
const { SERVERS, nearestRoot, autoInstall, INSTALL_COMMANDS } = require('../tools/lsp-servers');

describe('lsp-servers', () => {
  it('should define typescript server', () => {
    const ts = SERVERS.typescript;
    assert.strictEqual(ts.id, 'typescript');
    assert.ok(ts.extensions.includes('.ts'));
    assert.ok(ts.extensions.includes('.tsx'));
    assert.ok(ts.extensions.includes('.js'));
    assert.deepStrictEqual(ts.command, ['typescript-language-server', '--stdio']);
  });

  it('should define pyright server', () => {
    const py = SERVERS.pyright;
    assert.strictEqual(py.id, 'pyright');
    assert.ok(py.extensions.includes('.py'));
    assert.deepStrictEqual(py.command, ['pyright-langserver', '--stdio']);
  });

  it('should define gopls server', () => {
    const go = SERVERS.gopls;
    assert.strictEqual(go.id, 'gopls');
    assert.ok(go.extensions.includes('.go'));
    assert.deepStrictEqual(go.command, ['gopls', 'serve']);
  });

  it('should define rust-analyzer server', () => {
    const rs = SERVERS['rust-analyzer'];
    assert.strictEqual(rs.id, 'rust-analyzer');
    assert.ok(rs.extensions.includes('.rs'));
    assert.deepStrictEqual(rs.command, ['rust-analyzer']);
  });

  it('should have rootMarkers for each server', () => {
    for (const [id, server] of Object.entries(SERVERS)) {
      assert.ok(Array.isArray(server.rootMarkers), `${id} should have rootMarkers array`);
      assert.ok(server.rootMarkers.length > 0, `${id} should have at least one rootMarker`);
    }
  });

  it('nearestRoot should walk up to find marker', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-test-'));
    try {
      const sub = path.join(base, 'sub');
      fs.mkdirSync(sub);
      fs.writeFileSync(path.join(base, 'package.json'), '{}');
      const root = await nearestRoot(['package.json'], sub, base);
      assert.strictEqual(root, base);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('nearestRoot should return cwd if no marker found', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-test-'));
    try {
      const root = await nearestRoot(['nonexistent.marker'], base, base);
      assert.strictEqual(root, base);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('INSTALL_COMMANDS should have typescript and pyright entries', () => {
    assert.ok(INSTALL_COMMANDS.typescript, 'should have typescript install spec');
    assert.ok(INSTALL_COMMANDS.pyright, 'should have pyright install spec');
    assert.ok(INSTALL_COMMANDS.typescript.cmd.includes('typescript-language-server'));
    assert.ok(INSTALL_COMMANDS.pyright.cmd.includes('pyright'));
  });

  it('INSTALL_COMMANDS should cover all expected servers', () => {
    const keys = Object.keys(INSTALL_COMMANDS);
    const expected = [
      'astro', 'bash', 'dockerfile', 'eslint', 'gopls',
      'pyright', 'svelte', 'typescript', 'vue', 'yaml',
    ];
    assert.deepStrictEqual(keys.sort(), expected);
  });

  it('autoInstall should return null for unknown server', async () => {
    const result = await autoInstall('nonexistent-server');
    assert.strictEqual(result, null);
  });
});

// ── LSPManager tests (Task 3) ──
const { LSPManager, prettyDiagnostic, diagnosticReport, withTimeout } = require('../tools/lsp-client');
const { LspResource, terminateProcess } = require('../tools/lsp-resource');

function childProcessDouble(kill) {
  const proc = new EventEmitter();
  proc.pid = 1234;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = kill;
  return proc;
}

describe('LSPManager', () => {
  it('should create an instance', () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    assert.ok(mgr);
  });

  it('should track broken servers', () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    assert.strictEqual(mgr._broken.size, 0);
    mgr._broken.add('typescript:/tmp');
    assert.strictEqual(mgr._broken.size, 1);
  });

  it('should cache clients by serverID + root', () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    assert.strictEqual(mgr._clients.size, 0);
  });

  it('should return empty diagnostics when no clients', async () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    const diags = await mgr.diagnostics();
    assert.deepStrictEqual(diags, {});
  });

  it('should gracefully handle missing binary in ensureClient', async () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    // .xyz has no server -- should return null, not throw
    const client = await mgr.ensureClient('/tmp/test.xyz');
    assert.strictEqual(client, null);
  });

  it('should find correct server for .ts files', () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    const server = mgr._findServer('.ts');
    assert.ok(server);
    assert.strictEqual(server.id, 'typescript');
  });

  it('should find correct server for .py files', () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    const server = mgr._findServer('.py');
    assert.ok(server);
    assert.strictEqual(server.id, 'pyright');
  });

  it('should return null for unknown extension', () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    const server = mgr._findServer('.xyz');
    assert.strictEqual(server, null);
  });

  it('should shutdown cleanly with no clients', async () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    assert.strictEqual(mgr._clients.size, 0);
    assert.strictEqual(mgr._spawning.size, 0);
    await mgr.shutdown();
    assert.strictEqual(mgr._clients.size, 0, 'client map must remain empty after shutdown');
    assert.strictEqual(mgr._spawning.size, 0, 'spawning map must remain empty after shutdown');
  });

  it('shutdown before ensure prevents a new client startup', async () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    mgr._findServer = () => ({
      id: 'must-not-start', rootMarkers: ['package.json'], command: ['never-run'],
      checkBinary: () => { throw new Error('closed manager started a server'); },
    });
    await mgr.shutdown();
    assert.strictEqual(await mgr.ensureClient('/tmp/closed.lifecycle'), null);
    assert.strictEqual(mgr._spawning.size, 0);
  });

  it('shutdown reaps a pending initialize and prevents late client publication', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-shutdown-pending-'));
    const filePath = path.join(base, 'pending.lifecycle');
    const readyPath = path.join(base, 'initialize-observed');
    const releasePath = path.join(base, 'release-initialize');
    const exitedPath = path.join(base, 'fixture-exited');
    const fixturePath = require.resolve('../tests/helpers/lsp-pending-initialize-server.js');
    const server = {
      id: 'pending-lifecycle-fixture',
      rootMarkers: ['package.json'],
      checkBinary: () => process.execPath,
      command: [process.execPath, fixturePath, readyPath, releasePath, exitedPath],
      initialization: {},
    };
    const mgr = new LSPManager({ cwd: base });
    mgr._findServer = (ext) => ext === '.lifecycle' ? server : null;
    mgr._findAllServers = () => [server];
    fs.writeFileSync(path.join(base, 'package.json'), '{}');
    fs.writeFileSync(filePath, 'fixture');

    let pendingClient;
    let publishedAfterShutdown;
    let spawningAfterShutdown;
    let exitedBeforeRelease = false;
    let fixturePid;
    let spawning;
    try {
      spawning = mgr.ensureClient(filePath);
      await waitFor(() => fs.existsSync(readyPath), {
        label: 'fixture to receive initialize',
      });
      const initialize = JSON.parse(fs.readFileSync(readyPath, 'utf8'));
      fixturePid = initialize.serverPid;
      assert.strictEqual(initialize.clientProcessId, process.pid,
        'initialize must identify the parent client process, not the LSP child');

      await mgr.shutdown();
      assert.strictEqual(mgr._broken.size, 0,
        'intentional shutdown must not report a server as host-broken');
      assert.deepStrictEqual(await mgr.ensureAllClients(filePath), [],
        'ensureAllClients must not reopen a closed manager');
      assert.strictEqual(await mgr.hasClients(filePath), false,
        'hasClients must report false after shutdown');
      try {
        process.kill(fixturePid, 0);
      } catch (error) {
        exitedBeforeRelease = error && error.code === 'ESRCH';
      }
    } finally {
      // The current bug can publish after the first shutdown. A second shutdown
      // makes cleanup reliable while preserving the observations above for RED.
      fs.writeFileSync(releasePath, 'release');
      pendingClient = await spawning;
      publishedAfterShutdown = mgr._clients.size;
      spawningAfterShutdown = mgr._spawning.size;
      await mgr.shutdown();
      await waitFor(() => fs.existsSync(exitedPath), {
        label: 'pending-initialize fixture to exit',
      });
      fs.rmSync(base, { recursive: true, force: true });
    }

    assert.strictEqual(exitedBeforeRelease, true,
      'shutdown must reap a pending initialize before release');
    assert.strictEqual(pendingClient, null,
      'shutdown must terminate the pending initialize instead of allowing it to resolve');
    assert.strictEqual(publishedAfterShutdown, 0,
      'late initialize completion must not publish a client after shutdown');
    assert.strictEqual(spawningAfterShutdown, 0,
      'shutdown must leave no pending spawn entry');
  });

  it('shares ready-client cleanup between concurrent shutdown callers', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-concurrent-shutdown-'));
    const readyPath = path.join(base, 'ready');
    const releasePath = path.join(base, 'release');
    const exitedPath = path.join(base, 'exited');
    const filePath = path.join(base, 'ready.lifecycle');
    const server = { id: 'typescript', rootMarkers: ['package.json'], checkBinary: () => process.execPath,
      command: [process.execPath, require.resolve('../tests/helpers/lsp-pending-initialize-server.js'), readyPath, releasePath, exitedPath], initialization: {} };
    const mgr = new LSPManager({ cwd: base });
    mgr._findServer = () => server;
    fs.writeFileSync(path.join(base, 'package.json'), '{}'); fs.writeFileSync(filePath, 'fixture');
    try {
      const startup = mgr.ensureClient(filePath);
      await waitFor(() => fs.existsSync(readyPath), { label: 'ready fixture initialize' });
      assert.strictEqual(JSON.parse(fs.readFileSync(readyPath, 'utf8')).initializationOptions.disableAutomaticTypingAcquisition, true);
      fs.writeFileSync(releasePath, 'release');
      assert.ok(await startup);
      const first = mgr.shutdown();
      const second = mgr.shutdown();
      assert.strictEqual(first, second, 'concurrent shutdown callers must share cleanup');
      await first;
      const pid = JSON.parse(fs.readFileSync(readyPath, 'utf8')).serverPid;
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    } finally { await mgr.shutdown(); fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('cleans up and marks a server broken when initialize rejects', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-rejected-initialize-'));
    const readyPath = path.join(base, 'ready');
    const releasePath = path.join(base, 'release');
    const exitedPath = path.join(base, 'exited');
    const rejectPath = path.join(base, 'reject');
    const filePath = path.join(base, 'reject.lifecycle');
    const server = { id: 'rejected-initialize-fixture', rootMarkers: ['package.json'], checkBinary: () => process.execPath,
      command: [process.execPath, require.resolve('../tests/helpers/lsp-pending-initialize-server.js'), readyPath, releasePath, exitedPath, rejectPath], initialization: {} };
    const mgr = new LSPManager({ cwd: base });
    mgr._findServer = () => server;
    fs.writeFileSync(path.join(base, 'package.json'), '{}'); fs.writeFileSync(filePath, 'fixture');
    try {
      const startup = mgr.ensureClient(filePath);
      await waitFor(() => fs.existsSync(readyPath), { label: 'rejected fixture initialize' });
      fs.writeFileSync(rejectPath, 'reject'); fs.writeFileSync(releasePath, 'release');
      assert.strictEqual(await startup, null);
      assert.strictEqual(mgr._broken.has(`rejected-initialize-fixture:${base}`), true);
      await waitFor(() => fs.existsSync(exitedPath), { label: 'rejected fixture exit' });
    } finally { await mgr.shutdown(); fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('continues disposal after connection end throws', async () => {
    const calls = [];
    const proc = childProcessDouble((signal) => { calls.push(signal); proc.exitCode = 0; proc.emit('exit'); });
    const resource = new LspResource(proc, {
      end() { calls.push('end'); throw new Error('end failed'); },
      dispose() { calls.push('dispose'); },
    });
    await assert.rejects(resource.dispose(), /LSP resource cleanup failed/);
    assert.deepStrictEqual(calls, ['end', 'dispose', 'SIGTERM']);
  });

  it('rejects shutdown and retains a resource when process termination refuses', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const proc = childProcessDouble((signal) => {
      if (signal === 'SIGTERM') return;
      if (signal === 'SIGKILL') throw new Error('SIGKILL refused');
    });
    const resource = new LspResource(proc);
    const mgr = new LSPManager({ cwd: '/tmp' });
    mgr._resources.set('refusing:/tmp', resource);
    const shutdown = mgr.shutdown();
    t.mock.timers.tick(1000);
    await assert.rejects(shutdown, /LSP shutdown cleanup failed/);
    assert.strictEqual(mgr._resources.get('refusing:/tmp'), resource);
  });

  it('does not schedule a kill timer after synchronous process exit', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const signals = [];
    const proc = childProcessDouble((signal) => { signals.push(signal); proc.exitCode = 0; proc.emit('exit'); });
    await terminateProcess(proc);
    t.mock.timers.runAll();
    assert.deepStrictEqual(signals, ['SIGTERM']);
  });

  it('should mark a deterministic missing server binary as broken', async () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    try {
      const server = {
        id: 'missing-binary-fixture',
        rootMarkers: ['package.json'],
        checkBinary: () => null,
        command: ['never-run-fixture-command'],
      };
      mgr._findServer = (ext) => ext === '.missingbinary' ? server : null;
      const client = await mgr.ensureClient('/tmp/test.missingbinary');
      assert.strictEqual(client, null);
      assert.strictEqual(mgr._broken.has('missing-binary-fixture:/tmp'), true);
    } finally {
      await mgr.shutdown();
    }
  });

  it('_findAllServers should return multiple servers for .ts', () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    const servers = mgr._findAllServers('.ts');
    // .ts is handled by typescript, deno, eslint, biome (at minimum typescript)
    assert.ok(servers.length >= 1, 'should find at least one server for .ts');
    const ids = servers.map(s => s.id);
    assert.ok(ids.includes('typescript'), 'should include typescript server');
  });

  it('_findAllServers should return empty array for unknown ext', () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    const servers = mgr._findAllServers('.xyz');
    assert.deepStrictEqual(servers, []);
  });

  it('hasClients should return false for unknown extension', async () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    const result = await mgr.hasClients('/tmp/test.xyz');
    assert.strictEqual(result, false);
  });

  it('hasClients should return true for .ts when root found', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-hc-'));
    const mgr = new LSPManager({ cwd: base });
    try {
      fs.writeFileSync(path.join(base, 'package.json'), '{}');
      const filePath = path.join(base, 'test.ts');
      fs.writeFileSync(filePath, 'const x = 1;');
      const result = await mgr.hasClients(filePath);
      assert.strictEqual(result, true);
    } finally {
      await mgr.shutdown();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('hasClients should skip broken servers', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-hc-'));
    const mgr = new LSPManager({ cwd: base });
    try {
      fs.writeFileSync(path.join(base, 'package.json'), '{}');
      const filePath = path.join(base, 'test.ts');
      fs.writeFileSync(filePath, 'const x = 1;');
      // Mark all possible servers as broken for this root.
      for (const server of Object.values(SERVERS)) {
        if (server.extensions.includes('.ts')) {
          mgr._broken.add(`${server.id}:${base}`);
        }
      }
      const result = await mgr.hasClients(filePath);
      assert.strictEqual(result, false);
    } finally {
      await mgr.shutdown();
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('ensureAllClients should return empty for unknown ext', async () => {
    const mgr = new LSPManager({ cwd: '/tmp' });
    const clients = await mgr.ensureAllClients('/tmp/test.xyz');
    assert.deepStrictEqual(clients, []);
  });
});

describe('prettyDiagnostic', () => {
  it('should format an error diagnostic', () => {
    const result = prettyDiagnostic({
      severity: 1,
      range: { start: { line: 4, character: 10 } },
      message: 'Type error: x is not y',
    });
    assert.strictEqual(result, 'ERROR [5:11] Type error: x is not y');
  });

  it('should format a warning diagnostic', () => {
    const result = prettyDiagnostic({
      severity: 2,
      range: { start: { line: 0, character: 0 } },
      message: 'unused variable',
    });
    assert.strictEqual(result, 'WARN [1:1] unused variable');
  });

  it('should default to ERROR severity', () => {
    const result = prettyDiagnostic({
      range: { start: { line: 0, character: 0 } },
      message: 'something',
    });
    assert.ok(result.startsWith('ERROR'));
  });
});

describe('diagnosticReport', () => {
  it('should return empty string for no errors', () => {
    const result = diagnosticReport('/tmp/file.ts', [
      { severity: 2, range: { start: { line: 0, character: 0 } }, message: 'warn' },
    ]);
    assert.strictEqual(result, '');
  });

  it('should format errors in XML-like tags', () => {
    const result = diagnosticReport('/tmp/file.ts', [
      { severity: 1, range: { start: { line: 0, character: 0 } }, message: 'err1' },
    ]);
    assert.ok(result.includes('<diagnostics'));
    assert.ok(result.includes('ERROR'));
    assert.ok(result.includes('err1'));
  });
});

describe('withTimeout', () => {
  it('should resolve before timeout', async () => {
    const result = await withTimeout(Promise.resolve(42), 1000);
    assert.strictEqual(result, 42);
  });

  it('should reject on timeout', async () => {
    await assert.rejects(
      withTimeout(new Promise(() => {}), 50),
      /Timeout/,
    );
  });
});
