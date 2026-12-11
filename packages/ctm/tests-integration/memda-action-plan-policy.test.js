'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createShellActionPlan } = require('@memda/shared/shell-action-plan');
const {
  evaluateMemdaActionPlan,
  actionCommand,
  applyMemdaPlanRollout,
  matchingPermissionRule,
} = require('../lib/memda-action-plan-policy');
const { RunArtifactRegistry } = require('@memda/agent/coding/run-artifact-registry');
const { verifyArtifactCapability } = require('@memda/agent/coding/run-artifact-registry');
const { analyzeShellCommand } = require('@memda/agent/tools/shell-analyzer');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function action(index, executable, argv = []) {
  return { index, argv: [executable, ...argv], effectiveExecutable: executable, effectiveArgv: argv };
}

test('project-scoped permission rules require a component-aware project path match', () => {
  const rules = [{ id: 1, tool_name: 'run_shell', project_path: '/tmp/project', pattern: '*', action: 'allow' }];
  assert.equal(matchingPermissionRule(rules, action(0, 'ls'), '/tmp/project/subdir')?.decision, 'allow');
  assert.equal(matchingPermissionRule(rules, action(0, 'ls'), '/tmp/project-other'), null);
  assert.equal(matchingPermissionRule(rules, action(0, 'ls'), ''), null);
});

test('a rule covering the first clause cannot authorize an uncovered destructive clause', async () => {
  const plan = createShellActionPlan({
    cwd: '/tmp/project', projectRoot: '/tmp/project', rawCommand: 'cd /tmp && rm x && ls',
    actions: [action(0, 'cd', ['/tmp']), action(1, 'rm', ['x']), action(2, 'ls')],
  });
  const result = await evaluateMemdaActionPlan({
    plan,
    rules: [{ id: 33, tool_name: 'run_shell', project_path: '*', pattern: '^cd\\b', action: 'allow' }],
    projectPath: '/tmp/project',
    decideAction: async (current, explicit) => explicit || (
      current.effectiveExecutable === 'rm'
        ? { decision: 'ask', decidedBy: 'blocklist', reason: 'destructive' }
        : { decision: 'allow', decidedBy: 'auto' }
    ),
  });
  assert.equal(result.decision, 'ask');
  assert.deepEqual(result.coverage.map((entry) => entry.decision), ['allow', 'ask', 'allow']);
  assert.equal(result.coverage[1].action_index, 1);
});

test('the CTM verifier applies the immutable Memda shell floor before its generic auto-approver', async () => {
  const plan = createShellActionPlan({
    cwd: '/tmp/project', projectRoot: '/tmp/project', rawCommand: 'printf ok && rm x && ls',
    actions: [action(0, 'printf', ['ok']), action(1, 'rm', ['x']), action(2, 'ls')],
  });
  const result = await evaluateMemdaActionPlan({
    plan,
    projectPath: '/tmp/project',
    decideAction: async () => ({ decision: 'allow', decidedBy: 'generic-auto-approver' }),
  });
  assert.equal(result.decision, 'ask');
  assert.deepEqual(result.coverage.map((entry) => entry.decision), ['allow', 'ask', 'allow']);
  assert.equal(result.coverage[1].source, 'shell-destructive-floor');

  const forbidden = createShellActionPlan({
    cwd: '/tmp/project', projectRoot: '/tmp/project', rawCommand: 'sudo true',
    actions: [action(0, 'sudo', ['true'])],
  });
  const denied = await evaluateMemdaActionPlan({
    plan: forbidden,
    projectPath: '/tmp/project',
    decideAction: async () => ({ decision: 'allow', decidedBy: 'generic-auto-approver' }),
  });
  assert.equal(denied.decision, 'deny');
  assert.equal(denied.coverage[0].source, 'shell-forbidden-floor');
});

test('an action plan allow requires complete per-action coverage', async () => {
  const plan = createShellActionPlan({
    cwd: '/tmp/project', projectRoot: '/tmp/project',
    actions: [action(0, 'cd', ['/tmp']), action(1, 'ls', ['-a'])],
  });
  const result = await evaluateMemdaActionPlan({
    plan,
    decideAction: async (current) => ({ decision: 'allow', decidedBy: 'auto', reason: actionCommand(current) }),
  });
  assert.equal(result.decision, 'allow');
  assert.equal(result.plan_hash, plan.planHash);
  assert.deepEqual(result.coverage.map((entry) => entry.action_index), [0, 1]);
});

test('the exact document read plus exit-status diagnostics reaches CTM auto-approval instead of the dynamic gate', async () => {
  const command = `docsctl docs get --params '{"documentId":"doc-id"}' > /tmp/notes.json 2>/tmp/notes.err; echo "exit=$?"; ls -la /tmp/notes.json; head -c 300 /tmp/notes.err`;
  const analysis = await analyzeShellCommand(command, '/tmp/project', { projectRoot: '/tmp/project' });
  let autoApproverCalls = 0;
  const result = await evaluateMemdaActionPlan({
    plan: analysis.actionPlan,
    projectPath: '/tmp/project',
    decideAction: async () => {
      autoApproverCalls += 1;
      return { decision: 'allow', decidedBy: 'ctm-auto-approver', reason: 'read-only diagnostic' };
    },
  });
  assert.equal(analysis.actionPlan.hasDynamicExecution, false);
  assert.equal(result.decision, 'allow');
  assert.equal(autoApproverCalls, 4);
  assert.deepEqual(result.coverage.map((entry) => entry.decision), ['allow', 'allow', 'allow', 'allow']);
});

test('Memda v2 enforcement rollback tightens auto-allow to a one-shot ask', () => {
  const allowed = {
    schema_version: 2, decision: 'allow', class: 'explicit_allow', decision_id: 'apd-1',
    coverage: [{ action_index: 0, decision: 'allow' }],
  };
  assert.equal(applyMemdaPlanRollout(allowed, {}).decision, 'allow');
  assert.deepEqual(applyMemdaPlanRollout(allowed, { CTM_PERMISSION_PLAN_V2_ENFORCE_MEMDA: '0' }), {
    ...allowed,
    decision: 'ask',
    class: 'rollout_conservative_ask',
    reason: 'Memda permission plan v2 enforcement is disabled; manual approval required',
    approval_options: ['allow_once', 'deny'],
    degraded: true,
  });
});

test('explicit deny outranks an earlier matching allow for the same action', async () => {
  const plan = createShellActionPlan({
    cwd: '/tmp/project', projectRoot: '/tmp/project', actions: [action(0, 'git', ['push'])],
  });
  const result = await evaluateMemdaActionPlan({
    plan,
    projectPath: '/tmp/project',
    rules: [
      { id: 1, tool_name: 'run_shell', project_path: '*', pattern: '^git\\b', action: 'allow' },
      { id: 2, tool_name: 'run_shell', project_path: '*', pattern: '^git push$', action: 'deny' },
    ],
    decideAction: async (_current, explicit) => explicit || { decision: 'ask' },
  });
  assert.equal(result.decision, 'deny');
  assert.equal(result.coverage[0].rule_id, 2);
});

test('a signed scratch capability covers only its exact delete action', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-artifact-policy-'));
  const target = path.join(root, 'scratch.json');
  fs.writeFileSync(target, '{}');
  try {
    const registry = new RunArtifactRegistry();
    const capability = registry.registerCreatedFile({
      path: target, existedBefore: false, sessionId: 's-cap', turnId: 't-cap', projectRoot: root,
    });
    const plan = createShellActionPlan({
      cwd: root,
      projectRoot: root,
      actions: [{
        ...action(0, 'rm', ['-f', target]),
        kind: 'delete_files',
        fileTargets: [{ path: target, access: 'delete' }],
      }],
    });
    const result = await evaluateMemdaActionPlan({
      plan,
      projectPath: root,
      sessionId: 's-cap',
      turnId: 't-cap',
      artifactCapabilities: [capability],
      artifactCapabilityVerifier: (candidate) => verifyArtifactCapability(candidate, registry.authority),
      decideAction: async () => ({ decision: 'ask', decidedBy: 'blocklist' }),
    });
    assert.equal(result.decision, 'allow');
    assert.deepEqual(result.capability_ids, [capability.capabilityId]);

    const wrongTurn = await evaluateMemdaActionPlan({
      plan, projectPath: root, sessionId: 's-cap', turnId: 'other-turn',
      artifactCapabilities: [capability],
      artifactCapabilityVerifier: (candidate) => verifyArtifactCapability(candidate, registry.authority),
      decideAction: async () => ({ decision: 'ask', decidedBy: 'blocklist' }),
    });
    assert.equal(wrongTurn.decision, 'ask');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an explicit deny remains terminal even when a scratch capability covers the delete target', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-artifact-deny-'));
  const target = path.join(root, 'scratch.json');
  fs.writeFileSync(target, '{}');
  try {
    const registry = new RunArtifactRegistry();
    const capability = registry.registerCreatedFile({
      path: target, existedBefore: false, sessionId: 's-deny', turnId: 't-deny', projectRoot: root,
    });
    const plan = createShellActionPlan({
      cwd: root,
      projectRoot: root,
      actions: [{
        ...action(0, 'rm', ['-f', target]),
        kind: 'delete_files',
        fileTargets: [{ path: target, access: 'delete' }],
      }],
    });
    const result = await evaluateMemdaActionPlan({
      plan,
      projectPath: root,
      sessionId: 's-deny',
      turnId: 't-deny',
      artifactCapabilities: [capability],
      artifactCapabilityVerifier: (candidate) => verifyArtifactCapability(candidate, registry.authority),
      rules: [{ id: 9, tool_name: 'run_shell', project_path: root, pattern: '^rm\\b', action: 'deny' }],
      decideAction: async (_current, explicit) => explicit || { decision: 'ask' },
    });
    assert.equal(result.decision, 'deny');
    assert.equal(result.coverage[0].rule_id, 9);
    assert.deepEqual(result.capability_ids, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
