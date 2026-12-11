'use strict';

const path = require('node:path');

function encodedArg(index) {
  return JSON.parse(Buffer.from(process.argv[index], 'base64url').toString());
}

async function evaluatePayload(registry, payload) {
  const { createShellActionPlan } = require('@memda/shared/shell-action-plan');
  const { evaluateMemdaActionPlan } = require('../../lib/memda-action-plan-policy');
  const target = payload.capability.path;
  const plan = createShellActionPlan({
    cwd: payload.capability.projectRoot,
    projectRoot: payload.capability.projectRoot,
    rawCommand: `rm -f ${target}`,
    actions: [{
      index: 0,
      argv: ['rm', '-f', target],
      effectiveExecutable: 'rm',
      effectiveArgv: ['-f', target],
      kind: 'delete_files',
      fileTargets: [{ path: target, access: 'delete' }],
    }],
  });
  return evaluateMemdaActionPlan({
    plan,
    projectPath: payload.capability.projectRoot,
    sessionId: payload.capability.sessionId,
    turnId: payload.capability.turnId,
    artifactCapabilities: [payload.capability],
    artifactCapabilityVerifier: (capability) => registry.verify(capability, { clockSkewMs: 0 }),
    decideAction: async () => ({ decision: 'ask', decidedBy: 'test-default' }),
    recordStats: false,
  });
}

async function main() {
if (process.argv[2] === 'issue') {
  const { ArtifactAuthority } = require('@memda/agent/lib/artifact-authority');
  const { RuntimeProcessPool } = require('@memda/agent/lib/runtime-process-pool');
  const root = process.argv[3];
  const authority = new ArtifactAuthority();
  const pool = new RuntimeProcessPool({
    testOps: true,
    artifactAuthorityBootstrap: authority.workerBootstrap(),
  });
  try {
    const issued = await pool.request('__testArtifactCapability', { root });
    process.stdout.write(JSON.stringify({
      descriptor: authority.publicDescriptor({ instanceTag: 'e2e' }),
      capability: issued.capability,
    }));
  } finally {
    await pool.close();
  }
} else if (process.argv[2] === 'verify') {
  const { ArtifactAuthorityRegistry } = require('../../lib/memda-artifact-authority-registry');
  const payload = encodedArg(3);
  const registry = new ArtifactAuthorityRegistry();
  const paired = registry.pair(payload.descriptor, { expectedInstanceTag: 'e2e' });
  const verified = registry.verify(payload.capability, { clockSkewMs: 0 });
  const policy = await evaluatePayload(registry, payload);
  process.stdout.write(JSON.stringify({ paired, verified, policy, snapshot: registry.snapshot() }));
} else if (process.argv[2] === 'lifecycle') {
  const { ArtifactAuthorityRegistry } = require('../../lib/memda-artifact-authority-registry');
  const oldPayload = encodedArg(3);
  const newPayload = encodedArg(4);
  const registry = new ArtifactAuthorityRegistry();
  const pairOld = registry.pair(oldPayload.descriptor, { expectedInstanceTag: 'e2e' });
  const oldBeforeRestart = await evaluatePayload(registry, oldPayload);
  registry.clear('memda_exit');
  const oldDuringGap = await evaluatePayload(registry, oldPayload);
  const newDuringGap = await evaluatePayload(registry, newPayload);
  const pairNew = registry.pair(newPayload.descriptor, { expectedInstanceTag: 'e2e' });
  const oldAfterRepair = await evaluatePayload(registry, oldPayload);
  const newAfterRepair = await evaluatePayload(registry, newPayload);
  const adoptedRegistry = new ArtifactAuthorityRegistry();
  const adopted = adoptedRegistry.pair(newPayload.descriptor, { expectedInstanceTag: 'e2e' });
  const newAfterAdoption = await evaluatePayload(adoptedRegistry, newPayload);
  process.stdout.write(JSON.stringify({
    pairOld, oldBeforeRestart, oldDuringGap, newDuringGap, pairNew,
    oldAfterRepair, newAfterRepair, adopted, newAfterAdoption,
  }));
} else {
  process.exitCode = 2;
}
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  process.exitCode = 1;
});
