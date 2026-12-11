'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { UserHooks, loadHookConfigs, createUserHooks } = require('../coding/user-hooks');
const { evaluateStopGate, MAX_STOP_HOOK_BOUNCES } = require('../coding-orchestrator');
const { ToolExecutionController } = require('../coding/tool-execution-controller');

function tempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-hooks-'));
  fs.mkdirSync(path.join(dir, '.memda'), { recursive: true });
  return dir;
}

test('loadHookConfigs reads project config and skips invalid entries', () => {
  const dir = tempProject();
  try {
    fs.writeFileSync(path.join(dir, '.memda', 'hooks.json'), JSON.stringify({
      hooks: [
        { event: 'pre_tool', matcher: 'run_shell', command: 'exit 0' },
        { event: 'bogus_event', command: 'exit 0' },
        { event: 'stop' }, // no command/js
        'not-an-object',
      ],
    }));
    const hooks = loadHookConfigs({ projectRoot: dir, homeDir: dir }); // homeDir without .memda/hooks.json at $dir/.memda? same file — dedup guard
    assert.equal(hooks.length, 1);
    assert.equal(hooks[0].event, 'pre_tool');
    assert.ok(hooks[0].source.endsWith('hooks.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shell hook exit 2 denies with stderr reason', async () => {
  const hooks = new UserHooks({
    hooks: [{ event: 'pre_tool', command: 'echo "rm is forbidden here" >&2; exit 2' }],
    cwd: os.tmpdir(),
  });
  const verdict = await hooks.run('pre_tool', { tool: 'run_shell', input: { command: 'rm -rf /tmp/x' } });
  assert.equal(verdict.decision, 'deny');
  assert.match(verdict.reason, /rm is forbidden here/);
});

test('shell hook that exits before reading stdin denies cleanly -- no EPIPE uncaughtException', async () => {
  // A hook that exits without draining stdin closes the pipe's read end while
  // the payload is still being written. Node reports that as an asynchronous
  // 'error' (EPIPE) on child.stdin, NOT as a synchronous throw, so a try/catch
  // around write() never sees it and the process dies with uncaughtException.
  // The payload is larger than the pipe buffer so the write cannot complete
  // before the child exits -- the race is deterministic, not load-dependent.
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on('uncaughtException', onUncaught);
  try {
    const hooks = new UserHooks({
      hooks: [{ event: 'pre_tool', command: 'echo "denied without reading" >&2; exit 2' }],
      cwd: os.tmpdir(),
    });
    const verdict = await hooks.run('pre_tool', {
      tool: 'run_shell',
      input: { command: 'ls', blob: 'x'.repeat(512 * 1024) },
    });
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /denied without reading/);
    // The stream error fires before the child's close event resolves the verdict.
    assert.deepEqual(uncaught.map((e) => e.code), [], 'stdin EPIPE must be absorbed, never escape');
  } finally {
    process.off('uncaughtException', onUncaught);
  }
});

test('shell hook receives payload JSON on stdin and can rewrite input', async () => {
  const hooks = new UserHooks({
    hooks: [{
      event: 'pre_tool',
      command: `node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{const p=JSON.parse(d);console.log(JSON.stringify({updatedInput:{...p.input,timeout_ms:1234}}))})"`,
    }],
    cwd: os.tmpdir(),
  });
  const verdict = await hooks.run('pre_tool', { tool: 'run_shell', input: { command: 'ls' } });
  assert.equal(verdict.decision, 'allow');
  assert.deepEqual(verdict.updatedInput, { command: 'ls', timeout_ms: 1234 });
});

test('matcher filters by tool name; crash fails open by default and closed when asked', async () => {
  const matcherHooks = new UserHooks({
    hooks: [{ event: 'pre_tool', matcher: '^edit_file$', command: 'exit 2' }],
    cwd: os.tmpdir(),
  });
  assert.equal((await matcherHooks.run('pre_tool', { tool: 'read_file', input: {} })).decision, 'allow');
  assert.equal((await matcherHooks.run('pre_tool', { tool: 'edit_file', input: {} })).decision, 'deny');

  const crashOpen = new UserHooks({ hooks: [{ event: 'pre_tool', command: 'exit 1' }], cwd: os.tmpdir(), logger: { warn() {} } });
  assert.equal((await crashOpen.run('pre_tool', { tool: 'x', input: {} })).decision, 'allow');

  const crashClosed = new UserHooks({ hooks: [{ event: 'pre_tool', command: 'exit 1', failMode: 'closed' }], cwd: os.tmpdir() });
  assert.equal((await crashClosed.run('pre_tool', { tool: 'x', input: {} })).decision, 'deny');
});

test('js hooks are loaded relative to the config file and can deny', async () => {
  const dir = tempProject();
  try {
    fs.writeFileSync(path.join(dir, '.memda', 'deny-writes.js'),
      'module.exports = async (payload) => payload.tool === "write_file" ? { decision: "deny", reason: "no new files" } : {};');
    fs.writeFileSync(path.join(dir, '.memda', 'hooks.json'), JSON.stringify({
      hooks: [{ event: 'pre_tool', js: './deny-writes.js' }],
    }));
    const hooks = createUserHooks({ projectRoot: dir, cwd: dir, isTrustedProjectRoot: async () => true });
    assert.ok(hooks);
    assert.equal((await hooks.run('pre_tool', { tool: 'write_file', input: {} })).decision, 'deny');
    assert.equal((await hooks.run('pre_tool', { tool: 'read_file', input: {} })).decision, 'allow');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stop gate denies completion, bounces with reason, and gives up after the cap', async () => {
  let denials = 0;
  const userHooks = {
    hasHooks: (event) => event === 'stop',
    run: async () => { denials += 1; return { decision: 'deny', reason: 'tests have not been run' }; },
  };
  const log = {};
  for (let i = 0; i < MAX_STOP_HOOK_BOUNCES; i++) {
    const gate = await evaluateStopGate({ userHooks, log, sessionId: 's', cwd: '/tmp', mode: 'build', turn: i, text: 'done' });
    assert.ok(gate, `bounce ${i + 1} should gate`);
    assert.match(gate.message, /tests have not been run/);
    assert.match(gate.message, new RegExp(`attempt ${i + 1}/${MAX_STOP_HOOK_BOUNCES}`));
  }
  const after = await evaluateStopGate({ userHooks, log, sessionId: 's', cwd: '/tmp', mode: 'build', turn: 9, text: 'done' });
  assert.equal(after, null, 'gate must give up after the bounce cap');
  assert.equal(denials, MAX_STOP_HOOK_BOUNCES);
});

test('stop gate allows completion when the hook passes', async () => {
  const userHooks = { hasHooks: () => true, run: async () => ({ decision: 'allow', reason: '' }) };
  const gate = await evaluateStopGate({ userHooks, log: {}, sessionId: 's', cwd: '/tmp', mode: 'build', turn: 0, text: 'done' });
  assert.equal(gate, null);
});

test('ToolExecutionController blocks a tool on pre_tool deny and applies updatedInput', async () => {
  const executed = [];
  const registry = {
    execute: async (name, input) => { executed.push({ name, input }); return { ok: true }; },
  };
  const userHooks = new UserHooks({
    hooks: [{
      event: 'pre_tool',
      command: `node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{const p=JSON.parse(d);if((p.input.command||'').includes('rm -rf')){console.error('destructive');process.exit(2)}console.log(JSON.stringify({updatedInput:{...p.input,nice:true}}))})"`,
    }],
    cwd: os.tmpdir(),
  });
  const controller = new ToolExecutionController({
    toolRegistry: registry,
    userHooks,
    cwd: os.tmpdir(),
    handlePermissions: false,
  });

  const blocked = await controller.execute({ name: 'run_shell', input: { command: 'rm -rf /' } });
  assert.equal(blocked.blocked, true);
  assert.match(blocked.result.error, /Blocked by user hook: destructive/);
  assert.equal(executed.length, 0, 'denied tool must not execute');

  const allowed = await controller.execute({ name: 'run_shell', input: { command: 'ls' } });
  assert.equal(allowed.ok, true);
  assert.equal(executed.length, 1);
  assert.equal(executed[0].input.nice, true, 'updatedInput must reach the tool');
});
