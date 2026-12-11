'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { analyzeShellCommand } = require('../tools/shell-analyzer');
const { validateShellActionPlan } = require('@memda/shared/shell-action-plan');

async function plan(command) {
  const analysis = await analyzeShellCommand(command, '/tmp/project');
  assert.equal(validateShellActionPlan(analysis.actionPlan), true);
  return analysis.actionPlan;
}

test('ShellActionPlan resolves assignment and env launchers to the effective executable', async () => {
  const assignment = await plan('MODE=test env -i HOME=/tmp rm -f scratch.txt');
  assert.equal(assignment.actions.length, 1);
  assert.equal(assignment.actions[0].effectiveExecutable, 'rm');
  assert.deepEqual(assignment.actions[0].launchChain, ['env']);
  assert.deepEqual(assignment.actions[0].argv, ['rm', '-f', 'scratch.txt']);
});

test('ShellActionPlan resolves utility wrappers without treating the launcher as authority', async () => {
  const wrapped = await plan('command timeout --signal=TERM 5s nice -n 5 nohup npm test');
  assert.equal(wrapped.actions[0].effectiveExecutable, 'npm');
  assert.deepEqual(wrapped.actions[0].launchChain, ['command', 'timeout', 'nice', 'nohup']);
});

test('ShellActionPlan materializes nested sh -c actions', async () => {
  const nested = await plan("sh -c 'cd /tmp && rm -f fixture && ls'");
  assert.deepEqual(nested.actions.map((action) => action.effectiveExecutable), ['cd', 'rm', 'ls']);
  assert.ok(nested.actions.every((action) => action.launchChain[0] === 'sh'));
});

test('ShellActionPlan carries a static cd across && but not an uncertain separator', async () => {
  const chained = await plan('cd build && rm -f scratch.txt');
  assert.equal(chained.actions[1].connectorBefore, 'and');
  assert.deepEqual(chained.actions[1].fileTargets, [{ path: '/tmp/project/build/scratch.txt', access: 'delete' }]);

  const uncertain = await plan('cd build || rm -f scratch.txt');
  assert.equal(uncertain.actions[1].connectorBefore, 'or');
  assert.deepEqual(uncertain.actions[1].fileTargets, [{ path: '/tmp/project/scratch.txt', access: 'delete' }]);
});

test('ShellActionPlan materializes xargs and find -exec actions', async () => {
  const xargs = await plan("printf '%s\\n' a | xargs -n 1 rm -f");
  assert.deepEqual(xargs.actions.map((action) => action.effectiveExecutable), ['printf', 'rm']);
  assert.deepEqual(xargs.actions[1].launchChain, ['xargs']);
  assert.equal(xargs.actions[1].dynamic, true);
  assert.equal(xargs.actions[1].opaqueReason, 'xargs_dynamic_input');

  const find = await plan("find . -name '*.tmp' -exec rm -f {} +");
  assert.deepEqual(find.actions.map((action) => action.effectiveExecutable), ['find', 'rm']);
  assert.deepEqual(find.actions[1].launchChain, ['find']);
  assert.equal(find.actions[1].dynamic, true);
  assert.equal(find.actions[1].opaqueReason, 'find_dynamic_targets');
  assert.deepEqual(find.actions[1].fileTargets, []);
});

test('ShellActionPlan treats find -delete as a dynamic delete action', async () => {
  const analysis = await analyzeShellCommand("find . -name '*.tmp' -delete", '/tmp/project');
  const findDelete = analysis.actionPlan;
  assert.equal(findDelete.actions.length, 1);
  assert.equal(findDelete.actions[0].kind, 'delete_files');
  assert.equal(findDelete.actions[0].dynamic, true);
  assert.equal(findDelete.actions[0].opaqueReason, 'find_dynamic_delete');
  assert.deepEqual(findDelete.actions[0].fileTargets, []);
  assert.equal(analysis.allowed, false);
  assert.match(analysis.askReason, /dynamic|approval/i);
});

test('ShellActionPlan hashes semantic actions deterministically and detects tampering', async () => {
  const first = await plan('cd /tmp && ls');
  const second = await plan('cd /tmp && ls');
  assert.equal(first.planHash, second.planHash);
  assert.equal(validateShellActionPlan({
    ...first,
    actions: first.actions.map((action, index) => index === 1 ? { ...action, effectiveExecutable: 'rm' } : action),
  }), false);
});

test('ShellActionPlan keeps execution cwd separate from the project authorization root', async () => {
  const analysis = await analyzeShellCommand('rm -f scratch.txt', '/tmp/project/subdir', {
    projectRoot: '/tmp/project',
  });
  assert.equal(analysis.actionPlan.cwd, '/tmp/project/subdir');
  assert.equal(analysis.actionPlan.projectRoot, '/tmp/project');
  assert.deepEqual(analysis.actionPlan.actions[0].fileTargets, [
    { path: '/tmp/project/subdir/scratch.txt', access: 'delete' },
  ]);
});

test('ShellActionPlan marks eval and inline interpreter source opaque', async () => {
  for (const command of ["eval 'echo hi'", "python3 -c 'print(1)'", "node -e 'console.log(1)'"]) {
    const analysis = await analyzeShellCommand(command, '/tmp/project');
    assert.equal(analysis.actionPlan.actions[0].dynamic, true, command);
    assert.match(analysis.actionPlan.actions[0].opaqueReason, /generated|inline/, command);
    assert.equal(analysis.allowed, false, command);
  }
});

test('ShellActionPlan records only static declared redirection outputs', async () => {
  const redirected = await plan("printf ok > output.txt && echo more >> 'other output.txt'");
  assert.deepEqual(redirected.actions[0].fileTargets, [
    { path: '/tmp/project/output.txt', access: 'write' },
  ]);
  assert.deepEqual(redirected.actions[1].fileTargets, [
    { path: '/tmp/project/other output.txt', access: 'write' },
  ]);

  const dynamic = await plan('printf ok > "$TARGET"');
  assert.deepEqual(dynamic.actions[0].fileTargets, []);
});

test('ShellActionPlan treats echoing the previous exit status as diagnostic data, not dynamic execution', async () => {
  const command = `gws docs documents get --params '{"documentId":"doc-id"}' > /tmp/1on1.json 2>/tmp/1on1.err; echo "exit=$?"; ls -la /tmp/1on1.json; head -c 300 /tmp/1on1.err`;
  const actionPlan = await plan(command);
  assert.deepEqual(
    actionPlan.actions.map((action) => action.effectiveExecutable),
    ['gws', 'echo', 'ls', 'head'],
  );
  const statusEcho = actionPlan.actions[1];
  assert.deepEqual(statusEcho.effectiveArgv, ['exit=$?']);
  assert.equal(statusEcho.dynamic, false);
  assert.equal(statusEcho.opaqueReason, '');
  assert.equal(actionPlan.hasDynamicExecution, false);
});

test('ShellActionPlan keeps non-status shell expansions dynamic even when passed to echo', async () => {
  const actionPlan = await plan('echo "$TARGET"');
  assert.equal(actionPlan.actions[0].dynamic, true);
  assert.equal(actionPlan.hasDynamicExecution, true);
});
