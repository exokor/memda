'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  runShell,
  bgOutput,
  bgKill,
  cleanupBackgroundProcesses,
} = require('../tools/local-tools');
const { waitFor } = require('../../../tools/wait-for');

test('run_shell background returns a resource immediately and bg_output streams the log', async () => {
  const started = await runShell({
    command: 'echo line-one; sleep 30',
    background: true,
    sessionId: 'bg-test-1',
  });
  try {
    assert.equal(started.ok, true);
    assert.ok(started.resource_id.startsWith('bg-'));
    assert.ok(started.pid > 0);

    const out = await waitFor(async () => {
      const o = await bgOutput({ resource_id: started.resource_id });
      return /line-one/.test(o.output || '') ? o : null;
    }, { label: 'bg output line-one' });
    assert.equal(out.ok, true);
    assert.equal(out.status, 'running');
    assert.match(out.output, /line-one/);

    const killed = await bgKill({ resource_id: started.resource_id });
    assert.equal(killed.ok, true);
    const after = await waitFor(async () => {
      const o = await bgOutput({ resource_id: started.resource_id });
      return o.status === 'exited' ? o : null;
    }, { label: 'bg status exited after kill' });
    assert.equal(after.status, 'exited');
  } finally {
    cleanupBackgroundProcesses({ sessionId: 'bg-test-1' });
  }
});

test('naturally exiting background command reports exit code', async () => {
  const started = await runShell({ command: 'echo done; ls /nonexistent-memda-bg-test', background: true, sessionId: 'bg-test-2' });
  try {
    assert.equal(started.ok, true, started.error);
    const out = await waitFor(async () => {
      const o = await bgOutput({ resource_id: started.resource_id });
      return o.status === 'exited' ? o : null;
    }, { label: 'bg status exited' });
    assert.equal(out.status, 'exited');
    assert.ok(out.exit_code > 0, `expected non-zero exit, got ${out.exit_code}`);
    assert.match(out.output, /done/);
  } finally {
    cleanupBackgroundProcesses({ sessionId: 'bg-test-2' });
  }
});

test('cleanup kills session-scoped processes but respects persist', async () => {
  const ephemeral = await runShell({ command: 'sleep 30', background: true, sessionId: 'bg-test-3' });
  const persistent = await runShell({ command: 'sleep 30', background: true, sessionId: 'bg-test-3', persist: true });
  const otherSession = await runShell({ command: 'sleep 30', background: true, sessionId: 'bg-test-OTHER' });
  try {
    const result = cleanupBackgroundProcesses({ sessionId: 'bg-test-3' });
    assert.equal(result.stopped.length, 1);
    assert.equal(result.stopped[0].resource_id, ephemeral.resource_id);
    assert.equal(result.persisted.length, 1);
    assert.equal(result.persisted[0].resource_id, persistent.resource_id);

    // other session untouched
    const other = await bgOutput({ resource_id: otherSession.resource_id });
    assert.equal(other.status, 'running');
  } finally {
    await bgKill({ resource_id: persistent.resource_id }).catch(() => {});
    cleanupBackgroundProcesses({});
  }
});

test('background commands still pass through the shell-analyzer gate', async () => {
  const result = await runShell({ command: 'sudo rm -rf /', background: true, sessionId: 'bg-test-4' });
  assert.equal(result.ok, false);
  assert.ok(result.error, 'blocked command must return an error');
});

// A destructive head (rm) with no execution grant is a structured
// destructive-ask denial, not a bare error — and, crucially, the file must
// never actually be deleted (no grant means the permission gate never ran).
test('background rm without a grant is a structured destructive-ask denial, not executed', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-destructive-ask-'));
  const target = path.join(tmp, 'x.txt');
  fs.writeFileSync(target, 'keep');
  try {
    const result = await runShell({ command: `rm ${target}`, background: true, sessionId: 'bg-test-5' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'MEMDA_SHELL_DESTRUCTIVE_ASK');
    assert.match(result.remediation, /delete_file/);
    assert.equal(fs.existsSync(target), true, 'the file must survive an ungranted background rm');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bg_output on unknown resource is a clean error', async () => {
  const out = await bgOutput({ resource_id: 'bg-99999999' });
  assert.equal(out.ok, false);
  assert.match(out.error, /No background process/);
});
