'use strict';

// The portable repository primitive and its identity rules.
//
// REGISTERED ONCE, from tests/workspace-bindings.test.js:
// `registerAgentMemoryRepositoryScopeContracts(test)` hangs every case off the caller's own `test`
// import. The fixtures are SYNTHETIC paths (`/srv/...`, `host-a`/`host-b`) — no real home, machine
// or repository path appears here — and the observations are built to the exact shape the real
// validators require: canonical absolute root/gitDir/commonDir, `key === commonDir\0gitDir`, a v2
// incarnation whose inode pair the observation-local v1 fence agrees with, and the verified
// worktree back-reference flag. The bindings status comes from the REAL production parser
// (buildWorkspaceBindingsStatus), so the DTO field the primitive trusts is the one production
// builds, and the expected id is recomputed here from the documented recipe rather than compared to
// the implementation's own output.

const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const { normalizeGitRemote } = require('@memda/shared/git-remote-key');
const { buildWorkspaceBindingsStatus } = require('../../lib/hosted-primary-runtime');
const {
  MAX_EXPLICIT_BINDINGS,
  REPOSITORY_SCOPE_POLICY_VERSION,
  REPOSITORY_SCOPE_REASONS,
  hasExplicitMemoryRepositoryBindings,
  resolveMemoryRepositoryIdentity,
} = require('../../lib/agent-memory-repository-scope');

const ID_PREFIX = 'memory-repository:v1:';
const ID_DOMAIN = 'agent-memory-repository/v1\n';
// The key the shared normalizer produces from these two spellings of one URL each.
const TOOLS_REMOTE = 'github.com/Example/Tools';
const OTHER_REMOTE = 'github.com/Example/Other';
const TOOLS_REMOTE_URL = 'git@github.com:Example/Tools.git';
const OTHER_REMOTE_URL = 'https://github.com/Example/Other';
const HOST_A = 'host-a';
const HOST_B = 'host-b';
const ROOT_A = '/srv/portable/tools';
const ROOT_B = '/mnt/host-b/tools';

// The documented recipe, computed here so the test never simply echoes the implementation.
function expectedId(logicalId, remoteKey) {
  const digest = crypto.createHash('sha256')
    .update(`${ID_DOMAIN}${JSON.stringify([REPOSITORY_SCOPE_POLICY_VERSION, logicalId, remoteKey])}`, 'utf8')
    .digest('hex');
  return `${ID_PREFIX}${digest}`;
}

function observation({
  root, gitDir = `${root}/.git`, commonDir = `${root}/.git`,
  gitDirInode = '101', rootInode = '202', remote, remoteKey, freshness = 'fresh',
  linkedWorktreeVerified = true,
} = {}) {
  const workspace = {
    root,
    gitDir,
    commonDir,
    key: `${commonDir}\u0000${gitDir}`,
    incarnation: `v2:${gitDirInode}:${rootInode}`,
    filesystemFence: `16777233:${gitDirInode}:16777233:${rootInode}`,
    linkedWorktreeVerified,
  };
  // `remote` is the URL Git holds and goes through the SAME normalizer the observer uses; `remoteKey`
  // writes a value verbatim, for the cases that must show a non-canonical value is refused.
  if (remote !== undefined) workspace.memoryRemoteKey = normalizeGitRemote(remote) || null;
  else if (remoteKey !== undefined) workspace.memoryRemoteKey = remoteKey;
  return {
    freshness,
    workspace,
    checkout: { kind: 'branch', ref: 'refs/heads/main', branch: 'main', oid: 'a'.repeat(40) },
  };
}

function descriptorOf(snapshot, overrides = {}) {
  return {
    id: 'session-1',
    branch: 'main',
    repo: snapshot.workspace.commonDir,
    path: snapshot.workspace.root,
    ...overrides,
  };
}

// The REAL parser over a REAL env string, exactly as the instance route builds it.
function envStatus(envText, instanceId) {
  return buildWorkspaceBindingsStatus({
    manifest: instanceId ? { instanceId } : {},
    env: envText ? { CTM_WORKSPACE_BINDINGS: envText } : {},
  });
}

function resolve(request) {
  return resolveMemoryRepositoryIdentity(request);
}

function registerAgentMemoryRepositoryScopeContracts(test) {
  test('portable repository identity: an explicit registration on two hosts resolves to one id', () => {
    // Host A: the registered checkout itself.
    const snapshotA = observation({ root: ROOT_A, remote: TOOLS_REMOTE_URL });
    const resultA = resolve({
      snapshot: snapshotA,
      descriptor: descriptorOf(snapshotA),
      bindingsStatus: envStatus(`tools=${ROOT_A}`, HOST_A),
      instanceId: HOST_A,
    });
    assert.deepEqual(resultA, { memory_repository_id: expectedId('tools', TOOLS_REMOTE), reason: null });

    // Host B: a DIFFERENT path, a different host identity, the same explicit registration and the
    // same actual remote — the portable id is the same, because neither path nor host is hashed.
    const snapshotB = observation({ root: ROOT_B, remote: TOOLS_REMOTE_URL });
    const resultB = resolve({
      snapshot: snapshotB,
      descriptor: descriptorOf(snapshotB),
      bindingsStatus: envStatus(`tools=${ROOT_B}`, HOST_B),
      instanceId: HOST_B,
    });
    assert.equal(resultB.reason, null);
    assert.equal(resultB.memory_repository_id, resultA.memory_repository_id);

    // The remote read from disk normalizes to the published key before it is hashed: the URL
    // spelling is never the identity.
    assert.equal(snapshotB.workspace.memoryRemoteKey, TOOLS_REMOTE);

    // A linked worktree OUTSIDE the registered folder is the same repository: its common dir is the
    // registered root's `.git`, which is the second (and only other) proof spelling.
    const linked = observation({
      root: '/srv/linked/wt-1',
      gitDir: `${ROOT_A}/.git/worktrees/wt-1`,
      commonDir: `${ROOT_A}/.git`,
      remote: TOOLS_REMOTE_URL,
    });
    const linkedResult = resolve({
      snapshot: linked,
      descriptor: descriptorOf(linked),
      bindingsStatus: envStatus(`tools=${ROOT_A}`, HOST_A),
      instanceId: HOST_A,
    });
    assert.equal(linkedResult.memory_repository_id, resultA.memory_repository_id);
  });

  test('portable repository identity: a different label or a different actual remote is a different id', () => {
    const snapshot = observation({ root: ROOT_A, remote: TOOLS_REMOTE_URL });
    const base = resolve({
      snapshot,
      descriptor: descriptorOf(snapshot),
      bindingsStatus: envStatus(`tools=${ROOT_A}`, HOST_A),
      instanceId: HOST_A,
    });
    const otherLabel = resolve({
      snapshot,
      descriptor: descriptorOf(snapshot),
      bindingsStatus: envStatus(`tools-api=${ROOT_A}`, HOST_A),
      instanceId: HOST_A,
    });
    assert.equal(otherLabel.memory_repository_id, expectedId('tools-api', TOOLS_REMOTE));
    assert.notEqual(otherLabel.memory_repository_id, base.memory_repository_id);

    // Same registration label, same local path, but the checkout's ACTUAL remote is another repo:
    // same basename and same label are not the same repository.
    const otherRemote = observation({ root: ROOT_A, remote: OTHER_REMOTE_URL });
    const remoteResult = resolve({
      snapshot: otherRemote,
      descriptor: descriptorOf(otherRemote),
      bindingsStatus: envStatus(`tools=${ROOT_A}`, HOST_A),
      instanceId: HOST_A,
    });
    assert.equal(remoteResult.memory_repository_id, expectedId('tools', OTHER_REMOTE));
    assert.notEqual(remoteResult.memory_repository_id, base.memory_repository_id);
  });

  test('portable repository identity: generated labels, remote-only and stored rows prove nothing', () => {
    const snapshot = observation({ root: ROOT_A, remote: TOOLS_REMOTE_URL });
    const request = {
      snapshot,
      descriptor: descriptorOf(snapshot),
      instanceId: HOST_A,
    };

    // A bare path token: the parser generates the label from the basename.
    assert.deepEqual(resolve({ ...request, bindingsStatus: envStatus(ROOT_A, HOST_A) }), {
      memory_repository_id: null,
      reason: 'repository_binding_unproved',
    });
    // An object entry with no logical identity at all: `workspace-1` is generated here.
    const generated = buildWorkspaceBindingsStatus({
      manifest: { instanceId: HOST_A },
      env: { CTM_WORKSPACE_BINDINGS: JSON.stringify([{ hostPath: ROOT_A }]) },
    });
    assert.equal(generated.bindings[0].id, 'workspace-1');
    assert.equal(generated.bindings[0].explicitLogicalId, false);
    assert.equal(resolve({ ...request, bindingsStatus: generated }).reason, 'repository_binding_unproved');
    // A label the parser had to sanitize is not what the operator wrote, so it is not proof either.
    const sanitized = buildWorkspaceBindingsStatus({
      manifest: { instanceId: HOST_A },
      env: { CTM_WORKSPACE_BINDINGS: JSON.stringify([{ logicalId: 'Tools Repo', hostPath: ROOT_A }]) },
    });
    assert.equal(sanitized.bindings[0].id, 'tools-repo');
    assert.equal(sanitized.bindings[0].explicitLogicalId, false);
    assert.equal(resolve({ ...request, bindingsStatus: sanitized }).reason, 'repository_binding_unproved');

    // No CURRENT environment registration at all — the actual remote alone is never an identity.
    assert.deepEqual(resolve({ ...request, bindingsStatus: envStatus('', HOST_A) }), {
      memory_repository_id: null,
      reason: 'repository_binding_unavailable',
    });
    // A stored binding ROW (source 'db'), even with an explicit id, is not a registration today.
    const stored = buildWorkspaceBindingsStatus({
      manifest: { instanceId: HOST_A },
      env: {},
      bindings: [{ logicalId: 'tools', hostPath: ROOT_A }],
    });
    assert.equal(stored.source, 'db');
    assert.equal(stored.bindings[0].explicitLogicalId, true);
    assert.deepEqual(resolve({ ...request, bindingsStatus: stored }), {
      memory_repository_id: null,
      reason: 'repository_binding_unavailable',
    });
  });

  test('portable repository identity: only this host and this exact checkout are proof', () => {
    const snapshot = observation({ root: ROOT_A, remote: TOOLS_REMOTE_URL });
    const bindingsStatus = envStatus(`tools=${ROOT_A}`, HOST_A);
    const descriptor = descriptorOf(snapshot);

    // The caller claims another host than the registration set was built for.
    assert.equal(resolve({ snapshot, descriptor, bindingsStatus, instanceId: HOST_B }).reason,
      'repository_binding_unavailable');
    // No host identity to prove the local registration with.
    assert.equal(resolve({ snapshot, descriptor, bindingsStatus, instanceId: '' }).reason,
      'repository_scope_unavailable');
    // A registration that NAMES another host never proves this one.
    assert.equal(resolve({
      snapshot,
      descriptor,
      bindingsStatus: {
        source: 'env',
        instanceId: HOST_A,
        bindings: [{ id: 'tools', hostPath: ROOT_A, repoRemote: '', currentOwnerInstanceId: HOST_B, explicitLogicalId: true }],
      },
      instanceId: HOST_A,
    }).reason, 'repository_binding_unproved');
    // A registration for a DIFFERENT folder does not name this checkout — and a repository nested
    // under a registered folder is a different repository, not a match by containment.
    const nested = observation({ root: `${ROOT_A}/vendor/lib`, remote: TOOLS_REMOTE_URL });
    assert.equal(resolve({
      snapshot: nested,
      descriptor: descriptorOf(nested),
      bindingsStatus,
      instanceId: HOST_A,
    }).reason, 'repository_binding_unproved');
    const sameBasenameElsewhere = observation({ root: '/srv/other/tools', remote: TOOLS_REMOTE_URL });
    assert.equal(resolve({
      snapshot: sameBasenameElsewhere,
      descriptor: descriptorOf(sameBasenameElsewhere),
      bindingsStatus,
      instanceId: HOST_A,
    }).reason, 'repository_binding_unproved');
    // Two registrations that both prove this checkout: there is no "best" one.
    assert.equal(resolve({
      snapshot,
      descriptor,
      bindingsStatus: envStatus(`tools=${ROOT_A},tools-alias=${ROOT_A}`, HOST_A),
      instanceId: HOST_A,
    }).reason, 'repository_binding_ambiguous');
  });

  test('portable repository identity: over the binding cap the answer is unknown, never the first 128', () => {
    const overflowEnv = [
      ...Array.from({ length: MAX_EXPLICIT_BINDINGS }, (_, index) => `r${index}=/srv/other/${index}`),
      `tools=${ROOT_A}`,
    ].join(',');
    const bindingsStatus = envStatus(overflowEnv, HOST_A);
    assert.equal(bindingsStatus.bindings.length, MAX_EXPLICIT_BINDINGS + 1);
    const snapshot = observation({ root: ROOT_A, remote: TOOLS_REMOTE_URL });
    assert.deepEqual(resolve({
      snapshot,
      descriptor: descriptorOf(snapshot),
      bindingsStatus,
      instanceId: HOST_A,
    }), { memory_repository_id: null, reason: 'repository_binding_overflow' });
    // Exactly at the cap still resolves: the bound is a bound, not a smaller implicit limit.
    const atCap = envStatus([
      ...Array.from({ length: MAX_EXPLICIT_BINDINGS - 1 }, (_, index) => `r${index}=/srv/other/${index}`),
      `tools=${ROOT_A}`,
    ].join(','), HOST_A);
    assert.equal(resolve({
      snapshot,
      descriptor: descriptorOf(snapshot),
      bindingsStatus: atCap,
      instanceId: HOST_A,
    }).memory_repository_id, expectedId('tools', TOOLS_REMOTE));
  });

  test('portable repository identity: an unproved, stale or malformed observation is refused', () => {
    const bindingsStatus = envStatus(`tools=${ROOT_A}`, HOST_A);
    const prove = (snapshot, descriptor) => resolve({ snapshot, descriptor, bindingsStatus, instanceId: HOST_A });
    const fresh = observation({ root: ROOT_A, remote: TOOLS_REMOTE_URL });

    // Stale observation, and no observation at all.
    const stale = observation({ root: ROOT_A, remote: TOOLS_REMOTE_URL, freshness: 'stale' });
    assert.equal(prove(stale, descriptorOf(stale)).reason, 'repository_checkout_unproved');
    assert.equal(resolve({ snapshot: null, descriptor: null, bindingsStatus, instanceId: HOST_A }).reason,
      'repository_scope_unavailable');
    // The descriptor's repository is allowed by production to fall back to the checkout root; a
    // repository identity may not — the Git common dir is the only accepted value.
    assert.equal(prove(fresh, descriptorOf(fresh, { repo: ROOT_A })).reason, 'repository_checkout_unproved');
    assert.equal(prove(fresh, descriptorOf(fresh, { path: `${ROOT_A}/sub` })).reason, 'repository_checkout_unproved');
    // The administrative directory is not registered to this checkout.
    const unverified = observation({ root: ROOT_A, remote: TOOLS_REMOTE_URL, linkedWorktreeVerified: false });
    assert.equal(prove(unverified, descriptorOf(unverified)).reason, 'repository_checkout_unproved');
    // Malformed identity: the canonical key recipe, the incarnation and the fence must agree.
    const brokenKey = observation({ root: ROOT_A, remote: TOOLS_REMOTE_URL });
    brokenKey.workspace.key = `${ROOT_A}/.git`;
    assert.equal(prove(brokenKey, descriptorOf(brokenKey)).reason, 'repository_checkout_unproved');
    const v1Incarnation = observation({ root: ROOT_A, remote: TOOLS_REMOTE_URL });
    v1Incarnation.workspace.incarnation = '16777233:101:16777233:202';
    assert.equal(prove(v1Incarnation, descriptorOf(v1Incarnation)).reason, 'repository_checkout_unproved');
    const mismatchedFence = observation({ root: ROOT_A, remote: TOOLS_REMOTE_URL });
    mismatchedFence.workspace.filesystemFence = '16777233:999:16777233:202';
    assert.equal(prove(mismatchedFence, descriptorOf(mismatchedFence)).reason, 'repository_checkout_unproved');
  });

  test('portable repository identity: the actual remote is required and the configured remote must agree', () => {
    const prove = (snapshot, envText = `tools=${ROOT_A}`) => resolve({
      snapshot,
      descriptor: descriptorOf(snapshot),
      bindingsStatus: envStatus(envText, HOST_A),
      instanceId: HOST_A,
    });

    // No actual remote was observed at all (the pre-change observation), and a value that is not
    // already the canonical key is not a key this primitive will hash.
    assert.equal(prove(observation({ root: ROOT_A })).reason, 'repository_remote_unavailable');
    for (const remoteKey of ['', 'https://github.com/Example/Tools.git', 'github.com/Example/Tools.git',
      'GitHub.com/Example/Tools', 'not a remote', '/srv/portable/tools']) {
      assert.equal(prove(observation({ root: ROOT_A, remoteKey })).reason, 'repository_remote_unavailable',
        `remote ${JSON.stringify(remoteKey)} must not be hashed as a portable identity`);
    }
    // A configured remote that normalizes to the actual one is the same repository; one that does
    // not is refused rather than silently preferred.
    const agreeing = buildWorkspaceBindingsStatus({
      manifest: { instanceId: HOST_A },
      env: { CTM_WORKSPACE_BINDINGS: JSON.stringify([{ logicalId: 'tools', hostPath: ROOT_A, repoRemote: 'git@github.com:Example/Tools.git' }]) },
    });
    const agreeingSnapshot = observation({ root: ROOT_A, remote: TOOLS_REMOTE_URL });
    assert.equal(resolve({
      snapshot: agreeingSnapshot,
      descriptor: descriptorOf(agreeingSnapshot),
      bindingsStatus: agreeing,
      instanceId: HOST_A,
    }).memory_repository_id, expectedId('tools', TOOLS_REMOTE));
    const contradicting = buildWorkspaceBindingsStatus({
      manifest: { instanceId: HOST_A },
      env: { CTM_WORKSPACE_BINDINGS: JSON.stringify([{ logicalId: 'tools', hostPath: ROOT_A, repoRemote: OTHER_REMOTE }]) },
    });
    assert.equal(resolve({
      snapshot: agreeingSnapshot,
      descriptor: descriptorOf(agreeingSnapshot),
      bindingsStatus: contradicting,
      instanceId: HOST_A,
    }).reason, 'repository_remote_unavailable');
  });

  test('portable repository identity: reasons are a closed, path-free vocabulary', () => {
    assert.deepEqual(REPOSITORY_SCOPE_REASONS, [
      'repository_scope_unavailable',
      'repository_checkout_unproved',
      'repository_binding_unavailable',
      'repository_binding_overflow',
      'repository_binding_unproved',
      'repository_binding_ambiguous',
      'repository_remote_unavailable',
    ]);
    const snapshot = observation({ root: ROOT_A, remote: TOOLS_REMOTE_URL });
    const cases = [
      resolve(),
      resolve({ snapshot, descriptor: descriptorOf(snapshot), bindingsStatus: envStatus('', HOST_A), instanceId: HOST_A }),
      resolve({ snapshot: observation({ root: ROOT_A, freshness: 'stale' }), descriptor: null, bindingsStatus: null, instanceId: HOST_A }),
      resolve({ snapshot: observation({ root: ROOT_A }), descriptor: descriptorOf(snapshot), bindingsStatus: envStatus(`tools=${ROOT_A}`, HOST_A), instanceId: HOST_A }),
    ];
    for (const result of cases) {
      assert.equal(result.memory_repository_id, null);
      assert.ok(REPOSITORY_SCOPE_REASONS.includes(result.reason), `unexpected reason ${result.reason}`);
      for (const secret of [ROOT_A, TOOLS_REMOTE, HOST_A, 'Error', '/']) {
        assert.ok(!String(result.reason).includes(secret), `reason leaked ${secret}`);
      }
    }
  });

  test('portable repository identity: the observation flag is decided by the current environment only', () => {
    assert.equal(hasExplicitMemoryRepositoryBindings({}), false);
    assert.equal(hasExplicitMemoryRepositoryBindings({ CTM_WORKSPACE_BINDINGS: '' }), false);
    assert.equal(hasExplicitMemoryRepositoryBindings({ CTM_WORKSPACE_BINDINGS: ROOT_A }), false);
    assert.equal(hasExplicitMemoryRepositoryBindings({ CTM_WORKSPACE_BINDINGS: `tools=${ROOT_A}` }), true);
    assert.equal(hasExplicitMemoryRepositoryBindings({
      CTM_WORKSPACE_BINDINGS: JSON.stringify([{ logicalId: 'tools', hostPath: ROOT_A }]),
    }), true);
    assert.equal(hasExplicitMemoryRepositoryBindings({
      CTM_WORKSPACE_BINDINGS: JSON.stringify([{ hostPath: ROOT_A }]),
    }), false);
    // The flag is about the REGISTRATION, never about a stored row or a later resolver verdict.
    assert.equal(hasExplicitMemoryRepositoryBindings({ CTM_WORKSPACE_BINDINGS_ENABLED: '1' }), false);
  });
}

module.exports = { registerAgentMemoryRepositoryScopeContracts };
