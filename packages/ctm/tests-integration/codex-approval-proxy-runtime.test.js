'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const {
  injectCodexRemoteArgs,
  prepareCodexApprovalProxyRuntime,
  decideCodexApprovalRequest,
} = require('../lib/codex-approval-proxy-runtime');

const { parseCodexApprovalRequest } = require('../lib/codex-approval-bridge');

test('structured decision binds evidence and request identity; missing evidence asks instead of aborting', async () => {
  const calls = [];
  const approvalAgent = {
    decideApproval: async (context, session, options) => {
      calls.push({ context, session, options });
      if (!options.semanticEvidence?.complete) {
        return { decision: 'ask', decidedBy: 'policy', reasonCode: 'structured_command_missing' };
      }
      return context.command === 'halt'
        ? { decision: 'ask', decidedBy: 'blocklist' }
        : { decision: 'allow', decidedBy: 'auto' };
    },
  };
  const dangerous = parseCodexApprovalRequest('item/commandExecution/requestApproval', {
    itemId: 'item-1', threadId: 'thread-1', turnId: 'turn-1',
    approvalId: 'approval-1', command: 'halt', cwd: '/project',
  });
  dangerous.request = { ...dangerous.request, rpcId: 'rpc-1' };
  assert.equal(await decideCodexApprovalRequest({
    request: dangerous, approvalAgent, session: { id: 's', cwd: '/project' }, sessionId: 's',
  }), 'abort');
  assert.equal(calls[0].options.semanticEvidence.complete, true);
  assert.equal(calls[0].options.semanticEvidence.identity.rpcId, 'rpc-1');
  assert.equal(calls[0].options.callId, 'item-1');
  assert.equal(calls[0].options.turnId, 'turn-1');
  assert.equal(calls[0].options.approvalId, 'approval-1');
  assert.equal(calls[0].context.toolInput.codexRequest.rpcId, 'rpc-1');

  const missing = parseCodexApprovalRequest('item/commandExecution/requestApproval', {
    itemId: 'item-2', commandActions: [{ type: 'read', command: 'halt' }], cwd: '/project',
  });
  missing.request = { ...missing.request, rpcId: 'rpc-2' };
  assert.equal(await decideCodexApprovalRequest({
    request: missing, approvalAgent, session: { id: 's', cwd: '/project' }, sessionId: 's',
  }), 'ask');
});

test('provider request cwd drives analysis while session cwd remains the authorized project root', async () => {
  let captured;
  const request = parseCodexApprovalRequest('item/commandExecution/requestApproval', {
    itemId: 'item-subdir', command: 'printf ok', cwd: '/project/subdir',
  });
  request.request = { ...request.request, rpcId: 'rpc-subdir' };
  await decideCodexApprovalRequest({
    request,
    approvalAgent: {
      decideApproval: async (context, session, options) => {
        captured = { context, session, options };
        return { decision: 'allow' };
      },
    },
    session: { id: 's', cwd: '/project' },
    sessionId: 's',
  });
  assert.equal(captured.context.cwd, '/project/subdir');
  assert.equal(captured.context.projectRoot, '/project');
  assert.equal(captured.options.semanticEvidence.cwd, '/project/subdir');
  assert.equal(captured.options.semanticEvidence.projectRoot, '/project');
});

test('structured allow is withheld when blocklist policy changes during the kernel decision', async () => {
  let revision = 'revision-1';
  const request = parseCodexApprovalRequest('item/commandExecution/requestApproval', {
    itemId: 'item-policy-race', command: 'printf ok', cwd: '/project',
  });
  request.request = { ...request.request, rpcId: 'rpc-policy-race' };
  const decision = await decideCodexApprovalRequest({
    request,
    approvalAgent: {
      decideApproval: async () => {
        revision = 'revision-2';
        return {
          decision: 'allow', decidedBy: 'auto',
          blocklistPolicyRevision: 'revision-1',
        };
      },
      getApprovalBlocklistPolicyRevision: () => revision,
    },
    session: { id: 's', cwd: '/project' },
    sessionId: 's',
  });
  assert.equal(decision, 'ask');
});

test('structured allow fails closed when the policy revision getter or evaluated revision is missing', async () => {
  const request = parseCodexApprovalRequest('item/commandExecution/requestApproval', {
    itemId: 'item-policy-missing', command: 'printf ok', cwd: '/project',
  });
  request.request = { ...request.request, rpcId: 'rpc-policy-missing' };
  for (const approvalAgent of [
    { decideApproval: async () => ({ decision: 'allow', blocklistPolicyRevision: 'r1' }) },
    { decideApproval: async () => ({ decision: 'allow' }), getApprovalBlocklistPolicyRevision: () => 'r1' },
    { decideApproval: async () => ({ decision: 'allow', blocklistPolicyRevision: '   ' }), getApprovalBlocklistPolicyRevision: () => '   ' },
    { decideApproval: async () => ({ decision: 'allow', blocklistPolicyRevision: 'r1' }), getApprovalBlocklistPolicyRevision: () => '' },
    { decideApproval: async () => ({ decision: 'allow', blocklistPolicyRevision: 'r1' }), getApprovalBlocklistPolicyRevision: () => { throw new Error('read failed'); } },
  ]) {
    assert.equal(await decideCodexApprovalRequest({ request, approvalAgent, session: { id: 's', cwd: '/project' }, sessionId: 's' }), 'ask');
  }
  assert.equal(await decideCodexApprovalRequest({
    request,
    approvalAgent: { decideApproval: async () => ({ decision: 'allow', blocklistPolicyRevision: 'r1' }), getApprovalBlocklistPolicyRevision: () => 'r1' },
    session: { id: 's', cwd: '/project' }, sessionId: 's',
  }), 'allow');
});

test('remote argv changes only for a proved-ready proxy and preserves user remote intent', () => {
  const args = ['resume', 'thread-1'];
  assert.equal(injectCodexRemoteArgs(args, { ready: false }), args);
  assert.deepEqual(injectCodexRemoteArgs(args, { ready: true, socketPath: '/tmp/front.sock' }), [
    '--remote', 'unix:///tmp/front.sock', 'resume', 'thread-1',
  ]);
  const own = ['--remote', 'unix:///tmp/user.sock', 'resume', 'thread-1'];
  assert.equal(injectCodexRemoteArgs(own, { ready: true, socketPath: '/tmp/front.sock' }), own);
});

test('preparation starts a private app-server, proves its socket, starts proxy, and returns cleanup', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-codex-runtime-'));
  const child = new EventEmitter();
  child.killed = false;
  child.kill = signal => { child.killed = signal; child.emit('exit', 0, signal); return true; };
  const spawns = [];
  const proxyCalls = [];
  const result = await prepareCodexApprovalProxyRuntime({
    enabled: true,
    mode: 'shadow',
    sessionId: 'session-1',
    generation: 3,
    dataDir: dir,
    cmd: '/opt/homebrew/bin/codex',
    args: ['resume', 'thread-1'],
    cwd: dir,
    env: { PATH: '/bin' },
    spawnFn: (cmd, args, options) => { spawns.push({ cmd, args, options }); return child; },
    waitForSocket: async socketPath => { proxyCalls.push(['wait', socketPath]); },
    createProxy: options => ({
      start: async () => { proxyCalls.push(['start', options]); },
      close: async () => { proxyCalls.push(['close']); },
    }),
  });

  assert.equal(result.ready, true);
  assert.deepEqual(spawns[0].args.slice(0, 3), ['app-server', '--listen', `unix://${result.upstreamSocketPath}`]);
  assert.deepEqual(result.args.slice(0, 2), ['--remote', `unix://${result.socketPath}`]);
  assert.equal(proxyCalls[0][0], 'wait');
  assert.equal(proxyCalls[1][0], 'start');
  await result.close();
  assert.equal(child.killed, 'SIGTERM');
  assert.equal(proxyCalls.at(-1)[0], 'close');
});

test('disabled, non-Codex, and user-remote launches remain byte-identical', async () => {
  const base = { sessionId: 's', dataDir: '/tmp', args: ['resume', 't'], cwd: '/tmp', env: {} };
  for (const input of [
    { ...base, enabled: false, cmd: 'codex' },
    { ...base, enabled: true, cmd: 'claude' },
    { ...base, enabled: true, cmd: 'codex', args: ['--remote', 'unix:///tmp/user.sock'] },
  ]) {
    const result = await prepareCodexApprovalProxyRuntime(input);
    assert.equal(result.ready, false);
    assert.equal(result.args, input.args);
  }
});

test('runtime rejects relative data directories and spawn errors without hanging', async () => {
  await assert.rejects(prepareCodexApprovalProxyRuntime({
    enabled: true,
    cmd: '/usr/local/bin/codex',
    dataDir: 'relative',
  }), /dataDir must be absolute/);

  const child = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  const result = prepareCodexApprovalProxyRuntime({
    enabled: true,
    cmd: '/usr/local/bin/codex',
    dataDir: '/tmp/ctm-codex-spawn-error',
    sessionId: 'spawn-error',
    // No readinessTimeoutMs: the production default (5 s, lib/codex-approval-proxy-runtime.js:82)
    // is the guard; the spawn error below is what settles this case.
    spawnFn: () => {
      process.nextTick(() => child.emit('error', Object.assign(new Error('ENOENT'), {
        code: 'ENOENT',
      })));
      return child;
    },
  });
  await assert.rejects(result, { code: 'ENOENT' });
  assert.equal(child.killed, true);
});

test('server proves proxy readiness before PTY spawn and owns cleanup', () => {
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const provider = require('../tests/helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'session-create', 'provider-process.js')));
  const prepareAt = provider.indexOf('beginCodexApprovalProxyPreparation({');
  const spawnAt = provider.indexOf("_perfTracker.runSyncProbed('handleCreate:spawnSessionPty'");
  assert.ok(prepareAt > 0 && prepareAt < spawnAt);
  assert.match(server, /sessionCreateProvider[.]prepareProviderSession/);
  assert.match(provider, /handleCreate:spawnSessionPty/);
  assert.match(provider, /bindCodexApprovalProxyToPty\(\s*runtime,\s*providerState[.]ptyProcess,?\s*\)/);
  assert.match(provider, /codexApprovalProxyOwnsApprovals:\s*runtime[?][.]ready === true\s*&& runtime[.]mode === 'canary'/);
  assert.match(provider, /_codexApprovalProxyOwnsApprovals:\s*codexApprovalProxyOwnsApprovals === true/);
});

test('proxy rollout modes reuse the registered app-server control with zero registry growth', () => {
  const manifest = fs.readFileSync(path.join(__dirname, '..', 'lib', 'feature-manifest.js'), 'utf8');
  assert.match(manifest, /env: "CTM_CODEX_APPSERVER_READINESS"/);
  assert.doesNotMatch(manifest, /CTM_CODEX_APPROVAL_PROXY_(?:SHADOW|CANARY)/);
  const server = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const parser = fs.readFileSync(path.join(__dirname, '..', 'lib', 'codex-readiness-flag.js'), 'utf8');
  assert.match(server, /codexReadinessMode\(process\.env\)/);
  assert.match(parser, /CTM_CODEX_APPSERVER_READINESS/);
  assert.match(server, /=== 'proxy-shadow'/);
  assert.match(server, /=== 'proxy-canary'/);
});
