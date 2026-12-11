'use strict';
const S = require('../state');
const assert = require('node:assert/strict');



function assertNoRuntimeTokenAlias(env, label) {
  for (const key of S.WORKER_TOKEN_KEYS) {
    assert.equal(env[key], undefined, `${label}: runtime token alias ${key} must not reach a worker`);
  }
}

function fakeToken() {
  return 'ctmw_' + '7'.repeat(32);
}

// Simulates the env assembly resolveCreateLaunchParams performs around a worker's msg.env:
// inherited process env (here standing in for whatever the real process.env carries,
// INCLUDING a stray Anthropic key) + `.ctm.json` env (sanitized) + the launch env, then the
// same sanitizeAnthropicAuth() pass a real spawn goes through.
function buildSpawnEnv({ cmd, launchEnv, ctmJsonEnv = {}, inheritedEnv = {} }) {
  const projectEnv = S.sanitizeWorkerEnv(ctmJsonEnv);
  const env = { ...inheritedEnv, ...projectEnv, ...launchEnv };
  S.sanitizeAnthropicAuth(env, cmd, { launchEnv });
  S.sanitizeOpenAiAuth(env, cmd);
  return env;
}

function matrixCases() {
  const cases = [];
  for (const workerProfile of ['legacy', 'implementation']) {
    for (const agent of ['claude', 'codex']) {
      for (const mcpServers of [{}, { 'memda': { command: 'node', args: ['bin/memda-mcp-stdio.js'] } }]) {
        for (const settingSources of [['project', 'local'], ['user', 'project', 'local']]) {
          for (const allowedTools of [undefined, ['Agent', 'Task', 'mcp__memda', 'Bash']]) {
            cases.push({ workerProfile, agent, mcpServers, settingSources, allowedTools });
          }
        }
      }
    }
  }
  return cases;
}

function plantedCtmApiEnv() {
  return {
    CTM_SESSION_MEMORY_API_BASE_URL: 'http://127.0.0.1:3456',
    CTM_API_BASE_URL: 'http://127.0.0.1:3456',
    CTM_BASE_URL: 'http://127.0.0.1:3456',
    PATH: '/usr/bin',
  };
}

// The exact JSON the posture table pins for a workspace-write lead, with the lead's domain list.
function expectedClaudeSandboxBlock(allowedDomains) {
  return { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, network: { allowedDomains } };
}

function matrixPostures() {
  return [
    {
      label: 'lead=workspace-write network=off', leadPosture: { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'off', allowedDomains: null, cwd: '/lead' },
      claudeSandbox: expectedClaudeSandboxBlock([]),
      codexArg: 'sandbox_workspace_write.network_access=false',
    },
    {
      label: 'lead=workspace-write network=on (lead domains known)', leadPosture: { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'on', allowedDomains: ['api.example.com', 'registry.example.com'], cwd: '/lead' },
      claudeSandbox: expectedClaudeSandboxBlock(['api.example.com', 'registry.example.com']),
      codexArg: 'sandbox_workspace_write.network_access=true',
    },
    {
      label: 'lead=workspace-write network=on (domains unknown)', leadPosture: { source: 'codex_turn_context', sandbox: 'workspace-write', network: 'on', allowedDomains: null, cwd: '/lead' },
      claudeSandbox: expectedClaudeSandboxBlock([]),
      codexArg: 'sandbox_workspace_write.network_access=true',
    },
    {
      label: 'lead=none (a Claude lead without the hook sandbox)', leadPosture: { source: 'ctm_launch', sandbox: 'none', network: 'on', allowedDomains: null, cwd: '/lead' },
      claudeSandbox: null,
      codexArg: null,
    },
  ];
}

// Same ctx shape the other resolveCreateLaunchParams tests in this file use. server.js injects both
// `isPrimaryInstance` and `instanceRole` (the role, not isPrimaryInstance, decides the sandbox).
function launchCtx(overrides = {}) {
  return {
    msg: { title: '', label: '', cmd: 'sh', args: [], cwd: '/tmp/proj', env: {} },
    ws: null, id: '5e55efc0-5e55-4359-83af-25bacb2127fb', preparedLaunchPlan: {},
    serverConfig: { SHELL: '/bin/sh', HOME: '/tmp' }, cwd: '/tmp/proj', PORT: 3456,
    codexResumeCwdGuardEnabled: false, nativeAgentModelArgsEnabled: false,
    nativeModelArgsTraceEnabled: false, codexSandboxFlagEnabled: false,
    approvalHookSandboxFlagEnabled: false, wsSend: () => {}, detachOwnerMutation: () => {},
    recordCodexResumeCwdMismatch: () => {}, withCodexResumeCd: (args) => args,
    isResumeLaunchFn: () => false, prependMemdaBinToSessionPath: () => {},
    executionLocalityEnv: () => ({}), recordSessionDiagnostic: () => {},
    ...overrides,
  };
}
exports.assertNoRuntimeTokenAlias = assertNoRuntimeTokenAlias;
exports.fakeToken = fakeToken;
exports.buildSpawnEnv = buildSpawnEnv;
exports.matrixCases = matrixCases;
exports.plantedCtmApiEnv = plantedCtmApiEnv;
exports.expectedClaudeSandboxBlock = expectedClaudeSandboxBlock;
exports.matrixPostures = matrixPostures;
exports.launchCtx = launchCtx;
