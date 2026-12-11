#!/usr/bin/env node
'use strict';

// Operator-only entry point.  It deliberately has no path to a provider,
// registry, SQL, or signal primitive; a running controller supplies those only
// after loading the durable operation during boot.

const { createSurvivingOwnerRecovery } = require('../lib/surviving-owner-recovery');
const { readPrivateJson } = require('../lib/recovery-private-file');

function usage() {
  process.stderr.write('usage: recover-surviving-owner.js <stage|status|confirm> --data-dir DIR [--operation FILE|--operation-id ID|--receipt FILE]\n');
  process.exitCode = 2;
}
function value(args, flag) { const i = args.indexOf(flag); return i < 0 ? '' : String(args[i + 1] || ''); }
function summary(operation) {
  return { operationId: operation.operationId, stage: operation.stage, revision: operation.revision, fenceNonce: operation.fenceNonce || null, controllerIdentity: operation.controllerIdentity || null };
}
async function main() {
  const [, , command, ...args] = process.argv;
  const dataDir = value(args, '--data-dir');
  if (!dataDir || !['stage', 'status', 'confirm'].includes(command)) return usage();
  // CLI only stages/reads/records a preservation receipt.  Its incapable
  // collaborators make an accidental invocation unable to retire a host.
  const recovery = createSurvivingOwnerRecovery({
    dataDir,
    sampleProcess: async () => ({ state: 'unknown' }),
    probeHost: async () => ({ state: 'unknown' }),
    shutdownDuplicate: async () => { throw new Error('CLI never retires a provider'); },
    refreshHost: async () => { throw new Error('CLI never refreshes a host registry'); },
    verifyAdoption: async () => ({ adopted: false }),
    verifyEvidence: async () => { throw new Error('CLI never advances recovery'); },
  });
  if (command === 'stage') {
    const file = value(args, '--operation'); if (!file) return usage();
    process.stdout.write(`${JSON.stringify(summary(await recovery.stage(await readPrivateJson(file))))}\n`);
  } else if (command === 'status') {
    const id = value(args, '--operation-id'); if (!id) return usage();
    process.stdout.write(`${JSON.stringify(summary(await recovery.status(id)))}\n`);
  } else {
    const id = value(args, '--operation-id'); const file = value(args, '--receipt'); if (!id || !file) return usage();
    process.stdout.write(`${JSON.stringify(summary(await recovery.confirm(id, await readPrivateJson(file))))}\n`);
  }
}
main().catch((error) => { process.stderr.write(`recover-surviving-owner: ${error.message}\n`); process.exitCode = 1; });
