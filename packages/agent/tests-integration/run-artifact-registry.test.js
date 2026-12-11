'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  RunArtifactRegistry,
  defaultRunArtifactRegistry,
  verifyArtifactCapability,
} = require('../coding/run-artifact-registry');
const { buildToolPermissionRequests } = require('../coding/permission-service');
const { checkPermission, configure } = require('../tools/permission-checker');
const { issueExecutionGrant } = require('../coding/execution-grant');
const { runShell } = require('../tools/local-tools');

test('scratch artifact cleanup capabilities are exact, scoped, and one-use', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-cap-'));
  const target = path.join(root, 'scratch.json');
  fs.writeFileSync(target, '{}');
  const registry = new RunArtifactRegistry();
  try {
    const cap = registry.registerCreatedFile({
      path: target, existedBefore: false, sessionId: 's1', turnId: 't1', projectRoot: root,
    });
    assert.ok(cap);
    assert.equal(verifyArtifactCapability(cap).valid, true);
    const context = { sessionId: 's1', turnId: 't1', projectRoot: root };
    assert.equal(registry.matchCleanupTargets([target], context).ok, true);
    assert.equal(registry.consumeCleanupTargets([target], context).ok, true);
    assert.equal(registry.consumeCleanupTargets([target], context).reason, 'capability_consumed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scratch artifact capabilities reject pre-existing files, replacements, symlinks, and scope drift', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-cap-reject-'));
  const target = path.join(root, 'scratch.txt');
  fs.writeFileSync(target, 'first');
  const registry = new RunArtifactRegistry();
  try {
    assert.equal(registry.registerCreatedFile({
      path: target, existedBefore: true, sessionId: 's1', turnId: 't1', projectRoot: root,
    }), null);
    const cap = registry.registerCreatedFile({
      path: target, existedBefore: false, sessionId: 's1', turnId: 't1', projectRoot: root,
    });
    assert.ok(cap);
    assert.equal(registry.matchCleanupTargets([target], { sessionId: 'other', turnId: 't1', projectRoot: root }).reason, 'scope_mismatch');
    fs.unlinkSync(target);
    fs.writeFileSync(target, 'replacement with a different identity');
    assert.equal(registry.matchCleanupTargets([target], { sessionId: 's1', turnId: 't1', projectRoot: root }).reason, 'identity_mismatch');

    const link = path.join(root, 'link.txt');
    fs.symlinkSync(target, link);
    assert.equal(registry.registerCreatedFile({
      path: link, existedBefore: false, sessionId: 's1', turnId: 't1', projectRoot: root,
    }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scratch artifact capabilities reject files reached through a symlinked parent outside the project', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-cap-parent-'));
  const root = path.join(fixture, 'root');
  const outside = path.join(fixture, 'outside');
  const link = path.join(root, 'outside-link');
  const target = path.join(outside, 'scratch.txt');
  try {
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    fs.writeFileSync(target, 'outside');
    fs.symlinkSync(outside, link, 'dir');
    const registry = new RunArtifactRegistry();
    assert.equal(registry.registerCreatedFile({
      path: path.join(link, 'scratch.txt'),
      existedBefore: false,
      sessionId: 's1',
      turnId: 't1',
      projectRoot: root,
    }), null);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('scratch artifact capabilities retain project-contained parent links and direct temporary files', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-cap-boundaries-'));
  const root = path.join(fixture, 'project');
  const realParent = path.join(root, 'real');
  const linkedParent = path.join(root, 'link');
  const directTemporary = path.join(fixture, 'temporary.txt');
  try {
    fs.mkdirSync(realParent, { recursive: true });
    fs.symlinkSync(realParent, linkedParent, 'dir');
    fs.writeFileSync(path.join(realParent, 'inside.txt'), 'inside');
    fs.writeFileSync(directTemporary, 'temporary');
    const registry = new RunArtifactRegistry();
    const context = { sessionId: 's1', turnId: 't1', projectRoot: root };
    for (const target of [path.join(linkedParent, 'inside.txt'), directTemporary]) {
      const capability = registry.registerCreatedFile({ path: target, existedBefore: false, ...context });
      assert.ok(capability, 'an unchanged path within its selected boundary remains eligible');
      assert.equal(verifyArtifactCapability(capability).valid, true);
      assert.equal(registry.matchCleanupTargets([target], context).ok, true);
      assert.equal(registry.consumeCleanupTargets([target], context).ok, true);
      assert.equal(registry.consumeCleanupTargets([target], context).reason, 'capability_consumed');
    }
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('scratch artifact capabilities expire and the registry remains globally bounded', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-cap-bounded-'));
  let now = 1000;
  const registry = new RunArtifactRegistry({ maxArtifactsPerTurn: 8, maxRecords: 2, capabilityTtlMs: 50, now: () => now }); /* fake-clock: the TTL is the subject and is compared only against the injected now(); the test ages it explicitly (now += 51) */
  try {
    for (let index = 0; index < 3; index += 1) {
      const target = path.join(root, `scratch-${index}.txt`);
      fs.writeFileSync(target, String(index));
      assert.ok(registry.registerCreatedFile({
        path: target, existedBefore: false, sessionId: 's1', turnId: `t${index}`, projectRoot: root,
      }));
    }
    assert.equal(registry.recordsById.size, 2);
    now += 51;
    assert.equal(registry.matchCleanupTargets([path.join(root, 'scratch-2.txt')], {
      sessionId: 's1', turnId: 't2', projectRoot: root,
    }).reason, 'capability_expired');
    assert.equal(registry.recordsById.size, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('registering the same created path replaces its prior capability record', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-cap-replace-'));
  const target = path.join(root, 'result.txt');
  try {
    fs.writeFileSync(target, 'first');
    const registry = new RunArtifactRegistry();
    const first = registry.registerCreatedFile({
      path: target, existedBefore: false, sessionId: 's1', turnId: 't1', projectRoot: root,
    });
    fs.writeFileSync(target, 'second');
    const second = registry.registerCreatedFile({
      path: target, existedBefore: false, sessionId: 's1', turnId: 't1', projectRoot: root,
    });
    assert.notEqual(first.capabilityId, second.capabilityId);
    assert.equal(registry.recordsById.has(first.capabilityId), false);
    assert.equal(registry.recordsById.has(second.capabilityId), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a registered scratch file receives typed cleanup coverage and is consumed by the real runner', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-cap-runner-'));
  const target = path.join(root, 'scratch.json');
  const sessionId = `s-${Date.now()}`;
  const turnId = `t-${Date.now()}`;
  const command = `rm -f ${target}`;
  const input = { command, cwd: root };
  fs.writeFileSync(target, '{}');
  configure({ ctmUrl: '', ctmToken: '' });
  try {
    assert.ok(defaultRunArtifactRegistry.registerCreatedFile({
      path: target, existedBefore: false, sessionId, turnId, projectRoot: root,
    }));
    const request = (await buildToolPermissionRequests('run_shell', input, {
      cwd: root, projectRoot: root, sessionId, metadata: { turnId },
    }))[0];
    const permission = await checkPermission(request.check);
    assert.equal(permission.decision, 'allow');
    assert.equal(permission.class, 'typed_cleanup_allow');
    const grant = issueExecutionGrant({ tool: 'run_shell', input, cwd: root, projectRoot: root }, permission);
    assert.equal(grant.capabilityIds.length, 1);
    await runShell({
      ...input,
      executionGrant: grant,
      executionScopeInput: input,
      projectRoot: root,
    });
    assert.equal(fs.existsSync(target), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scratch cleanup rollout switch disables capability auto-allow without weakening the ask', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-cap-rollback-'));
  const target = path.join(root, 'scratch.json');
  const previous = process.env.MEMDA_SCRATCH_CLEANUP_CAPABILITY;
  fs.writeFileSync(target, '{}');
  try {
    defaultRunArtifactRegistry.registerCreatedFile({
      path: target, existedBefore: false, sessionId: 'rollback-session', turnId: 'rollback-turn', projectRoot: root,
    });
    process.env.MEMDA_SCRATCH_CLEANUP_CAPABILITY = '0';
    const request = (await buildToolPermissionRequests('run_shell', { command: `rm -f ${target}` }, {
      cwd: root, projectRoot: root, sessionId: 'rollback-session', metadata: { turnId: 'rollback-turn' },
    }))[0];
    assert.equal(request.check.artifactCleanup, null);
    const decision = await checkPermission(request.check);
    assert.equal(decision.decision, 'ask');
  } finally {
    if (previous === undefined) delete process.env.MEMDA_SCRATCH_CLEANUP_CAPABILITY;
    else process.env.MEMDA_SCRATCH_CLEANUP_CAPABILITY = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
