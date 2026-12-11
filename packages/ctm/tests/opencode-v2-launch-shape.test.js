'use strict';

// The OpenCode 2.x launch SHAPE, driven through the REAL
// resolveCreateLaunchParams.
//   Every 2.x launch — fresh AND restore — gains `--standalone`, so the tab runs its own
//        private server and the tab's env / OPENCODE_CONFIG_CONTENT reach the process that makes
//        model calls (a plain 2.x TUI attaches to a shared service that ignores both).
//   CTM mints the 2.x session id, `ses_<CTM session UUID without dashes>`, appends
//        `--session <minted>`, and returns it as `_injectedOpencodeSessionId` — deliberately NOT
//        `_injectedSessionId`, which drives Claude-only JSONL/project-dir side effects downstream.
// A v1 or unknown line leaves argv byte-identical to main.
//
// No real `opencode` binary is ever run: the detected line is primed through the module's own
// cached reader (primeOpencodeLine) against a throwaway package tree under os.tmpdir(), so nothing
// here depends on the host's PATH — and the sync launch path reads it back with no fs at all.

const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveCreateLaunchParams } = require('../lib/create/resolve-launch-params');
const { primeOpencodeLine, peekOpencodeLine, _resetOpencodeCliCache } = require('../lib/opencode-cli');

const SESSION_ID = '5e556aca-5e55-3918-1df6-15c60351befe';
const MINTED = `ses_${SESSION_ID.replace(/-/g, '')}`;

const tempRoots = [];

function makeTempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-v2-shape-'));
  tempRoots.push(root);
  return root;
}

// `<root>/node_modules/<name>/package.json` + a `<root>/bin/opencode` symlink to its payload;
// returns the env the binary is discovered through (mirrors tests/opencode-cli.test.js).
function installPackage(root, { name, version }) {
  const pkgDir = name.startsWith('@')
    ? path.join(root, 'node_modules', ...name.split('/'))
    : path.join(root, 'node_modules', name);
  fs.mkdirSync(path.join(pkgDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name, version }));
  const exe = path.join(pkgDir, 'bin', 'opencode.exe');
  fs.writeFileSync(exe, '');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.symlinkSync(exe, path.join(binDir, 'opencode'));
  return { PATH: binDir };
}

// A minimal, fully stubbed resolveCreateLaunchParams ctx: no ws, no DB mutation, no preflight.
function makeCtx({ id = SESSION_ID, preparedLaunchPlan = {}, msg = {} } = {}) {
  return {
    msg,
    ws: null,
    id,
    preparedLaunchPlan,
    serverConfig: {},
    PORT: 3456,
    cwd: '/work',
    codexResumeCwdGuardEnabled: false,
    nativeAgentModelArgsEnabled: true,
    nativeModelArgsTraceEnabled: false,
    codexSandboxFlagEnabled: false,
    approvalHookSandboxFlagEnabled: false,
    wsSend: () => {},
    detachOwnerMutation: () => {},
    recordCodexResumeCwdMismatch: () => {},
    withCodexResumeCd: (a) => a,
    isResumeLaunchFn: () => false,
    prependMemdaBinToSessionPath: () => {},
    executionLocalityEnv: () => ({}),
    recordSessionDiagnostic: () => {},
    isPrimaryInstance: true,
    seedTitle: undefined,
  };
}

// Prime the line cache the launch path reads, exactly as server.js's handleCreate does with an
// `await primeOpencodeLine()` before it builds any OpenCode argv.
async function primeLine({ name, version }) {
  const root = makeTempRoot();
  const env = installPackage(root, { name, version });
  await primeOpencodeLine({ env });
  return peekOpencodeLine();
}

beforeEach(() => { _resetOpencodeCliCache(); });

after(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});

// --------------------------------------------------------------------- The v2 shape

test('a FRESH OpenCode v2 launch gets --standalone, the minted --session, and no --model', async () => {
  assert.equal(await primeLine({ name: '@opencode/cli', version: '2.2.4' }), 'v2');

  const out = resolveCreateLaunchParams(makeCtx({
    preparedLaunchPlan: { cmd: 'opencode', args: [] },
    msg: { model_id: 'zai/glm-5.2' },
  }));

  assert.deepEqual(out.args, ['--standalone', '--session', MINTED]);
  assert.equal(out.args.includes('--model'), false, 'a 2.x TUI rejects --model (it prints usage and exits)');
  assert.equal(out._injectedOpencodeSessionId, MINTED);
  assert.equal(out._injectedSessionId, null, 'the Claude-only field stays null for an OpenCode tab');
  assert.equal(out.createAgentType, 'opencode');
});

test('a v2 RESTORE whose plan already carries --session keeps it and gains --standalone', async () => {
  assert.equal(await primeLine({ name: '@opencode/cli', version: '2.2.4' }), 'v2');

  const out = resolveCreateLaunchParams(makeCtx({
    preparedLaunchPlan: { cmd: 'opencode', args: ['--session', 'ses_abc'] },
  }));

  assert.deepEqual(out.args, ['--standalone', '--session', 'ses_abc']);
  assert.equal(out._injectedOpencodeSessionId, null, 'a stored id is never re-minted');
});

test('a v2 launch gains --standalone exactly once', async () => {
  assert.equal(await primeLine({ name: '@opencode/cli', version: '2.2.4' }), 'v2');

  const out = resolveCreateLaunchParams(makeCtx({
    preparedLaunchPlan: { cmd: 'opencode', args: ['--standalone', '--session', 'ses_abc'] },
  }));

  assert.deepEqual(out.args, ['--standalone', '--session', 'ses_abc']);
});

for (const [label, args] of [
  ['--continue', ['--continue']],
  ['-c', ['-c']],
  ['-s <id>', ['-s', 'ses_abc']],
  ['--session=<id>', ['--session=ses_abc']],
]) {
  test(`a v2 launch that already names a session (${label}) gets --standalone and NO minted id`, async () => {
    assert.equal(await primeLine({ name: '@opencode/cli', version: '2.2.4' }), 'v2');

    const out = resolveCreateLaunchParams(makeCtx({ preparedLaunchPlan: { cmd: 'opencode', args: [...args] } }));

    assert.deepEqual(out.args, ['--standalone', ...args]);
    assert.equal(out._injectedOpencodeSessionId, null);
  });
}

test('a v2 launch with a non-UUID CTM id gets --standalone and injects no session', async () => {
  assert.equal(await primeLine({ name: '@opencode/cli', version: '2.2.4' }), 'v2');

  const out = resolveCreateLaunchParams(makeCtx({
    id: 'not-a-uuid',
    preparedLaunchPlan: { cmd: 'opencode', args: [] },
  }));

  assert.deepEqual(out.args, ['--standalone']);
  assert.equal(out._injectedOpencodeSessionId, null);
});

// ------------------------------------------------------- v1 byte-identity

test('a FRESH OpenCode v1 launch argv is byte-identical (only the injected --model)', async () => {
  assert.equal(await primeLine({ name: 'opencode-ai', version: '1.19.5' }), 'v1');

  const out = resolveCreateLaunchParams(makeCtx({
    preparedLaunchPlan: { cmd: 'opencode', args: [] },
    msg: { model_id: 'zai/glm-5.2' },
  }));

  assert.deepEqual(out.args, ['--model', 'zai/glm-5.2']);
  assert.equal(out._injectedOpencodeSessionId, null);
});

test('a v1 RESTORE argv is byte-identical to the plan', async () => {
  assert.equal(await primeLine({ name: 'opencode-ai', version: '1.19.5' }), 'v1');

  const out = resolveCreateLaunchParams(makeCtx({
    preparedLaunchPlan: { cmd: 'opencode', args: ['--session', 'ses_abc'] },
  }));

  assert.deepEqual(out.args, ['--session', 'ses_abc']);
  assert.equal(out._injectedOpencodeSessionId, null);
});

// ------------------------------------------------------------- No other agent is touched

test('a non-OpenCode agent never consults the OpenCode line and never gains --standalone', () => {
  const out = resolveCreateLaunchParams(makeCtx({
    preparedLaunchPlan: { cmd: 'gemini', args: ['--session', 'g-1'] },
  }));

  assert.equal(out.args.includes('--standalone'), false);
  assert.equal(out._injectedOpencodeSessionId, null);
  assert.equal(out.createAgentType, 'gemini');
});
